import { useEffect, useState } from 'react';
import './usage.css';

type Props = { spaceId: string; itemId: string };
type TokenCounts = { input: number; output: number; cacheRead: number; cacheWrite5m: number; cacheWrite1h: number };
type Bucket = { usage?: TokenCounts; totalTokens: number; unpricedTokens: number; pricedSubtotalUsd: number | null };
type Summary = {
  observed: Bucket;
  estimated: Bucket;
  elapsedMs: number | null;
  activeDurationMs: number;
  attempts: number;
  failedAttempts: number;
  unresolvedAttempts: number;
  costCoverage: string;
  missingUsageCount: number;
  offlineGaps: number;
  includedTaskCount: number;
  labels: string[];
};
type Report = { task: Summary; tree: Summary };

function count(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function validCounts({ usage, totalTokens }: Bucket) {
  if (usage === undefined) return true;
  if (!usage) return false;
  const { input, output, cacheRead, cacheWrite5m, cacheWrite1h } = usage;
  return [input, output, cacheRead, cacheWrite5m, cacheWrite1h].every(count)
    && input + output + cacheRead + cacheWrite5m + cacheWrite1h === totalTokens;
}

function validSummary(data: Summary) {
  return data && [data.attempts, data.failedAttempts, data.unresolvedAttempts, data.missingUsageCount,
    data.offlineGaps, data.includedTaskCount, data.activeDurationMs].every(count)
    && (data.elapsedMs === null || count(data.elapsedMs))
    && ['complete', 'partial', 'unavailable'].includes(data.costCoverage)
    && Array.isArray(data.labels) && data.labels.every(label => typeof label === 'string')
    && [data.observed, data.estimated].every(bucket => bucket && count(bucket.totalTokens)
      && validCounts(bucket)
      && count(bucket.unpricedTokens) && (bucket.pricedSubtotalUsd === null ||
        (Number.isFinite(bucket.pricedSubtotalUsd) && bucket.pricedSubtotalUsd >= 0)));
}

async function fetchUsage(spaceId: string, itemId: string, signal: AbortSignal): Promise<Report | null> {
  const path = `/api/spaces/${encodeURIComponent(spaceId)}/items/${encodeURIComponent(itemId)}/usage`;
  const response = await fetch(path, { cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]) });
  if (!response.ok) throw new Error('Usage unavailable');
  const data = await response.json();
  if (data === null) return null;
  if (data.taskId !== itemId || !validSummary(data.task) || !validSummary(data.tree)) throw new Error('Invalid usage');
  return data;
}

function duration(ms: number | null) {
  if (ms === null) return 'unknown';
  if (ms < 1000) return ms + ' ms';
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return seconds + 's';
  return Math.floor(seconds / 60) + 'm ' + seconds % 60 + 's';
}

const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 6 });

function Tokens({ label, bucket }: { label: string; bucket: Bucket }) {
  const cost = bucket.pricedSubtotalUsd;
  const counts = bucket.usage;
  const writes = counts ? counts.cacheWrite5m + counts.cacheWrite1h : 0;
  return <div>
    <dt>{label}</dt>
    <dd>
      <span><b>{bucket.totalTokens.toLocaleString()}</b> tokens
        {bucket.unpricedTokens > 0 && <> ({bucket.unpricedTokens.toLocaleString()} unpriced)</>}</span>
      {' '}
      {counts && bucket.totalTokens > 0 && <span>
        {counts.input.toLocaleString()} fresh input · {counts.output.toLocaleString()} output · {counts.cacheRead.toLocaleString()} cache reads
        {writes > 0 && <> · {writes.toLocaleString()} cache writes</>}
      </span>}
      <span>{cost === null ? 'No priced subtotal' :
        <>Priced subtotal <b>{cost > 0 && cost < 0.000001 ? '<$0.000001' : usd.format(cost)}</b></>}</span>
    </dd>
  </div>;
}

// A cue marks a count that needs a look. The number itself still carries the meaning.
function Metric({ label, value, cue }: { label: string; value: string | number; cue?: 'warn' | 'bad' | 'good' }) {
  return <div className={cue}>
    <dt>{label}</dt>
    <dd>{value}</dd>
  </div>;
}

function Breakdown({ title, data }: { title: string; data: Summary }) {
  const coverage = data.costCoverage;
  return <>
    <h4>{title}</h4>
    <dl className="usage-tokens">
      <Tokens label="Observed" bucket={data.observed} />
      <Tokens label="Estimated" bucket={data.estimated} />
    </dl>
    <dl className="usage-metrics">
      <Metric label="Elapsed" value={duration(data.elapsedMs)} />
      <Metric label="Active" value={duration(data.activeDurationMs)} />
      <Metric label="Attempts" value={data.attempts} />
      <Metric label="Failed" value={data.failedAttempts} cue={data.failedAttempts ? 'bad' : undefined} />
      <Metric label="Unresolved" value={data.unresolvedAttempts} cue={data.unresolvedAttempts ? 'warn' : undefined} />
      <Metric label="Cost coverage" value={coverage[0].toUpperCase() + coverage.slice(1)}
        cue={coverage === 'complete' ? 'good' : coverage === 'partial' ? 'warn' : undefined} />
      <Metric label="Missing usage" value={data.missingUsageCount} cue={data.missingUsageCount ? 'warn' : undefined} />
      <Metric label="Offline gaps" value={data.offlineGaps} cue={data.offlineGaps ? 'warn' : undefined} />
    </dl>
    {data.labels.length > 0 && <p className="usage-labels">{data.labels.map(label => label.replaceAll('-', ' ')).join(' · ')}</p>}
  </>;
}

function UsageReport({ spaceId, itemId }: Props) {
  const [report, setReport] = useState<Report | null | 'error'>();
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void fetchUsage(spaceId, itemId, signal).then(
      data => { if (!signal.aborted) setReport(data); },
      () => { if (!signal.aborted) setReport('error'); },
    );
    return () => controller.abort();
  }, [spaceId, itemId]);

  if (report === undefined) return <p role="status">Loading usage…</p>;
  if (report === 'error') return <p role="status">Usage unavailable. Reopen to retry.</p>;
  if (report === null) return <p role="status">No usage received.</p>;
  return <>
    <p>Totals include cached tokens and cover reported attempts only.</p>
    <Breakdown title="This task" data={report.task} />
    {report.tree.includedTaskCount > 1
      ? <Breakdown title={`Task tree (${report.tree.includedTaskCount} tasks, including this task)`} data={report.tree} />
      : <p>Task tree includes only this task.</p>}
  </>;
}

export function Usage(props: Props) {
  const [open, setOpen] = useState(false);
  return <details className="usage" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>Usage</summary>
    {open && <UsageReport {...props} />}
  </details>;
}
