import { useEffect, useState } from 'react';
import './usage.css';

type Props = { spaceId: string; itemId: string };
type Bucket = { totalTokens: number; unpricedTokens: number; pricedSubtotalUsd: number | null };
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

function validSummary(data: Summary) {
  return data && [data.attempts, data.failedAttempts, data.unresolvedAttempts, data.missingUsageCount,
    data.offlineGaps, data.includedTaskCount, data.activeDurationMs].every(count)
    && (data.elapsedMs === null || count(data.elapsedMs))
    && ['complete', 'partial', 'unavailable'].includes(data.costCoverage)
    && Array.isArray(data.labels) && data.labels.every(label => typeof label === 'string')
    && [data.observed, data.estimated].every(bucket => bucket && count(bucket.totalTokens)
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
  return <p><strong>{label}</strong> {bucket.totalTokens.toLocaleString()} tokens
    {bucket.unpricedTokens > 0 && <> ({bucket.unpricedTokens.toLocaleString()} unpriced)</>}
    {cost === null ? ' · No priced subtotal' : <> · Priced subtotal {cost > 0 && cost < 0.000001 ? '<$0.000001' : usd.format(cost)}</>}
  </p>;
}

function Breakdown({ title, data }: { title: string; data: Summary }) {
  return <>
    <h4>{title}</h4>
    <Tokens label="Observed" bucket={data.observed} />
    <Tokens label="Estimated" bucket={data.estimated} />
    <p>Elapsed {duration(data.elapsedMs)} · Active {duration(data.activeDurationMs)}</p>
    <p>Attempts {data.attempts} · Failed {data.failedAttempts} · Unresolved {data.unresolvedAttempts}</p>
    <p>Cost coverage {data.costCoverage} · Missing usage {data.missingUsageCount} · Offline gaps {data.offlineGaps}</p>
    {data.labels.length > 0 && <p>{data.labels.map(label => label.replaceAll('-', ' ')).join(' · ')}</p>}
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
