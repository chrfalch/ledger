// Runs ledger commands for tests/deploy-here.ts, which runs deploy in the test process. Deploy waits for bin/ledger
// synchronously and the in-process ledger is async, so each command runs here, on its own thread, through the runLedger
// of workerData.module, while the test's thread waits on `done`. Each message: { args, cwd, env, done, port }; the reply
// goes to `port` before `done` is set. workerData.alive drops to 0 when this thread ends.
import { parentPort, workerData } from 'node:worker_threads';

const loaded = import(workerData.module).catch((error) => error);

/** The command the test's thread waits for, if any. */
let waiting;
let uncaught;

function reply({ done, port }, message) {
  port.postMessage(message);
  port.close();
  Atomics.store(done, 0, 1);
  Atomics.notify(done, 0);
}

process.on('uncaughtExceptionMonitor', (error) => {
  uncaught = error;
});

// Also after process.exit() or an uncaught error: else the waiting command, and each later one, waits until its time limit.
process.on('exit', (code) => {
  Atomics.store(workerData.alive, 0, 0);
  if (waiting) reply(waiting, { error: uncaught?.stack ?? `the ledger worker exited with code ${code}` });
});

parentPort.on('message', async ({ args, cwd, env, done, port }) => {
  waiting = { done, port };
  let message;
  try {
    const cli = await loaded;
    if (cli instanceof Error) throw cli;
    // As bin/ledger inherits deploy's environment: a worker's process.env is its own copy.
    for (const name of Object.keys(process.env)) if (!(name in env)) delete process.env[name];
    Object.assign(process.env, env);
    const { code, stdout, stderr } = await cli.runLedger(args, { home: env.HOME, cwd, env });
    message = { code, stdout, stderr };
  } catch (error) {
    message = { error: error instanceof Error ? error.stack : String(error) };
  }
  waiting = undefined;
  reply({ done, port }, message);
});
