import { isDeepStrictEqual as equal } from 'node:util';
import { randomUUID } from 'node:crypto';
import type { PlanningStore } from '../core/planning.js';
import { validateStep } from '../core/step.js';
import { fields, validateTemplate } from './bind.js';
import { reusableLink } from './reusable-link.js';
import { instantiate } from './tree.js';
import type { Blueprint, Definition, Proposal, Revision } from './types.js';

function valid(ok: unknown): asserts ok {
  if (!ok) throw Error('Invalid workflow plan');
}
function shape(value: object, keys: string[]) {
  valid(value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(k => keys.includes(k)));
}

// Reject data which the normal tree writer would otherwise silently drop.
function inspect(node: Blueprint, depth = 0) {
  valid(depth <= 48);
  shape(node, ['key','title','description','requirements','containerOnly','step','rows','children','dependsOn']);
  valid(typeof node.key === 'string' && node.key.trim() && node.key.length <= 256);
  if (node.step !== undefined) {
    const rule = validateStep(node.step);
    valid(rule);
    node.step = rule;
  }
  valid(node.containerOnly === undefined || typeof node.containerOnly === 'boolean');
  for (const list of [node.requirements, node.children, node.rows, node.dependsOn])
    valid(list === undefined || Array.isArray(list));
  if (node.description !== undefined) {
    const d = node.description;
    valid(d && d.branch === undefined && d.pullRequest === undefined && Array.isArray(d.links) && d.links.every(reusableLink));
  }
  for (const row of node.rows ?? []) {
    shape(row, ['title', 'link']);
    valid(row.link == null || reusableLink(row.link));
  }
  for (const child of node.children ?? []) inspect(child, depth + 1);
}

export function checkBase(previous: Definition, request: Pick<Revision,'version'|'expected'>, draft?: Proposal) {
  if (request.version !== previous.version) throw Error('Workflow changed. Preview again.');
  if (request.expected !== draft?.digest) throw Error('Workflow draft changed. Reload history.');
}

export function revised(store: PlanningStore, previous: Definition, request: Revision): Definition {
  const { rationale, evidence } = request;
  const text = (s: string, limit: number) => typeof s === 'string' && s.trim() && s.length <= limit && !/[\u0000\ud800-\udfff]/u.test(s);
  if (!text(rationale, 500) || (evidence !== undefined &&
      (!Array.isArray(evidence) || evidence.length > 10 || !evidence.every(v => text(v, 240)))))
    throw Error('Invalid workflow proposal');
  const inputs = fields(request.fields === undefined ? previous.fields : request.fields);
  if (previous.reviewer && !equal(inputs, previous.fields)) throw Error('Keep review inputs');
  const plan = structuredClone(request.plan);
  try {
    inspect(plan);
    valid(plan.key === previous.plan.key);
    // Exercise the same dependencies, rules, links and row limits as a real
    // start, rolling back even successful writes and operation receipts.
    store.preview(() => instantiate(store, previous.spaceId, plan, 'draft-' + randomUUID()));
  } catch { throw Error('Invalid workflow plan'); }
  if (equal(inputs, previous.fields) && equal(plan, previous.plan)) throw Error('No workflow changes');
  for (const [i] of previous.includes.entries()) {
    const key = 'nested-' + i + '-0';
    const pinned = (p: Blueprint) => p.children?.find(c => c.key === key);
    if (!pinned(previous.plan) || !equal(pinned(previous.plan), pinned(plan)))
      throw Error('Keep included workflows pinned');
  }
  const definition = { ...previous, version: previous.version + 1, plan, fields: inputs,
    improvement: { rationale, ...(evidence && { evidence }) } };
  validateTemplate(definition);
  return definition;
}
