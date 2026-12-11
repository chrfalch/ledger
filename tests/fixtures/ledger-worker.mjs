// Runs ledger commands for tests/deploy-here.ts, which runs deploy in the test process. Deploy waits for bin/ledger
// synchronously and the in-process ledger is async, so each command runs here, on its own thread, while the test's
// thread waits on `done`. Each message: { args, cwd, env, done, port }; the reply goes to `port` before `done` is set.
import { parentPort } from 'node:worker_threads';

const loaded = import(new URL('../../tools/ledger/cli.ts', import.meta.url).href).catch((error) => error);

parentPort.on('message', async ({ args, cwd, env, done, port }) => {
  try {
    const cli = await loaded;
    if (cli instanceof Error) throw cli;
    // As bin/ledger inherits deploy's environment: a worker's process.env is its own copy.
    for (const name of Object.keys(process.env)) if (!(name in env)) delete process.env[name];
    Object.assign(process.env, env);
    const { code, stdout, stderr } = await cli.runLedger(args, { home: env.HOME, cwd, env });
    port.postMessage({ code, stdout, stderr });
  } catch (error) {
    port.postMessage({ error: error instanceof Error ? error.stack : String(error) });
  } finally {
    port.close();
    Atomics.store(done, 0, 1);
    Atomics.notify(done, 0);
  }
});
