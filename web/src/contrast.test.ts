import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { CARD_STATES } from './cardstate.ts';

// WCAG AA for the 10.5px pill text
const MIN_CONTRAST = 4.5;
const SCHEMES = ['light', 'dark'] as const;
type Scheme = (typeof SCHEMES)[number];
type Rgb = readonly [number, number, number];
type Declarations = Map<string, string>;

const css = readFileSync(new URL('./styles.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

/** Splits on `separator` where no bracket is open. */
function splitTopLevel(text: string, separator: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '(') depth++;
    else if (text[i] === ')') depth--;
    else if (text[i] === separator && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  return [...parts, text.slice(start)].map((p) => p.trim()).filter(Boolean);
}

/** The top-level style rules in source order; at-rules and what they hold are skipped. */
function topLevelRules(source: string): { selectors: string[]; declarations: Declarations }[] {
  const rules = [];
  let depth = 0;
  let preludeStart = 0;
  let bodyStart = 0;
  let prelude = '';
  for (let i = 0; i < source.length; i++) {
    if (source[i] === '{') {
      if (depth === 0) {
        prelude = source.slice(preludeStart, i).trim();
        bodyStart = i + 1;
      }
      depth++;
    } else if (source[i] === '}') {
      depth--;
      if (depth === 0) {
        if (!prelude.startsWith('@')) {
          const declarations: Declarations = new Map();
          for (const declaration of splitTopLevel(source.slice(bodyStart, i), ';')) {
            const colon = declaration.indexOf(':');
            declarations.set(declaration.slice(0, colon).trim(), declaration.slice(colon + 1).trim());
          }
          rules.push({ selectors: splitTopLevel(prelude, ',').flatMap(expandIs), declarations });
        }
        preludeStart = i + 1;
      }
    }
  }
  return rules;
}

// `:is(.a, .b)` as a whole selector stands for each of its arguments
const expandIs = (selector: string) => (/^:is\(.*\)$/.test(selector) ? splitTopLevel(selector.slice(4, -1), ',') : [selector]);

const rules = topLevelRules(css);
const normalised = (selector: string) => selector.replace(/"/g, "'").replace(/\s+/g, ' ');

/** The custom properties an element matching one of `selectors` gets, later rules winning. */
function scopeOf(selectors: string[]): Declarations {
  const scope: Declarations = new Map();
  for (const rule of rules) if (rule.selectors.some((s) => selectors.includes(normalised(s)))) for (const [name, value] of rule.declarations) scope.set(name, value);
  return scope;
}

const root = scopeOf([':root']);
const ANY_STATE = "[class*='area-state-']";
const stateSelector = (state: string) => `.area-state-${state}`;

function hex(text: string): Rgb {
  const full = text.length === 4 ? [...text.slice(1)].map((d) => d + d).join('') : text.slice(1);
  const channel = (i: number) => parseInt(full.slice(2 * i, 2 * i + 2), 16);
  return [channel(0), channel(1), channel(2)];
}

const NAMED: Record<string, Rgb> = { white: [255, 255, 255], black: [0, 0, 0] };

function colourOf(value: string, scope: Declarations, scheme: Scheme): Rgb {
  const text = value.trim();
  const call = /^([\w-]+)\((.*)\)$/s.exec(text);
  if (call) {
    const [, name, inner] = call;
    const args = splitTopLevel(inner, ',');
    if (name === 'var') {
      const declared = scope.get(args[0]) ?? root.get(args[0]) ?? args[1];
      if (declared === undefined) throw new Error(`${args[0]} is not declared`);
      return colourOf(declared, scope, scheme);
    }
    if (name === 'light-dark') return colourOf(args[scheme === 'light' ? 0 : 1], scope, scheme);
    if (name === 'color-mix' && args[0] === 'in srgb') {
      const [a, b] = args.slice(1).map((arg) => {
        const share = /^(.*?)\s+([\d.]+)%$/s.exec(arg);
        return share ? { colour: colourOf(share[1], scope, scheme), share: Number(share[2]) } : { colour: colourOf(arg, scope, scheme), share: undefined };
      });
      const shareA = a.share ?? (b.share === undefined ? 50 : 100 - b.share);
      const shareB = b.share ?? 100 - shareA;
      const channel = (i: number) => (a.colour[i] * shareA + b.colour[i] * shareB) / (shareA + shareB);
      return [channel(0), channel(1), channel(2)];
    }
  }
  if (/^#([\da-f]{3}|[\da-f]{6})$/i.test(text)) return hex(text);
  if (text in NAMED) return NAMED[text];
  throw new Error(`cannot read the colour ${text}`);
}

function luminance(rgb: Rgb) {
  const [r, g, b] = rgb.map((channel) => {
    const c = channel / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: Rgb, b: Rgb) {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
}

/** The contrast of a scope's `--pill-fg` on its `--pill-bg`. */
function pillContrast(scope: Declarations, scheme: Scheme) {
  for (const name of ['--pill-bg', '--pill-fg']) assert.ok(scope.has(name), `no ${name} is declared`);
  return contrast(colourOf('var(--pill-fg)', scope, scheme), colourOf('var(--pill-bg)', scope, scheme));
}

describe('pill contrast', () => {
  for (const state of CARD_STATES) {
    test(`styles.css names the ${state} state`, () => {
      assert.ok(
        rules.some((rule) => rule.selectors.some((s) => normalised(s) === stateSelector(state))),
        `no rule is written for ${stateSelector(state)} alone`,
      );
    });
    for (const scheme of SCHEMES) {
      test(`the ${state} pill reaches ${MIN_CONTRAST}:1 in ${scheme}`, () => {
        const ratio = pillContrast(scopeOf([ANY_STATE, stateSelector(state)]), scheme);
        assert.ok(ratio >= MIN_CONTRAST, `${state} in ${scheme}: ${ratio.toFixed(2)}:1`);
      });
    }
  }

  for (const [chip, selector] of [['question', '.question-chip'], ['wait', '.wait-chip']]) {
    for (const scheme of SCHEMES) {
      test(`the ${chip} chip reaches ${MIN_CONTRAST}:1 in ${scheme}`, () => {
        const ratio = pillContrast(scopeOf([selector]), scheme);
        assert.ok(ratio >= MIN_CONTRAST, `${chip} chip in ${scheme}: ${ratio.toFixed(2)}:1`);
      });
    }
  }

  // a pill colour set anywhere else would paint with a pair the tests above never read
  test('only the rules the tests read set a pill colour', () => {
    const read = new Set([ANY_STATE, '.medium-pill', '.question-chip', '.wait-chip', ...CARD_STATES.flatMap((state) => [stateSelector(state), `.state-${state}`])]);
    const pill = /medium-pill|question-chip|wait-chip/;
    const stray = rules.flatMap((rule) =>
      rule.selectors
        .map(normalised)
        .filter((s) => !read.has(s) && !s.endsWith('::before'))
        .filter((s) => rule.declarations.has('--pill-bg') || rule.declarations.has('--pill-fg') || (pill.test(s) && (rule.declarations.has('background') || rule.declarations.has('color')))),
    );
    assert.deepEqual(stray, []);
  });

  // the pairs above only hold if the pills paint with them
  for (const selector of ['.medium-pill', '.question-chip', '.wait-chip']) {
    test(`${selector} paints with --pill-bg and --pill-fg`, () => {
      const painted = scopeOf([selector]);
      assert.equal(painted.get('background'), 'var(--pill-bg)');
      assert.equal(painted.get('color'), 'var(--pill-fg)');
    });
  }
});
