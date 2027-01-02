import type { Adapter, ModeOffer, ProviderOffer, Receipt } from './dispatcher.mjs';
export type T3Store = { token: string; expiresAt: number; ceiling: string; sessionId: string; label: string; clientId?: string; version?: string;
  approvedAt?: number; formula?: Record<string, 'mismatch'> };
export type T3Provider = ProviderOffer & { account: string };
export type T3State = { available: boolean; reason?: string; version?: string; url?: string; connect?: boolean; providers?: T3Provider[]; checkedAt: number };
export type T3Deps = {
  env?: Record<string, string | undefined>;
  home?: string;
  t3?: string;
  qualified?: string[];
  now?: () => number;
  sleep?: (ms: number) => Promise<unknown>;
  lookupWait?: number;
  launchTimeout?: number;
  fetch?: typeof fetch;
};
export const qualifiedVersions: string[];
export const lookupWait: number;
export const clockMargin: number;
export const launchTimeout: number;
export const t3Modes: ModeOffer[];
export const modeNames: string[];
export function requestKey(marker: string): string;
export function threadId(sessionId: string, key: string): string;
export function storePath(dir: string): string;
export function readStore(dir: string): T3Store | null;
export function writeStore(dir: string, data: T3Store): void;
export class McpError extends Error { unauthorized?: boolean }
export function mcpConnect(url: string, token: string, options?: { fetch?: typeof fetch; timeout?: number }): Promise<{
  server: { name: string | null; version: string | null };
  tool(name: string, args: Record<string, unknown>, options?: { wait?: number }): Promise<{ value?: any; error?: { code: string | null; message: string } }>;
}>;
export const checkUrlTimeout: number;
export const approveUrlTimeout: number;
export function mcpUrl(t3: string, env: Record<string, string>, timeout?: number): Promise<{ url: string; connect: boolean }>;
export function serverBinary(home: string, version: string): string;
export function sessionList(home: string, version: string, env: Record<string, string>, t3?: string): Promise<Record<string, any>[]>;
export function findOwnSession(list: Record<string, any>[], label: string, since?: number): Record<string, any> | null;
export function providersFrom(capabilities: unknown, ceiling: string): T3Provider[];
export function titleFrom(prompt: string, key: string): string;
export function approve(options: T3Deps & { dir: string; label: string; ceiling: string; print(text: string): void; url?: string; wait?: number }):
  Promise<{ approved: true; label: string; ceiling: string; note?: string; version: string | null; expiresAt: string }>;
export function t3Adapter(options: { dir: string } & T3Deps): Adapter & {
  refresh(force?: boolean): Promise<T3State>;
  status(): { available: boolean; reason?: string; version: string | null };
  lookup(input: { key: string; data: unknown }): Promise<{ found: boolean; receipt?: Receipt; findings: string[] }>;
};
export function t3Status(dir: string, now?: number): Record<string, unknown>;
