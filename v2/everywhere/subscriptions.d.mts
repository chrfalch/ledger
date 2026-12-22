export const subscriptionSchema: { usage: string; [key: string]: string };
export type Limit = { kind: string; model?: string; usedPercent: number | null; resetsAt: string | null };
export type Reading = { status: 'ok' | 'signed-out' | 'not-installed' | 'no-subscription' | 'unknown'; reason?: string;
  account?: string; organization?: string; plan?: string | null; loginExpiresAt?: string | null; held?: boolean;
  limits?: Limit[]; missing?: string[] };
export type Profile = { provider: string; dir: string | null; sources: string[]; blocked?: string };
export function claudeReading(before: unknown, usage: unknown, after: unknown, now: number): Reading;
export function codexReading(before: unknown, rates: unknown, after: unknown, now: number): Reading;
export function profiles(args: string[], env: NodeJS.ProcessEnv, home: string, settings: unknown): Profile[];
export function subscriptions(args: string[], env?: NodeJS.ProcessEnv, home?: string): Promise<{
  profiles: (Reading & { provider: string; directory: string; sources: string[]; checkedAt: string })[];
  shared?: { account: string; directories: string[] }[] }>;
