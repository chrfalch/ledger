import type { StepRule } from '../core/step.js';
import type { Item } from '../core/planning.js';

export type Blueprint = {
  key: string;
  title: string;
  description?: Item['description'];
  requirements?: string[];
  containerOnly?: boolean;
  step?: StepRule;
  rows?: { title: string; link?: string | null }[];
  children?: Blueprint[];
  dependsOn?: string[];
};
export type Field = 'machine' | 'repo' | 'pr' | 'head' | 'package' | 'version' | 'branch';
export type Binding = Partial<Record<Field, string>>;
export type Scope = { repo: string; role: string; context: string };
export type Definition = {
  id: string;
  spaceId: string;
  spaceTitle: string;
  version: number;
  plan: Blueprint;
  fields: Field[];
  sourceId?: string;
  improvement?: { rationale: string; evidence?: string[] };
  lineage?: string[];
  reviewer?: Scope & { version?: number };
  retired?: boolean;
  includes: { id: string; version: number; title: string }[];
};
export type Run = {
  id: string;
  definitionId: string;
  version: number;
  spaceId: string;
  taskId: string;
  keys: Record<string, string>;
  inputs: Binding;
  startedAt: number;
  stage?: string;
  plan: Blueprint;
};
export type Insight = { key: string; summary: string; runIds: string[] };
export type Revision = {
  id: string;
  version: number;
  plan: Blueprint;
  rationale: string;
  evidence?: string[];
  fields?: Field[];
  expected?: string;
};
export type Proposal = Omit<Revision, 'expected'> & { digest: string };
export type Change =
  | ({ action: 'revise' } & Revision)
  | { action: 'save'; taskId: string; id?: string; fields?: Field[]; includes?: string[]; reviewerRepo?: string }
  | { action: 'copy' | 'retire'; id: string }
  | { action: 'start'; id: string; inputs: Binding };
export type RepeatRequest =
  | ({ action: 'propose' } & Revision)
  | { action: 'dismiss'; id: string; version: number; expected: string }
  | { action: 'catalog' }
  | { action: 'runs'; id: string }
  | (Change & { confirm?: string });
export type Preview = {
  digest: string;
  definition: Definition;
  previous?: Definition;
  notice: string;
  inputs?: Binding;
};
export type Catalog = { items: Definition[] };

export type StepRequest = {
  action: 'decide';
  taskId: string;
  revision: number;
  decision: 'apply' | 'skip' | 'approve' | 'decline';
  reason: string;
  confirm?: string;
};
