// Local, synchronous publisher for a trusted, generated instruction block.
// The caller obtains explicit approval for these paths and this exact digest.
// Global provider files also affect non-T3 sessions. A process cannot infer
// another account's launch settings; run separately in each effective home.
import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, isAbsolute, join, resolve } from 'node:path';

const hash = (text) => createHash('sha256').update(text).digest('hex');
const stat = (path) => fs.lstatSync(path, { throwIfNoEntry: false });
const marker = 'ledger-operator-preferences';
const section = (name) =>
  new RegExp(
    '<!-- ' + name + ' v1 (new|existing) (0|1) ([a-f0-9]{64}) -->\\n([\\s\\S]*?)\\n<!-- /' + name + ' -->\\n',
  );

function checkDirectory(path) {
  const parent = dirname(path);
  if (parent !== path) checkDirectory(parent);
  const info = stat(path);
  if (info && !info.isDirectory()) throw Error('Unexpected provider directory or symlink at ' + path);
}

export function read(path) {
  checkDirectory(dirname(path));
  const info = stat(path);
  if (!info) return { path, text: null, mode: 0o600 };
  if (
    !info.isFile() ||
    info.nlink !== 1 ||
    info.size > 1024 * 1024 ||
    (process.getuid && info.uid !== process.getuid()) ||
    info.mode & 0o7000
  )
    throw Error('Expected a regular, owned instruction file at ' + path);
  const bytes = fs.readFileSync(path);
  const text = bytes.toString();
  if (text.includes('\0') || !Buffer.from(text).equals(bytes)) throw Error('Invalid instruction text at ' + path);
  return { path, text, mode: info.mode & 0o777 };
}

export function change({ path, text }, block, marker) {
  let prefix = text ?? '',
    suffix = '',
    origin = text === null ? 'new' : 'existing';
  if (prefix.includes(marker)) {
    const found = section(marker).exec(prefix);
    if (
      !found ||
      hash(found[2] + found[1] + found[4]) !== found[3] ||
      prefix.split(marker).length !== 3 ||
      (found[2] === '1' && prefix[found.index - 1] !== '\n')
    )
      throw Error('Managed instruction drift at ' + path);
    origin = found[1];
    suffix = prefix.slice(found.index + found[0].length);
    prefix = prefix.slice(0, found.index - Number(found[2]));
  }
  if (!block) return origin === 'new' && !prefix && !suffix ? null : prefix + suffix;
  const separator = prefix && !prefix.endsWith('\n') ? '\n' : '';
  const size = separator.length;
  return (
    prefix +
    separator +
    '<!-- ' +
    marker +
    ' v1 ' +
    origin +
    ' ' +
    size +
    ' ' +
    hash(size + origin + block) +
    ' -->\n' +
    block +
    '\n<!-- /' +
    marker +
    ' -->\n' +
    suffix
  );
}

function plan(home, env, block) {
  if (
    typeof block !== 'string' ||
    block.includes(marker) ||
    block.includes('\0') ||
    Buffer.byteLength(block) > 4096 ||
    (block && !block.trim())
  )
    throw Error('Invalid generated instructions');
  function root(path) {
    if (!isAbsolute(path) || /[\x00-\x1f]/.test(path)) throw Error('Expected an absolute provider home');
    // Darwin exposes the system temporary directory through /var/folders.
    const absolute = resolve(path);
    return process.platform === 'darwin' ? absolute.replace(/^\/(var|tmp)(?=\/|$)/, '/private/$1') : absolute;
  }
  const base = root(home);
  const codex = root(env.CODEX_HOME || join(base, '.codex'));
  const claude = root(env.CLAUDE_CONFIG_DIR || join(base, '.claude'));
  const gemini = join(base, '.gemini');
  if (env.GEMINI_HOME && root(env.GEMINI_HOME) !== gemini)
    throw Error('Verify the custom GEMINI_HOME before distributing rules');
  if (new Set([codex, claude, gemini]).size !== 3) throw Error('Provider homes overlap');
  const override = read(join(codex, 'AGENTS.override.md'));
  const normal = read(join(codex, 'AGENTS.md'));
  const useOverride = !!override.text?.trim();
  if (useOverride && normal.text?.includes(marker)) throw Error('Codex override hides managed instructions');
  for (const file of ['GEMINI.md', 'config/GEMINI.md', 'config/AGENTS.md']) {
    if (read(join(gemini, file)).text?.trim()) throw Error('Review alternate Antigravity instructions at ' + file);
  }
  const rules = join(gemini, 'config/rules');
  checkDirectory(rules);
  if (stat(rules) && fs.readdirSync(rules).some((file) => /\.md$/i.test(file)))
    throw Error('Review alternate Antigravity instructions at ' + rules);
  const files = [
    useOverride ? override : normal,
    read(join(claude, 'CLAUDE.md')),
    read(join(gemini, 'AGENTS.md')),
  ];
  const edits = files.map((before, i) => {
    const next = change(before, block, marker);
    const action =
      next === before.text ? 'unchanged' : next === null ? 'remove' : before.text === null ? 'create' : 'update';
    return {
      before,
      next,
      target: { provider: ['codex', 'claude', 'antigravity'][i], path: before.path, action },
    };
  });
  const digest = hash(JSON.stringify(['ledger-distribution-v1', block, override, normal, files]));
  return { edits, result: { digest, targets: edits.map((e) => e.target) } };
}

export function preview(home, env, block) {
  return plan(home, env, block).result;
}

// Atomic per file, with compensating writes on ordinary failures. Requires
// trusted local directories. No lock against unrelated processes, no crash
// transaction across homes. Re-preview after interruptions or partial rollout.
export function replace(before, text, created, outputMode = before.mode) {
  const { path, mode } = before;
  const parent = dirname(path);
  checkDirectory(parent);
  if (!stat(parent)) {
    const first = fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
    if (first)
      for (let dir = parent; ; dir = dirname(dir)) {
        created.push(dir);
        if (dir === first) break;
      }
  }
  const temp = join(parent, '.ledger-' + randomUUID());
  let staged = false;
  try {
    if (text !== null) {
      fs.writeFileSync(temp, text, { flag: 'wx', mode: 0o600 });
      staged = true;
      fs.chmodSync(temp, outputMode);
    }
    const current = read(path);
    if (current.mode !== mode || current.text !== before.text) throw Error('Concurrent edit at ' + path);
    if (text === null) fs.unlinkSync(path);
    else fs.renameSync(temp, path);
  } finally {
    if (staged && stat(temp)) fs.unlinkSync(temp);
  }
}

export function apply(home, env, block, digest) {
  const { edits, result } = plan(home, env, block);
  if (result.digest !== digest) throw Error('Stale distribution preview. Review the current files again.');
  const done = [],
    created = [];
  try {
    for (const edit of edits) {
      if (edit.target.action === 'unchanged') continue;
      replace(edit.before, edit.next, created);
      done.push(edit);
    }
    const check = plan(home, env, block);
    if (check.edits.some((e) => e.target.action !== 'unchanged')) throw Error('Provider selection changed');
    return { ...result, applied: true };
  } catch (error) {
    const failed = [];
    for (const { before, next } of done.reverse()) {
      try {
        replace(
          { ...before, text: next, mode: next === null ? 0o600 : before.mode },
          before.text,
          created,
          before.mode,
        );
      } catch {
        failed.push(before.path);
      }
    }
    for (const dir of created) {
      try {
        fs.rmdirSync(dir);
      } catch {
        failed.push(dir);
      }
    }
    throw Error(
      error.message + (failed.length ? '. Rollback incomplete: ' + failed.join(', ') : '. Rolled back.'),
    );
  }
}
