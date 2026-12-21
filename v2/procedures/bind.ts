import { parseReference } from '../follow/reference.js';
import type { Binding, Blueprint, Definition, Field } from './types.js';

const validators: Record<Field, (s: string) => boolean> = {
  repo: (s) => parseReference(s + '#1').repo === s.toLowerCase(),
  pr: (s) => parseReference(s).url.toLowerCase() === s.toLowerCase(),
  head: (s) => /^[a-f0-9]{40}$/.test(s),
  machine: (s) => /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,99}$/u.test(s),
  package: (s) => /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(s),
  version: (s) => /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(s),
  branch: (s) => /^[a-zA-Z0-9][a-zA-Z0-9_./-]*$/.test(s) && !/\.\.|\/\/|\.lock$|[./]$/.test(s),
};
export function validMachine(value: unknown): value is string {
  return typeof value === 'string' && validators.machine(value);
}
export function fields(input: unknown): Field[] {
  if (
    !Array.isArray(input) ||
    new Set(input).size !== input.length ||
    input.some((f) => typeof f !== 'string' || !Object.hasOwn(validators, f))
  )
    throw Error('Invalid workflow fields');
  return input;
}

// Only human-readable fields support substitution. Never interpolate IDs,
// links, prerequisites, step conditions, repositories or execution requirements.
function mapText(plan: Blueprint, replace: (s: string) => string) {
  plan.title = replace(plan.title);
  for (const row of plan.rows ?? []) row.title = replace(row.title);
  if (plan.description)
    for (const key of ['context', 'goal', 'acceptanceCriteria'] as const)
      plan.description[key] = replace(plan.description[key]);
  for (const child of plan.children ?? []) mapText(child, replace);
}
const variable = /{{([a-zA-Z]+)}}/g;
export function validateTemplate(def: Definition) {
  mapText(def.plan, (text) =>
    text.replace(variable, (token, field) => {
      if (!def.fields.includes(field)) throw Error('Undeclared workflow input');
      return token;
    }),
  );
  if (Buffer.byteLength(JSON.stringify(def)) > 512 * 1024) throw Error('Workflow tree too large');
}

export function bind(def: Definition, inputs: Binding) {
  if (
    !inputs ||
    typeof inputs !== 'object' ||
    Array.isArray(inputs) ||
    Object.keys(inputs).length !== def.fields.length
  )
    throw Error('Expected exact workflow inputs');
  for (const field of def.fields) {
    const value = inputs[field];
    if (typeof value !== 'string' || value.length > 256 || !validators[field](value))
      throw Error('Invalid workflow input: ' + field);
  }
  if (inputs.repo && inputs.pr && parseReference(inputs.pr).repo !== inputs.repo.toLowerCase())
    throw Error('Different repository');
  if (def.reviewer && inputs.repo?.toLowerCase() !== def.reviewer.repo) throw Error('Different repository');
  const plan = structuredClone(def.plan);
  mapText(plan, (text) => text.replace(variable, (_, field: Field) => inputs[field]!));
  if (def.fields.length) {
    const description = (plan.description ??= { context: '', goal: '', acceptanceCriteria: '', links: [] });
    const summary = def.fields.map((k) => k + ': ' + inputs[k]).join(' · ');
    description.context = [summary, description.context].filter(Boolean).join('\n');
  }
  return plan;
}

// Pin expanded copies. Rekey all nodes, including internal dependency edges,
// so independent calls to the same source cannot alias each other's rows.
export function compose(def: Definition, children: Definition[]) {
  const ancestry = new Set<string>();
  let count = 0;
  function rekey(tree: Blueprint, prefix: string) {
    const ids = new Map<string, string>();
    function visit(node: Blueprint, depth: number) {
      if (++count > 500 || depth > 48) throw Error('Workflow tree too large');
      ids.set(node.key, prefix + ids.size);
      for (const c of node.children ?? []) visit(c, depth + 1);
    }
    visit(tree, 1);
    function remap(n: Blueprint) {
      n.key = ids.get(n.key)!;
      if (n.dependsOn) n.dependsOn = n.dependsOn.map((k) => ids.get(k)!);
      n.children?.forEach(remap);
    }
    remap(tree);
  }
  if (children.length) rekey(def.plan, 'base-');
  for (const c of children) {
    if (c.id === def.id || c.lineage?.includes(def.id)) throw Error('Workflow reference cycle');
    if (c.reviewer) throw Error('Keep PR review workflows bound to their own target');
    ancestry.add(c.id);
    c.lineage?.forEach((a) => ancestry.add(a));
    const nested = structuredClone(c.plan);
    rekey(nested, 'nested-' + def.includes.length + '-');
    (def.plan.children ??= []).push(nested);
    def.includes.push({ id: c.id, version: c.version, title: c.plan.title });
    def.fields = [...new Set([...def.fields, ...c.fields])];
  }
  if (ancestry.size) def.lineage = [...ancestry];
}

// Restore the exact original placeholders wherever the text is unchanged.
// For edited fields, require the author to replace remaining bound values
// explicitly. A global search-and-replace could turn ordinary words into inputs.
export function restoreInputs(plan: Blueprint, def: Definition, run: import('./types.js').Run) {
  function index(root: Blueprint) {
    const entries = new Map<string, Blueprint>();
    function add(n: Blueprint) {
      entries.set(n.key, n);
      n.children?.forEach(add);
    }
    add(root);
    return entries;
  }
  const originals = index(def.plan),
    bound = index(run.plan);
  const summary = def.fields.map((k) => k + ': ' + run.inputs[k]).join(' · ');
  function visit(n: Blueprint) {
    const key = run.keys[n.key];
    const before = originals.get(key),
      rendered = bound.get(key);
    function clean(value: string, old?: string, original?: string) {
      if (value === old) return original ?? '';
      if (Object.values(run.inputs).some((input) => value.replace(variable, '').includes(input)))
        throw Error('Replace run-specific values with workflow placeholders before saving');
      return value;
    }
    n.title = clean(n.title, rendered?.title, before?.title);
    n.rows?.forEach(
      (row, i) => (row.title = clean(row.title, rendered?.rows?.[i]?.title, before?.rows?.[i]?.title)),
    );
    if (n.description) {
      const desc = n.description;
      if (
        n === plan &&
        summary &&
        desc.context.startsWith(summary + '\n') &&
        desc.context !== rendered?.description?.context
      )
        desc.context = desc.context.slice(summary.length + 1);
      for (const k of ['context', 'goal', 'acceptanceCriteria'] as const)
        desc[k] = clean(desc[k], rendered?.description?.[k], before?.description?.[k]);
    }
    n.children?.forEach(visit);
  }
  visit(plan);
}
