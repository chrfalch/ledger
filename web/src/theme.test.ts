import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { addressChoice, initialChoice, nextChoice, readChoice, THEME_KEY, THEME_PARAM, withChoice } from './theme.ts';

describe('readChoice', () => {
  test('reads a stored choice', () => {
    assert.equal(readChoice('system'), 'system');
    assert.equal(readChoice('light'), 'light');
    assert.equal(readChoice('dark'), 'dark');
  });

  test('a missing or unknown value means system', () => {
    for (const stored of [null, '', 'Dark', 'sepia', 'constructor', 'toString']) assert.equal(readChoice(stored), 'system');
  });
});

describe('addressChoice', () => {
  test('reads light or dark from the address', () => {
    assert.equal(addressChoice('?theme=light'), 'light');
    assert.equal(addressChoice('?repo=a&theme=dark'), 'dark');
  });

  test('a missing, system or unknown value names no choice', () => {
    for (const search of ['', '?repo=a', '?theme=', '?theme=system', '?theme=Dark', '?theme=sepia']) assert.equal(addressChoice(search), undefined);
  });
});

describe('initialChoice', () => {
  test('the address wins over the stored choice', () => {
    assert.equal(initialChoice('?theme=dark', 'light'), 'dark');
    assert.equal(initialChoice('?theme=light', 'system'), 'light');
  });

  test('without a choice in the address, the stored one holds', () => {
    assert.equal(initialChoice('', 'dark'), 'dark');
    assert.equal(initialChoice('?theme=sepia', 'light'), 'light');
  });

  test('with neither, it is system', () => {
    assert.equal(initialChoice('', null), 'system');
    assert.equal(initialChoice('?theme=sepia', 'sepia'), 'system');
  });
});

describe('withChoice', () => {
  test('writes light or dark after the other keys', () => {
    assert.equal(withChoice('', 'dark'), '?theme=dark');
    assert.equal(withChoice('?repo=a&sel=node:auth', 'light'), '?repo=a&sel=node:auth&theme=light');
  });

  test('replaces the value in place', () => {
    assert.equal(withChoice('?theme=light&repo=a', 'dark'), '?theme=dark&repo=a');
  });

  test('system removes the key, and every copy of it', () => {
    assert.equal(withChoice('?theme=dark', 'system'), '');
    assert.equal(withChoice('?repo=a&theme=dark&q=x%20y&theme=light', 'system'), '?repo=a&q=x%20y');
  });

  test('leaves the other keys exactly as written', () => {
    const search = '?sel=node:auth&q=a+b&labels=x,y&odd=%7E';
    assert.equal(withChoice(search, 'system'), search);
    assert.equal(withChoice(`${search}&theme=dark`, 'system'), search);
  });

  test('round-trips through addressChoice', () => {
    for (const choice of ['light', 'dark'] as const) assert.equal(addressChoice(withChoice('?repo=a', choice)), choice);
    assert.equal(addressChoice(withChoice('?theme=dark', 'system')), undefined);
  });
});

describe('nextChoice', () => {
  test('cycles system, light, dark and back to system', () => {
    assert.equal(nextChoice('system'), 'light');
    assert.equal(nextChoice('light'), 'dark');
    assert.equal(nextChoice('dark'), 'system');
  });
});

describe('pre-paint script', () => {
  for (const page of ['index.html']) {
    test(`${page} reads the same key before the app loads`, () => {
      const html = readFileSync(new URL(`../${page}`, import.meta.url), 'utf8');
      const prePaint = html.indexOf(`'${THEME_KEY}'`);
      assert.ok(prePaint > 0, `${page} does not read '${THEME_KEY}'`);
      assert.ok(prePaint < html.indexOf('src="./src/main.tsx"'), 'the pre-paint script must run before the app');
    });

    test(`${page} reads the address before the stored choice`, () => {
      const html = readFileSync(new URL(`../${page}`, import.meta.url), 'utf8');
      const fromAddress = html.indexOf(`.get('${THEME_PARAM}')`);
      assert.ok(fromAddress > 0, `${page} does not read the '${THEME_PARAM}' key of the address`);
      assert.ok(fromAddress < html.indexOf(`'${THEME_KEY}'`), 'the address must win over the stored choice');
    });
  }
});
