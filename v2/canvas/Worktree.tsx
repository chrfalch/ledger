import { useEffect, useState } from 'react';
import './worktree.css';

export type WorktreeStatus = {
  machine: string;
  owner: string;
  path: string;
  branch: string;
  sha: string;
  dirty: boolean;
  bytes: number;
  observedAt: number;
};

const POLL_MS = 2000;
const TIMEOUT_MS = 10_000;

function isWorktreeStatus(value: unknown): value is WorktreeStatus {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return typeof record.machine === 'string'
    && typeof record.owner === 'string'
    && typeof record.path === 'string'
    && typeof record.branch === 'string'
    && typeof record.sha === 'string'
    && typeof record.dirty === 'boolean'
    && typeof record.bytes === 'number' && Number.isFinite(record.bytes) && record.bytes >= 0
    && typeof record.observedAt === 'number' && Number.isFinite(record.observedAt);
}

async function fetchWorktree(spaceId: string, itemId: string, signal: AbortSignal): Promise<WorktreeStatus | null> {
  const path = `/api/spaces/${encodeURIComponent(spaceId)}/items/${encodeURIComponent(itemId)}/worktree`;
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const response = await fetch(path, {
    cache: 'no-store',
    signal: AbortSignal.any([signal, timeout]),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const data: unknown = await response.json();
  if (data === null) return null;
  if (!isWorktreeStatus(data)) throw new Error('Invalid worktree status');
  return data;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  let value = bytes / 1024;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index++;
  }
  const formatted = value >= 100 ? Math.round(value).toString() : value.toFixed(1).replace(/\.0$/, '');
  return `${formatted} ${units[index]}`;
}

export function Worktree({ spaceId, itemId }: { spaceId: string; itemId: string }) {
  const [worktree, setWorktree] = useState<WorktreeStatus | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    let timer: number | undefined;
    async function refresh() {
      try {
        const result = await fetchWorktree(spaceId, itemId, controller.signal);
        if (controller.signal.aborted) return;
        setWorktree(result);
        setFailed(false);
      } catch {
        if (controller.signal.aborted) return;
        setFailed(true);
      }
      if (!controller.signal.aborted) {
        timer = window.setTimeout(refresh, POLL_MS);
      }
    }
    void refresh();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [spaceId, itemId]);

  if (!worktree) {
    return failed ? <small className="worktree-unavailable" role="status">Worktree status unavailable. Retrying…</small> : null;
  }

  const observed = new Date(worktree.observedAt);
  const validDate = !Number.isNaN(observed.getTime());

  return (
    <section className="worktree" aria-labelledby="worktree-heading">
      <div className="worktree-header">
        <h4 id="worktree-heading">Worktree</h4>
        <span className={`worktree-state ${worktree.dirty ? 'dirty' : 'clean'}`}>
          {worktree.dirty ? 'Dirty' : 'Clean'}
        </span>
      </div>
      <dl>
        <dt>Machine</dt><dd>{worktree.machine}</dd>
        <dt>Owner</dt><dd>{worktree.owner}</dd>
        <dt>Branch</dt><dd><code>{worktree.branch}</code></dd>
        <dt>SHA</dt><dd><code title={worktree.sha}>{worktree.sha.slice(0, 8)}</code></dd>
        <dt>Path</dt><dd><code className="worktree-path" title={worktree.path}>{worktree.path}</code></dd>
        <dt>Size</dt><dd>{formatBytes(worktree.bytes)}</dd>
        <dt>Observed</dt>
        <dd>{validDate
          ? <time dateTime={observed.toISOString()} title={observed.toISOString()}>{observed.toLocaleString()}</time>
          : 'Unknown'}</dd>
      </dl>
      {failed && <small className="worktree-note" role="status">Worktree refresh failed. Retrying…</small>}
    </section>
  );
}
