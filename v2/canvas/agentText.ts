import { rules } from '../preferences/rules.js';

// How agents work with the operator: a few choices, and rules in their own words.
// A place without its own value takes the one from the place above it.
export type Place = { repo?: string; role?: string; context?: string };
export type Kind = 'choice' | 'words';
export type Values = Record<string, string>;
export type Snapshot = { version: number; values: Values };
export type History = { current: Snapshot; inherited: Snapshot; history: Snapshot[] };
export type AgentChange = { kind: Kind; key: string; from?: string; to?: string;
  /** What came from above while this was written. Empty when nothing did. */
  above?: string };

export const placeKey = ({ repo, role, context }: Place) => [repo, role, context].filter(Boolean).join(':') || 'everywhere';
/** The request fields for one place. Only rules in own words can be for one workflow. */
export const scopeOf = ({ repo, role, context }: Place, kind: Kind) => ({ ...(repo && { repo }), ...(kind === 'words' && { guidance: true as const, ...(role && { role, context }) }) });

export const choices = [
  { key: 'questions', label: 'Questions', options: [['widget', 'Buttons'], ['text', 'Plain text']] },
  { key: 'answers', label: 'Answers', options: [['brief', 'Short'], ['detailed', 'Detailed']] },
] as const;
export const choiceLabel = (key: string, value?: string) => choices.find(choice => choice.key === key)?.options.find(([id]) => id === value)?.[1];
/** The sentence that agents read for a choice. */
export const instruction = (key: string, value?: string) => value === undefined ? undefined : rules[key]?.[value];

const own = (values: Values, key: string) => Object.hasOwn(values, key) ? values[key] : undefined;
export function standing({ current, inherited }: History, { key, from, to, above }: AgentChange): 'ready' | 'done' | 'conflict' {
  const now = own(current.values, key);
  if (now === to) return 'done';
  return now !== from || (above !== undefined && (own(inherited.values, key) ?? '') !== above) ? 'conflict' : 'ready';
}
export const reverse = ({ kind, key, from, to }: AgentChange): AgentChange => ({ kind, key, from: to, to: from });
export function rebase({ current, inherited }: History, change: AgentChange): AgentChange {
  const from = own(current.values, change.key);
  return { ...change, from, above: from === undefined ? own(inherited.values, change.key) ?? '' : undefined };
}
export function reads({ current, inherited }: History, { kind, key, to }: AgentChange, changed: boolean) {
  const mine = changed ? to : own(current.values, key);
  const value = mine ?? own(inherited.values, key);
  const text = kind === 'words' ? value ?? 'No rule.' : `${choices.find(choice => choice.key === key)?.label}: ${choiceLabel(key, value) ?? 'No preference'}`;
  return mine === undefined && value !== undefined ? text + ' (from above)' : text;
}

const plain: Record<string, string> = {
  'Guidance scope exceeds 5500 bytes': 'All rules in this place together are too long. Make one shorter or remove one.',
  'Expected a registered repository': 'This repository is no longer in the space.',
  'Invalid guidance text': 'Agents cannot read this text as it is. Type it again.',
};
export const plainError = (message: string) => plain[message] ?? message;

/** Where a value comes from. `parent` is the repository, for a workflow. */
export function originOf(key: string, place: Place, history: History, parent?: History): 'here' | 'everywhere' | 'repository' | undefined {
  if (own(history.current.values, key) !== undefined) return 'here';
  if (own(history.inherited.values, key) === undefined) return undefined;
  return place.role && parent && own(parent.current.values, key) !== undefined ? 'repository' : 'everywhere';
}

export type Line = { key: string; before?: string; after?: string };
/** What is different in another set of values. */
export const differences = (before: Values, after: Values): Line[] => [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()
  .map(key => ({ key, before: own(before, key), after: own(after, key) })).filter(line => line.before !== line.after);

const size = (text: string) => new TextEncoder().encode(text).length;
const limit = 1200;
/** Text as it is stored. Agents read it as plain lines. */
export const clean = (text: string) => text.replace(/\r\n?/g, '\n').replace(/\t/g, '  ').trim();
export function wrongText(text: string) {
  const stored = clean(text);
  if (!stored) return 'Write the rule first.';
  if (size(stored) > limit) return `This is ${size(stored) - limit} bytes too long. Make it shorter, or split it in two rules.`;
  if (/[\x00-\x09\x0b-\x1f\x7f-\x9f\u2028\u2029\p{Bidi_Control}\p{Cs}]/u.test(stored)) return 'There is a hidden character in this text. Type that part again.';
}

const reserved = ['constructor', 'prototype'];
export function wrongName(name: string, taken: Values) {
  if (!/^[a-z][a-z0-9-]{0,47}$/.test(name) || reserved.includes(name)) return 'A name has small letters, numbers and hyphens, and starts with a letter.';
  if (Object.hasOwn(taken, name)) return 'There is already a rule with this name. Change that one, or use another name.';
}
/** A name from the first words, so that nobody has to think of one. */
export function nameFor(text: string, taken: Values) {
  const words = text.normalize('NFKD').toLowerCase().replace(/[^a-z0-9\s-]/g, '').split(/[\s-]+/).filter(Boolean);
  const from = words.findIndex(word => /^[a-z]/.test(word));
  let name = '';
  for (const word of from < 0 ? [] : words.slice(from, from + 5)) if ((name + '-' + word).length <= 40) name += (name && '-') + word;
  const free = (candidate: string) => !Object.hasOwn(taken, candidate) && !reserved.includes(candidate);
  name ||= 'rule';
  for (let count = 1; ; count++) {
    const candidate = count === 1 ? name : `${name}-${count}`;
    if (free(candidate)) return candidate;
  }
}
