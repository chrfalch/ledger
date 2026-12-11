import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { byCodeUnit } from './store.js';

/** Gives the folder that holds the built page, index.html, building it first when the sources changed since the last build. */
export type PageBuild = () => Promise<string>;

const LEDGER_REPO = fileURLToPath(new URL('../../', import.meta.url));
const BUILD_TIMEOUT_MS = 5 * 60_000;
const SKIPPED_FOLDERS = new Set(['node_modules', 'dist']);

export const pageCache = (home: string): string => path.join(home, '.cache', 'ledger', 'web');

async function filesUnder(folder: string): Promise<string[]> {
  const entries = await readdir(folder, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map((entry) => {
      const file = path.join(folder, entry.name);
      if (entry.isDirectory()) return SKIPPED_FOLDERS.has(entry.name) ? [] : filesUnder(file);
      return entry.isFile() ? [file] : [];
    }),
  );
  return nested.flat();
}

const SCRIPT = /\.[cm]?[jt]sx?$/;
/** The specifier of `from '…'`, `import '…'` and `import('…')`. */
const IMPORT = /\bfrom\s*['"]([^'"]+)['"]|\bimport\s*\(?\s*['"]([^'"]+)['"]/g;
// A type import puts nothing in the page, and following it would reach most of the CLI through board.ts.
const TYPE_ONLY = /\b(?:import|export)\s+type\b[^;'"]*?\bfrom\s*['"][^'"]+['"]/g;
const TEST = /\.test\.[cm]?[jt]sx?$/;

/** The file `specifier` names from `file`: the tools import TypeScript modules by their .js name, as Node.js runs them. */
function importedFile(file: string, specifier: string): string {
  const target = path.resolve(path.dirname(file), specifier);
  return [target, target.replace(/\.js$/, '.ts'), `${target}.ts`, `${target}.tsx`].find((candidate) => existsSync(candidate) && statSync(candidate).isFile()) ?? target;
}

/** `files` and every file their scripts import by a relative path, followed through the imports of each, such as the rule modules of tools/ledger. */
async function withImports(files: readonly string[]): Promise<string[]> {
  const reached = new Set(files);
  // A Set visits what is added to it while it is iterated, so this walks the imports to the end.
  for (const file of reached) {
    if (!SCRIPT.test(file) || TEST.test(file) || !existsSync(file) || !statSync(file).isFile()) continue;
    for (const [, from, imported] of (await readFile(file, 'utf8')).replace(TYPE_ONLY, '').matchAll(IMPORT)) {
      const specifier = from ?? imported;
      if (specifier.startsWith('.')) reached.add(importedFile(file, specifier));
    }
  }
  return [...reached];
}

/** A hash of what the page is built from: everything in web/ and the modules it imports, the Vite config and the locked package versions. */
async function sourceHash(repo: string): Promise<string> {
  const files = await withImports([...(await filesUnder(path.join(repo, 'web'))), path.join(repo, 'vite.config.ts'), path.join(repo, 'package-lock.json')]);
  const hash = createHash('sha256');
  for (const file of files.map((file) => path.relative(repo, file)).sort(byCodeUnit)) {
    hash.update(`${file}\0`);
    const at = path.join(repo, file);
    hash.update(existsSync(at) && statSync(at).isFile() ? await readFile(at) : '(none)');
    hash.update('\0');
  }
  return hash.digest('hex').slice(0, 16);
}

/**
 * The one line of Vite's output that says why it failed: the Node.js version it asks for, else its first message, past
 * the headings such as "error during build:", the "✗ Build failed" summary and the stack.
 */
export function reasonOf(stderr: string, fallback: string): string {
  const lines = stderr
    .replace(/\u001b\[[0-9;]*m/g, '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.endsWith(':') && !line.startsWith('✗') && !line.startsWith('at '));
  return lines.find((line) => /requires Node\.js/i.test(line)) ?? lines[0] ?? fallback;
}

function runVite(repo: string, outDir: string, env: NodeJS.ProcessEnv): Promise<void> {
  const vite = path.join(repo, 'node_modules', 'vite', 'bin', 'vite.js');
  if (!existsSync(vite)) return Promise.reject(new Error(`Vite is not installed in ${repo}: run npm install there.`));
  const args = [vite, 'build', '--config', path.join(repo, 'vite.config.ts'), '--outDir', outDir, '--emptyOutDir', '--logLevel', 'error'];
  return new Promise((resolve, reject) => {
    execFile(process.execPath, args, { cwd: repo, env, timeout: BUILD_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 }, (error, _stdout, stderr) => {
      if (error) reject(new Error(`vite build failed: ${reasonOf(stderr, error.message)}`));
      else resolve();
    });
  });
}

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/** Removes the page of every hash but those in `kept`, and every build whose process is gone; one that cannot be removed stays. */
async function removeOlderPages(cache: string, kept: ReadonlySet<string>): Promise<void> {
  const older = (await readdir(cache).catch(() => [])).filter((name) => {
    const [hash = name, pid] = name.split('.building-');
    return pid === undefined ? !kept.has(hash) : !isAlive(Number(pid));
  });
  await Promise.all(older.map((name) => rm(path.join(cache, name), { recursive: true, force: true }).catch(() => {})));
}

/**
 * Builds the page of the Ledger checkout `repo` with its own Vite on first use, into `<cache>/<hash of its sources>/`, and builds
 * again once the sources change. Requests that come during a build share it. A build whose sources changed while it ran is
 * not kept, and the changed sources are built once more. A build that fails is printed once and given
 * to each request that waited for it as the error; the next request tries again.
 */
export function pageBuilder({ cache, print, env, repo = LEDGER_REPO }: { cache: string; print: (text: string) => void; env: NodeJS.ProcessEnv; repo?: string }): PageBuild {
  const builds = new Map<string, Promise<string>>();
  let latest: string | undefined;
  /** The page of the sources of `hash`, or undefined when they changed while Vite read them. */
  const build = async (hash: string): Promise<string | undefined> => {
    const folder = path.join(cache, hash);
    if (existsSync(path.join(folder, 'index.html'))) return folder;
    // Built aside and renamed into place, so that a build cut short is never served.
    const building = `${folder}.building-${process.pid}`;
    await rm(building, { recursive: true, force: true });
    await mkdir(cache, { recursive: true });
    print('Building the task page with Vite.');
    try {
      await runVite(repo, building, env);
      if (!existsSync(path.join(building, 'index.html'))) throw new Error('vite build wrote no index.html.');
      // Vite reads the checkout as it is, not as it was hashed.
      if ((await sourceHash(repo)) !== hash) return undefined;
      await rm(folder, { recursive: true, force: true });
      await rename(building, folder);
      // A build of sources that changed again since it started must not remove the page of the newer ones.
      if (hash === latest) await removeOlderPages(cache, new Set([hash, ...builds.keys()]));
      return folder;
    } finally {
      await rm(building, { recursive: true, force: true });
    }
  };
  const failed = (error: unknown): never => {
    const reason = error instanceof Error ? error.message : String(error);
    print(`Could not build the task page: ${reason}`);
    throw new Error(reason);
  };
  const latestHash = async (): Promise<string> => {
    latest = await sourceHash(repo).catch(failed);
    return latest;
  };
  /** The build of `hash` that requests share; when its sources change during it, the build of the changed ones, unless that is `again`. */
  const shared = (hash: string, again: boolean): Promise<string> => {
    let started = builds.get(hash);
    if (started === undefined) {
      started = build(hash)
        .catch(failed)
        .finally(() => builds.delete(hash))
        .then(async (folder) => folder ?? (again ? failed(new Error('the page sources changed during two builds in a row.')) : shared(await latestHash(), true)));
      builds.set(hash, started);
    }
    return started;
  };
  return async () => shared(await latestHash(), false);
}
