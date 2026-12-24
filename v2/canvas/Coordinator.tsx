import { exactTime } from '../core/evidence-age.js';
import { useEffect, useState } from 'react';
import { Ago } from './Ago';
import type { CoordinatorSnapshot } from '../core/report-owner.js';

export function Coordinator({ space, root }: { space: string; root: string }) {
  const [state, setState] = useState<CoordinatorSnapshot>();
  useEffect(() => {
    const controller = new AbortController();
    const path = '/api/spaces/' + encodeURIComponent(space) + '/items/' + encodeURIComponent(root) + '/coordinator';
    fetch(path, { cache: 'no-store', signal: controller.signal })
      .then(response => response.ok ? response.json() : null)
      .then(snapshot => { if (!controller.signal.aborted && snapshot) setState(snapshot); })
      .catch(() => {}); // Optional evidence. A reporter is never the fallback owner.
    return () => controller.abort();
  }, [space, root]);
  if (!state) return null;
  const { owner, generation, observedAt, mandate, workers, deadline, hold, lastStop } = state;
  return <section aria-label="Coordinator snapshot">
    <p>Coordinator · <b>{owner}</b> · generation {generation} · as of <Ago at={observedAt} /></p>
    {mandate && <p>{mandate.used}{mandate.limit !== null && ' of ' + mandate.limit} starts used
      {deadline !== null && ' · deadline ' + exactTime(deadline)}</p>}
    <p>Last assessed running · {workers.running} · uncertain · {workers.uncertain} · awaiting verification · {workers.reported}</p>
    {hold && <p>On hold · {hold}</p>}
    {lastStop && <p>Last stop · {lastStop}</p>}
  </section>;
}
