import { MessageChannel, receiveMessageOnPort, Worker } from 'node:worker_threads';
import { main as applyPolicy } from '../tools/apply-policy.js';
import { main as deploy, replaceChildrenForTests, type Children } from '../tools/deploy.js';
import { PATH_WITHOUT_CLAUDE, REPO, runEnv } from './helpers.js';

/** What a deploy run gives a test: the fields of run()'s result that tests read. */
export type DeployRun = { status: number | null; stdout: string; stderr: string };

/** What a test may change in a run: variables added to run()'s environment, and how deploy runs bin/ledger. */
export type DeployHereOptions = { env?: NodeJS.ProcessEnv; ledger?: Children['ledger'] };

/**
 * Runs `bin/deploy args` as run() does, but inside this process, with bin/ledger and tools/apply-policy.ts too. Skips
 * what only bin/deploy does before tools/deploy.ts: its Node and --kind checks, the pull check and npm ci.
 */
export const deployHere = (home: string, ...args: string[]): DeployRun => deployHereWith(home, {}, ...args);

/** deployHere with no `claude` executable anywhere on PATH, as runWithoutClaude(). */
export const deployHereWithoutClaude = (home: string, ...args: string[]): DeployRun => deployHereWith(home, { env: { PATH: PATH_WITHOUT_CLAUDE } }, ...args);

/**
 * deployHere with the changes of `options`. Synchronous from start to end, so no other code of this process runs while
 * it has the process's environment, working folder, stdin, output streams and exit code; it puts each back before it returns.
 */
export function deployHereWith(home: string, { env = {}, ledger = ledgerInWorker }: DeployHereOptions, ...args: string[]): DeployRun {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const undo: (() => void)[] = [];
  try {
    // As bin/deploy sets it for the commands deploy runs.
    undo.push(useEnv({ ...runEnv(home), DEPLOY_REPO: REPO.replace(/\/+$/, ''), ...env }));
    const cwd = process.cwd();
    process.chdir(REPO);
    undo.push(() => process.chdir(cwd));
    // run() gives deploy no stdin. Reading the real process.stdin, even its isTTY, would make a pipe on fd 0 nonblocking.
    undo.push(shadow(process, 'stdin', { isTTY: false }));
    undo.push(collect(process.stdout, stdout), collect(process.stderr, stderr));
    undo.push(replaceChildrenForTests({ ledger, policy: policyHere, stderr: 'pipe' }));
    const exitCode = process.exitCode;
    process.exitCode = undefined;
    undo.push(() => {
      process.exitCode = exitCode;
    });
    deploy(args);
    return { status: Number(process.exitCode ?? 0), stdout: stdout.join(''), stderr: stderr.join('') };
  } finally {
    for (const step of undo.reverse()) step();
  }
}

/** Sets process.env to `env`, an undefined value unset, in place: os.homedir() and os.tmpdir() read the variables Node sets. */
function useEnv(env: NodeJS.ProcessEnv): () => void {
  const saved = { ...process.env };
  const apply = (next: NodeJS.ProcessEnv): void => {
    for (const name of Object.keys(process.env)) if (next[name] === undefined) delete process.env[name];
    for (const [name, value] of Object.entries(next)) if (value !== undefined) process.env[name] = value;
  };
  apply(env);
  return () => apply(saved);
}

function shadow<T extends object>(target: T, key: keyof T, value: unknown): () => void {
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { value, configurable: true });
  return () => {
    if (descriptor) Object.defineProperty(target, key, descriptor);
    else delete target[key];
  };
}

function collect(stream: NodeJS.WriteStream, into: string[]): () => void {
  const write = (chunk: string | Uint8Array): boolean => {
    into.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  };
  return shadow(stream, 'write', write);
}

/** tools/apply-policy.ts as deploy runs it, but here; a failure prints its stack, as Node does for the command. */
function policyHere(args: string[]): number {
  try {
    return applyPolicy(args);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
    return 1;
  }
}

/**
 * A runner of ledger commands, from `home` and with this process's environment, as bin/ledger would run them: through
 * the runLedger of `module`, in tests/fixtures/ledger-worker.mjs.
 */
export function ledgerWorker({ module = new URL('../tools/ledger/cli.ts', import.meta.url).href, timeoutMs = 120_000 } = {}): Children['ledger'] {
  let running: { worker: Worker; alive: Int32Array } | undefined;
  const start = (): { worker: Worker; alive: Int32Array } => {
    const alive = new Int32Array(new SharedArrayBuffer(4));
    alive[0] = 1;
    const worker = new Worker(new URL('./fixtures/ledger-worker.mjs', import.meta.url), { workerData: { module, alive } });
    // The worker waits for the next command; it must not keep the test process alive once the tests are done.
    worker.unref();
    // The command it stopped in got the error already; unheard here, it would be thrown in this thread.
    const forget = (): void => {
      if (running?.worker === worker) running = undefined;
    };
    worker.on('error', forget).on('exit', forget);
    return { worker, alive };
  };
  return (home, args) => {
    // Read rather than wait for the exit event, which cannot reach this thread between two calls of one deploy.
    if (!running || Atomics.load(running.alive, 0) === 0) running = start();
    const { worker } = running;
    const done = new Int32Array(new SharedArrayBuffer(4));
    const { port1, port2 } = new MessageChannel();
    worker.postMessage({ args, cwd: home, env: { ...process.env }, done, port: port2 }, [port2]);
    const waited = Atomics.wait(done, 0, 0, timeoutMs);
    const reply = receiveMessageOnPort(port1)?.message as { code: number; stdout: string; stderr: string } | { error: string } | undefined;
    port1.close();
    if (waited === 'timed-out') {
      void worker.terminate();
      running = undefined;
    }
    if (waited === 'timed-out' || reply === undefined) throw new Error(`ledger ${args.join(' ')} gave no answer in the worker`);
    if ('error' in reply) throw new Error(`ledger ${args.join(' ')} failed in the worker: ${reply.error}`);
    const { code, stdout, stderr } = reply;
    return { pid: 0, output: [null, stdout, stderr], stdout, stderr, status: code, signal: null };
  };
}

const ledgerInWorker = ledgerWorker();
