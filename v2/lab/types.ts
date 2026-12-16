export type Plan = {
  run: string; operation: string; revision: number; task: string;
  parent: string; worker: string; base: string; branch: string; root: string;
  paths: string[]; test: string; provider: string; model: string; account: string;
  mode: string; deadline: number; budgetMs: number;
};
export type Role = 'parent' | 'worker' | 'reader' | 'operator';
export type Principal = { role: Role; installation: string };
export type State = 'approved' | 'reserved' | 'dispatched' | 'claimed' | 'blocked' | 'review' | 'accepted' | 'escalated' | 'revoked';
export type Event = { sequence: number; at: number; source: Role | 'ledger'; action: string; reason: string; publicNote?: string; state: State; next: string };
export type Command = {
  action: string; run: string; operation: string; revision: number;
  expected?: number; request?: string; after?: number;
  data?: Record<string, unknown>;
};
export type Result = { plan: Plan; state: State; version: number; next: string;
  expiresAt?: number; preflightAt?: number; permit?: boolean; events?: Event[]; pending?: boolean; review?: Record<string, unknown> };
