import { pilotSampler, sample } from './index.js';

// Keep the original no-argument sample. Explicit machine mode produces one
// projection row for a disposable comparison, never a heartbeat or enrolment.
const args = process.argv.slice(2);
if (!args.length) {
  console.log(JSON.stringify(await sample()));
} else if (args.length === 2 && args[0] === '--machine' && /^[a-zA-Z0-9_-]{1,64}$/.test(args[1])) {
  const measure = pilotSampler();
  const lastSeen = Date.now();
  console.log(JSON.stringify({ id: args[1], lastSeen, ...await measure() }));
} else {
  console.error('Expected --machine ID or no arguments');
  process.exitCode = 1;
}
