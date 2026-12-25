// One dispatcher process for the LLP 0023 qualification runs. It is the
// dispatcher as shipped (`createDispatcher` with its default adapters), run
// directly and never installed: no launchd job, no real key, no real root.
// The harness gives it its own machine directory, key and installation.
//
// QUALIFY_CHILD is JSON:
//   root, origin          the machine directory and the fixture host
//   mode                  'cycles' (default) polls `cycles` times, then waits
//                         for its adapter calls; 'run' runs the loop until
//                         SIGTERM or an upgrade, like the launchd job
//   cycles, pause         how many polls and the pause between them (ms)
//   crash                 'afterRecord' kills the process between its record
//                         and the adapter call
//   holdFile              before the adapter call, wait until this file exists
//   cli                   options for the CLI adapter (stage 2 only)
// The last line on stdout is a JSON summary.
// @ref LLP 0023#qualification
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createDispatcher } from '../everywhere/dispatcher.mjs';

const options = JSON.parse(process.env.QUALIFY_CHILD ?? '{}');
const { root, origin, mode = 'cycles', cycles = 1, pause = 100, crash, holdFile } = options;

const signer = async (dir, name) => {
  const key = createPrivateKey(readFileSync(join(dir, name)));
  const open = createPublicKey(key);
  return { keyId: createHash('sha256').update(open.export({ type: 'spki', format: 'der' })).digest('hex'),
    signature: body => sign(null, Buffer.from(body), key).toString('base64') };
};
const wait = ms => new Promise(done => setTimeout(done, ms));
const hooks = {
  afterRecord: crash === 'afterRecord' ? () => process.kill(process.pid, 'SIGKILL') : undefined,
  beforeCall: holdFile ? async () => { while (!existsSync(holdFile)) await wait(50); } : undefined,
};
const deps = { hooks, ...(mode === 'run' && { sleep: () => wait(pause) }) };
const d = createDispatcher({ root, origin, signer }, deps);
const log = [];
if (mode === 'run') {
  process.once('SIGTERM', () => d.stop());
  const out = await d.run();
  console.log(JSON.stringify({ exited: out.exited, recovered: out.recovered }));
} else {
  const recovered = options.recover ? await d.recover() : undefined;
  for (let i = 0; i < cycles; i++) {
    const r = await d.cycle();
    log.push({ polled: r.polled, ...(r.status && { status: r.status }), ...(r.body?.reason && { reason: r.body.reason }),
      ...(r.claims !== undefined && { claims: r.claims }), ...(r.lookups !== undefined && { lookups: r.lookups }) });
    if (i < cycles - 1) await wait(pause);
  }
  await d.idle();
  console.log(JSON.stringify({ cycles: log, ...(recovered && { recovered }) }));
}
