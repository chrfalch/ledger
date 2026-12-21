import type { DeliveryStep } from '../core/delivery-order.js';
import type { ExternalNode } from './flowContent';
import { content } from './PullRequests';
import { inlineRows } from './InlineDeliveriesModel';
import './InlineDeliveries.css';

export { inlineHeight } from './InlineDeliveriesModel';

export function InlineDeliveries({ nodes, steps }: { nodes: ExternalNode[]; steps?: DeliveryStep[] }) {
  const rows = inlineRows(nodes, steps);
  if (!rows.length) return null;
  return <ul aria-label="Deliveries" className="inline-deliveries nodrag nopan">
    {rows.map(({ node, id, height, detail }) => {
      const { kind, label, title, header, signals, date, fresh, cachedMerge } = content(node);
      const freshness = fresh ? 'Checked' : cachedMerge || kind === 'npm' ? 'Last check' : 'Stale';
      const checked = date == null ? 'Not checked' : freshness + ' · ' +
        new Date(date).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' });
      return <li key={id} data-delivery-id={id} className={kind + '-node'} aria-label={label}
        data-stale={(!fresh && !cachedMerge) || undefined} style={{ height }}>
        {header}
        <div className="inline-name" title={title}>{title}</div>
        <div className="inline-signals">{signals}</div>
        <div className="inline-detail" title={detail}>{detail}</div>
        <div className="inline-checked" title={checked}>{checked}</div>
      </li>;
    })}
  </ul>;
}
