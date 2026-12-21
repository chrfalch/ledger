import { useEffect, useRef, useState } from 'react';
import type { Definition, Insight, Proposal, RunSummary } from '../procedures/types.js';

export type RunPage = { runs: RunSummary[]; next?: string };
export type VersionPage = { versions: Definition[]; next?: string; proposals?: Proposal[] };
export type InsightPage = { insights: Insight[]; next?: string };
export type Round = { id: string; status: string; until: string; startedAt?: string; importedAt?: string; prs: number; issues: number; handoffs: number; issueHandoffs?: number; decision?: Pick<RoundEvent, 'kind' | 'outcome'> };
export type RoundEvent = {
  at: string; kind: string; number?: number | null; taskId?: string | null; runId?: string | null; head?: string | null;
  subjectKind?: string | null; outcome?: string | null;
};
export type RoundPage = { rounds: Round[]; events?: RoundEvent[]; next?: string };

export const when = (at: string | number) => new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

// Keyset pages. Remount with a new key to change the filter. A cursor can
// expire when membership changes, so recovery always restarts from the top.
export function usePages<P extends { next?: string }>(
  read: (cursor: string | undefined, signal: AbortSignal) => Promise<P>, enabled = true,
) {
  const [state, setState] = useState<{ pages: P[]; busy: boolean; error?: string }>({ pages: [], busy: enabled });
  const controller = useRef<AbortController | undefined>(undefined);
  async function load(pages: P[]) {
    controller.current?.abort();
    const { signal } = controller.current = new AbortController();
    setState({ pages, busy: true });
    try {
      const page = await read(pages.at(-1)?.next, signal);
      if (!signal.aborted) setState({ pages: [...pages, page], busy: false });
    } catch (e) {
      if (!signal.aborted) setState({ pages, busy: false, error: e instanceof Error ? e.message : 'Could not load history.' });
    }
  }
  useEffect(() => {
    if (enabled) void load([]);
    return () => controller.current?.abort();
  }, [enabled]);
  return {
    ...state, loaded: state.pages.length > 0, next: state.pages.at(-1)?.next,
    more: () => void load(state.pages), restart: () => void load([]),
  };
}
