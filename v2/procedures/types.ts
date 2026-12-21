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
export type Subject = { repoId: string; number: number; trackingTaskId?: string; roundId?: string };
export type RunSummary = {
  machine?: string;
  runId: string;
  taskId: string;
  definitionId: string;
  version: number;
  startedAt: string;
  stage: string;
  title: string;
  terminal: boolean;
  superseded: boolean;
  updatedAt: string;
  repo?: string;
  number?: number;
  head?: string;
  roundId?: string;
  trackingTaskId?: string;
  unverified?: boolean;
};
export type Page = { cursor?: string; limit?: number };
export type HistoryRequest = Page & {
  action: 'history';
  machine?: string;
  id?: string;
  pr?: string;
  issue?: string;
  open?: boolean;
};
export type Run = {
  subject?: Subject;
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
export type Insight = { evidence?: string; count?: number; key: string; summary: string; runIds: string[] };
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
  | {
      action: 'save';
      taskId: string;
      id?: string;
      fields?: Field[];
      includes?: string[];
      reviewerRepo?: string;
    }
  | { action: 'copy' | 'retire'; id: string }
  | { action: 'start'; id: string; inputs: Binding; resumeAware?: boolean };
export type RepeatRequest =
  | HistoryRequest
  | { action: 'run'; id: string }
  | ({ action: 'versions'; id: string } & Page)
  | ({ action: 'insights'; id: string; evidence?: string } & Page)
  | ({ action: 'round-history'; repo: string; pr?: number; issue?: number; roundId?: string } & Page)
  | ({ action: 'propose' } & Revision)
  | { action: 'dismiss'; id: string; version: number; expected: string }
  | { action: 'catalog' }
  | { action: 'runs'; id: string }
  | (Change & { confirm?: string });
export type Preview = {
  resume?: RunSummary;
  digest: string;
  definition: Definition;
  previous?: Definition;
  notice: string;
  inputs?: Binding;
};
export type Catalog = { items: Definition[] };

export type ApprovalRequest = {
  action: 'request-approval';
  taskId: string;
  revision: number;
  summary: string;
  targets: string[];
  confirm?: string;
};
export type StepRequest = {
  requestId?: string;
  action: 'decide';
  taskId: string;
  revision: number;
  decision: 'apply' | 'skip' | 'approve' | 'decline';
  reason: string;
  confirm?: string;
};
