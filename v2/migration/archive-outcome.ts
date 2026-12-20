import { ownNotes, type TaskRecord } from '../../tools/ledger/record.js';

export type ArchivedOutcome = 'completed' | 'abandoned' | 'unknown';
const ABANDON_NOTE = /^\d{4}-\d{2}-\d{2} abandoned: /;

export function classifyArchivedOutcome(record: TaskRecord): { outcome: ArchivedOutcome; reason: string } {
  const abandoned = ownNotes(record).some((line) => ABANDON_NOTE.test(line)), done = record.status?.value === 'done' && record.lost === undefined;
  if (abandoned && done) return { outcome: 'unknown', reason: 'conflicting-done-and-abandon' };
  if (abandoned) return { outcome: 'abandoned', reason: 'abandon-note' };
  return done ? { outcome: 'completed', reason: 'status-done' } : { outcome: 'unknown', reason: record.lost ? 'lost-task' : 'unproven-legacy-archive' };
}
