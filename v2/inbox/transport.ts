import type { Address, Grant, Note, Receipt, Status } from './note.js';

type Reply<T> = T | Promise<T>;
export type Page<T> = { items: T[]; next: number | null };
export const maxPageSize = 100;

export interface InboxTransport {
  resolve(actor: string, host: string): Reply<Address>;
  post(actor: string, note: Note): Reply<Status>;
  status(actor: string, id: string): Reply<Status>;
  pendingPage(actor: string, after: number, limit: number): Reply<Page<Note>>;
  unresolvedPage(actor: string, after: number, limit: number): Reply<Page<string>>;
  attempt(actor: string, id: string, digest: string): Reply<Grant | undefined>;
  lookup(actor: string, id: string): Reply<Grant | undefined>;
  acknowledge(actor: string, receipt: Receipt): Reply<Status>;
}
