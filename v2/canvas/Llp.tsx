import type { LlpReference } from '../core/llp.js';

export function documentLabel(ref: LlpReference) {
  return 'LLP ' + ref.number + ' · ' + ref.title;
}

export function LlpLink({ reference, compact = false }: { reference: LlpReference; compact?: boolean }) {
  const label = documentLabel(reference);
  const section = reference.section?.replace(/-+/g, ' ');
  const title = section ? label + ' · ' + section : label;
  return <a className="llp-link" href={reference.url} target="_blank" rel="noreferrer"
    title={title} aria-label={title} onClick={event => event.stopPropagation()}>
    {compact ? 'LLP ' + reference.number : <>{label}{section && <span>§ {section}</span>}</>}
  </a>;
}
