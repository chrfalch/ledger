import { useEffect, useState } from 'react';
import type { TaskBoard } from '../../tools/ledger/board.ts';
import { updatedRepos } from './live.ts';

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
}

/** An event without `boards` comes from a server that could not list the tasks; the boards shown stay. */
type BoardsEvent = { boards?: Record<string, TaskBoard> };

/** The task boards `ledger serve` sends in `hello`, which every reconnect repeats, and in each later `snapshot`. */
export function useLiveBoards(): LiveBoards {
  const [state, setState] = useState<LiveBoards>({ boards: undefined, updated: new Set(), changedAt: undefined, connection: 'connecting', server: undefined });

  useEffect(() => {
    const source = new EventSource('events');
    const setConnection = (connection: Connection) => setState((shown) => (shown.connection === connection ? shown : { ...shown, connection }));
    const receive = ({ boards }: BoardsEvent) => {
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
      const { pid, startedAt, boards } = read<ServerInfo & BoardsEvent>(event);
      setState((shown) => ({ ...shown, server: { pid, startedAt } }));
      receive({ boards });
    });
    source.addEventListener('snapshot', (event) => receive(read<BoardsEvent>(event)));
    source.addEventListener('open', () => setConnection('live'));
    source.addEventListener('error', () => setConnection(source.readyState === EventSource.CLOSED ? 'lost' : 'reconnecting'));
    return () => source.close();
  }, []);

  return state;
}
