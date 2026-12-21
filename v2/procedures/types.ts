import type { Item } from '../core/planning.js';

export type Blueprint = {
  key: string;
  title: string;
  description?: Item['description'];
  requirements?: string[];
  containerOnly?: boolean;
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
  lineage?: string[];
  legacy?: Scope & { version: number };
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
export type Change =
  | { action: 'save'; taskId: string; id?: string; fields?: Field[]; includes?: string[] }
  | { action: 'convert'; repo: string; role: string; context: string }
  | { action: 'copy' | 'retire'; id: string }
  | { action: 'start'; id: string; inputs: Binding };
export type RepeatRequest =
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
export type Catalog = { items: Definition[]; legacy: (Scope & { version: number; steps: string[] })[] };
