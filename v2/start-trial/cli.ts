import { once } from 'node:events';
import { fixture } from './fixture.js';

const [command, arg, ...extra] = process.argv.slice(2);
if (!extra.length && command === 'serve' && (arg === 'cli' || arg === 'canvas' || arg === 'race')) {
  const trial = await fixture(arg);
  try {
    console.log(trial.url);
    await Promise.race([once(process, 'SIGINT'), once(process, 'SIGTERM')]);
  } finally { await trial.close(); }
} else if (!extra.length && command === 'start' && /^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9-]{36}\/$/.test(arg)) {
  const before = performance.now();
  const response = await fetch(arg + 'cli', { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw Error('Reservation unconfirmed: ' + response.status);
  const result = await response.json();
  console.log(JSON.stringify({ ...result, elapsedMs: performance.now() - before }));
} else {
  throw Error('Usage: cli.ts serve cli|canvas|race OR cli.ts start FIXTURE_URL');
}
