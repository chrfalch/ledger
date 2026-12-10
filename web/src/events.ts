import { useEffect, useState } from 'react';
import type { TaskBoard } from '../../tools/ledger/board.ts';
import { ActivityStore } from './activity.ts';
import { updatedRepos } from './live.ts';
import { machinesAfter, type Machine } from './machines.ts';

/** The state of the event stream from `ledger serve`; `lost` means the browser gave up reconnecting. */
export type Connection = 'connecting' | 'live' | 'reconnecting' | 'lost';

/** What the last `hello` said of the server. */
export interface ServerInfo {
  pid: number;
  startedAt: string;
}

export interface LiveBoards {
  /** The task board of each repo, by Ledger's repo key; undefined until an event has carried them. */
  boards: Record<string, TaskBoard> | undefined;
  /** The repos whose board changed since the page loaded. */
  updated: ReadonlySet<string>;
  changedAt: Date | undefined;
  connection: Connection;
  server: ServerInfo | undefined;
  /** The host record of each machine of the cluster, sorted by host; undefined until an event has carried them. */
  machines: readonly Machine[] | undefined;
  /** The recent changes to tasks, as `hello` and each later `activity` event carry them; the same store for the page's life. */
  activity: ActivityStore;
}

/** An event without `boards` comes from a server that could not list the tasks; the boards shown stay, and so do the machines. */
type BoardsEvent = { boards?: Record<string, TaskBoard>; machines?: unknown };

/** The task boards and machines `ledger serve` sends in `hello`, which every reconnect repeats, and in each later `snapshot`; and its activity, in `hello` and each later `activity`. */
export function useLiveBoards(): LiveBoards {
  const [state, setState] = useState<Omit<LiveBoards, 'activity'>>({ boards: undefined, machines: undefined, updated: new Set(), changedAt: undefined, connection: 'connecting', server: undefined });
  const [activity] = useState(() => new ActivityStore());

  useEffect(() => {
    const source = new EventSource('events');
    const setConnection = (connection: Connection) => setState((shown) => (shown.connection === connection ? shown : { ...shown, connection }));
    const receive = ({ boards, machines }: BoardsEvent) => {
      setState((shown) => {
        const next = machinesAfter(shown.machines, machines);
        return next === shown.machines ? shown : { ...shown, machines: next };
      });
      if (!boards) return;
      setState((shown) => {
        if (!shown.boards) return { ...shown, boards };
        const changed = updatedRepos(shown.boards, boards);
        const removed = Object.keys(shown.boards).some((repo) => !(repo in boards));
        if (!changed.length && !removed) return shown;
        return { ...shown, boards, updated: new Set([...shown.updated, ...changed]), changedAt: new Date() };
      });
    };
    const read = <T>(event: Event) => JSON.parse((event as MessageEvent<string>).data) as T;

    source.addEventListener('hello', (event) => {
      const { pid, startedAt, boards, machines, activity: entries } = read<ServerInfo & BoardsEvent & { activity?: unknown }>(event);
      setState((shown) => ({ ...shown, server: { pid, startedAt } }));
      activity.receive({ type: 'hello', entries });
      receive({ boards, machines });
    });
    source.addEventListener('snapshot', (event) => receive(read<BoardsEvent>(event)));
    source.addEventListener('activity', (event) => activity.receive({ type: 'entry', entry: read<unknown>(event) }));
    source.addEventListener('open', () => setConnection('live'));
    source.addEventListener('error', () => setConnection(source.readyState === EventSource.CLOSED ? 'lost' : 'reconnecting'));
    return () => source.close();
  }, [activity]);

  return { ...state, activity };
}
