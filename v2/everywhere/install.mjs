#!/usr/bin/env node
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync,
  realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const version = '0.6.0';
const legacy = ['install.mjs', 'client.mjs', 'skill/SKILL.md'];
const files = [...legacy, 'spaces.mjs'];
const root = join(realpathSync(homedir()), '.local/share/ledger-everywhere');
const current = join(root, 'current');
const links = [
  ['.local/bin/ledger-v2', 'install.mjs'],
  ['.agents/skills/ledger-everywhere', 'skill'],
  ['.claude/skills/ledger-everywhere', 'skill'],
].map(([path, target]) => [join(realpathSync(homedir()), path), join(current, target)]);
const stat = path => lstatSync(path, { throwIfNoEntry: false });
const hash = path => createHash('sha256').update(readFileSync(path)).digest('hex');
function config(url, space) {
  if (!/^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+\.ts\.net(?::[1-9]\d{0,4})?\/?$/.test(url) ||
      !/^[a-zA-Z0-9_-]{1,128}$/.test(space)) throw Error('Expected a Tailscale HTTPS origin and space ID');
  return { origin: new URL(url).origin, space };
}
function readRelease(path) {
  if (dirname(path) !== root || !/^release-[a-zA-Z0-9]+$/.test(path.slice(root.length + 1)) ||
      !stat(path)?.isDirectory()) throw Error('Unmanaged release');
  const data = JSON.parse(readFileSync(join(path, 'release.json'), 'utf8'));
  config(data.origin, data.space);
  for (const name of (/^0\.[1-5]\.0$/.test(data.version) ? legacy : files)) {
    const file = join(path, name);
    if (!stat(file)?.isFile() || hash(file) !== data.hashes[name]) throw Error('Release mismatch in ' + name);
  }
  return data;
}
function checkLinks(required) {
  for (const [path, target] of links) {
    const info = stat(path);
    if (!info && !required) continue;
    if (!info?.isSymbolicLink() || readlinkSync(path) !== target) throw Error('Missing or conflicting installation at ' + path);
  }
}
function activate(path) {
  const temp = current + '-' + randomUUID();
  symlinkSync(path, temp);
  try { renameSync(temp, current); }
  finally { if (stat(temp)) unlinkSync(temp); }
}
function install(args) {
  const rollback = args.length === 1 && args[0] === '--rollback';
  const planning = args.length === 5 && args[4] === '--planning';
  if (planning) args = args.slice(0, 4);
  if (!rollback && (args.length !== 4 || args[0] !== '--url' || args[2] !== '--space')) {
    throw Error('Usage: node install.mjs --url https://HOST.TAILNET.ts.net:8444 --space ID [--planning] | --rollback');
  }
  const settings = rollback ? null : { ...config(args[1], args[3]), planning };
  const hashes = Object.fromEntries(files.map(name => [name, hash(join(import.meta.dirname, name))]));
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const lock = join(root, 'install.lock');
  mkdirSync(lock);
  try {
    const prior = stat(current) ? readlinkSync(current) : null;
    const old = prior && readRelease(prior);
    checkLinks(Boolean(prior));
    if (rollback) {
      if (!old) throw Error('No active installation');
      if (!old.previous) {
        for (const [path] of links) unlinkSync(path);
        unlinkSync(current);
        return { active: false, retained: prior };
      }
      const previous = readRelease(old.previous);
      activate(old.previous);
      return { active: true, version: previous.version, release: old.previous };
    }
    if (old && old.origin === settings.origin && old.space === settings.space && !!old.planning === planning &&
        files.every(name => old.hashes[name] === hashes[name])) return { version, unchanged: true, release: prior };
    const path = mkdtempSync(join(root, 'release-'));
    const created = [];
    try {
      mkdirSync(join(path, 'skill'));
      for (const name of files) copyFileSync(join(import.meta.dirname, name), join(path, name));
      chmodSync(join(path, 'install.mjs'), 0o700);
      writeFileSync(join(path, 'release.json'), JSON.stringify({ version, ...settings, hashes, previous: prior }));
      readRelease(path);
      for (const [dest, target] of links) {
        if (stat(dest)) continue;
        mkdirSync(dirname(dest), { recursive: true });
        symlinkSync(target, dest);
        created.push(dest);
      }
      checkLinks(true);
      activate(path);
    } catch (error) {
      for (const dest of created) unlinkSync(dest);
      rmSync(path, { recursive: true });
      throw error;
    }
    return { version, ...settings, release: path };
  } finally { rmSync(lock, { recursive: true }); }
}
async function main(args) {
  if (dirname(import.meta.dirname) !== root) return install(args);
  const release = readRelease(import.meta.dirname);
  if (release.version !== version || readlinkSync(current) !== import.meta.dirname) throw Error('Inactive or mismatched version');
  checkLinks(true);
  const { origin, hashes } = release;
  const { resolveArgs } = await import('./spaces.mjs');
  const resolved = await resolveArgs(origin, release.space, args);
  if ('result' in resolved) return resolved.result;
  const { space } = resolved;
  args = resolved.args;
  const status = { version, origin, space, hashes, profile: release.planning ? 'selected-planning' : 'read-only', links: links.map(([path]) => path) };
  if (args.length === 1 && args[0] === 'doctor') return status;
  const { run, planning } = await import('./client.mjs');
  if (args[0] === 'prepare' || args[0] === 'submit') {
    if (!release.planning) throw Error('Read-only installation');
    if (args[0] === 'prepare' && args.length === 4 && args[3] === '-' &&
        ['create-tree', 'update-tree'].includes(args[1])) args[3] = readFileSync(0, 'utf8');
    return planning(origin, space, args, root);
  }
  const result = await run(origin, space, args);
  return args[0] === 'doctor' ? { ...status, ...result } : result;
}
try {
  if (Number(process.versions.node.split('.')[0]) < 22) throw Error('Node 22 or newer required');
  console.log(JSON.stringify(await main(process.argv.slice(2))));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
