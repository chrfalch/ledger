import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import type { CanvasRegistry, CanvasSnapshot } from '../core/canvas-registry.js';

export const reference = (canvas: CanvasSnapshot) => canvas.number + '@' + canvas.identity;

// Match Ledger Everywhere. A conversation identifier routes UI requests only.
export function canvasTarget(registry: CanvasRegistry, scope: string, env: NodeJS.ProcessEnv) {
  const key = ['T3CODE_THREAD_ID', 'CODEX_THREAD_ID'].find(k => env[k]?.trim());
  const file = key && env.HOME ? join(env.HOME, '.local/share/ledger-everywhere/canvas-defaults',
    createHash('sha256').update(JSON.stringify([scope, key, env[key]])).digest('hex')) : undefined;
  function lookup(explicit?: string) {
    let ref = explicit ?? env.LEDGER_CANVAS;
    if (ref === undefined && file && lstatSync(file, { throwIfNoEntry: false })?.isFile())
      ref = readFileSync(file, 'utf8').trim();
    const match = /^(\d{1,3})(?:@([^@]+))?$/.exec(ref ?? '');
    if (!match || (!explicit && !match[2])) throw Error('Specify --canvas NUMBER or use-canvas NUMBER');
    const canvas = registry.read(Number(match[1]));
    if (match[2] && canvas.identity !== match[2]) throw Error('Canvas number reassigned. Ask for the current canvas.');
    return canvas;
  }
  function remember(ref?: string) {
    if (!file) throw Error('No conversation ID. Supply --canvas NUMBER for each command.');
    if (ref === undefined) {
      rmSync(file, { force: true });
      return { forgotten: true };
    }
    const canvas = lookup(ref);
    const dir = dirname(file);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!lstatSync(dir).isDirectory()) throw Error('Invalid canvas defaults directory');
    const temp = file + '.' + randomUUID();
    writeFileSync(temp, reference(canvas), { flag: 'wx', mode: 0o600 });
    try { renameSync(temp, file); } finally { rmSync(temp, { force: true }); }
    return { ...canvas, reference: reference(canvas) };
  }
  return { lookup, remember };
}
