#!/usr/bin/env node
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync,
  realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const version = '0.53.0';
const legacy = ['install.mjs', 'client.mjs', 'skill/SKILL.md'];
const previousFiles = [...legacy, 'spaces.mjs'];
const beforeSubscriptions = [...previousFiles, 'rules.mjs', 'distribute.mjs'];
const beforeMachine = [...beforeSubscriptions, 'subscriptions.mjs'];
const beforeAgentRules = [...beforeMachine, 'machine.mjs'];
const beforeGuides = [...beforeAgentRules, 'agent-rules.mjs'];
const beforeDispatch = [...beforeGuides, 'guides.mjs'];
const beforeCli = [...beforeDispatch, 'dispatcher.mjs', 'record-adapter.mjs'];
const beforeT3 = [...beforeCli, 'cli-adapter.mjs'];
const files = [...beforeT3, 't3-adapter.mjs'];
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
  for (const name of (/^0\.[1-5]\.0$/.test(data.version) ? legacy : /^0\.(?:[6-9]|1[0-6])\./.test(data.version) ? previousFiles :
    /^0\.(?:1[7-9]|2\d|3[0-5])\./.test(data.version) ? beforeSubscriptions :
    /^0\.(?:3[6-9]|4[0-2])\./.test(data.version) ? beforeMachine :
    /^0\.43\./.test(data.version) ? beforeAgentRules :
    /^0\.4[4-8]\./.test(data.version) ? beforeGuides :
    /^0\.49\./.test(data.version) ? beforeDispatch :
    /^0\.50\./.test(data.version) ? beforeCli :
    /^0\.51\./.test(data.version) ? beforeT3 : files)) {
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
// The rule tells agents to report progress, which only this profile can do.
async function syncAgentRules(release, data) {
  const wanted = Boolean(data?.allSpaces && data.agentRules);
  // A restored release puts its own wording back.
  const from = wanted ? release : import.meta.dirname;
  const { sync } = await import(pathToFileURL(join(from, 'agent-rules.mjs')).href);
  return sync(realpathSync(homedir()), wanted);
}
async function install(args) {
  const agentRules = !args.includes('--no-agent-rules');
  args = args.filter(arg => arg !== '--no-agent-rules');
  const rollback = args.length === 1 && args[0] === '--rollback';
  const planning = args.length === 5 && args[4] === '--planning';
  const canvasControl = args.length === 5 && args[4] === '--canvas-control';
  const allSpaces = args.length === 5 && args[4] === '--all-spaces-planning';
  if (planning || canvasControl || allSpaces) args = args.slice(0, 4);
  if (!rollback && (args.length !== 4 || args[0] !== '--url' || args[2] !== '--space')) {
    throw Error('Usage: node install.mjs --url https://HOST.TAILNET.ts.net:8444 --space ID [--canvas-control | --planning | --all-spaces-planning [--no-agent-rules]] | --rollback');
  }
  const settings = rollback ? null : { ...config(args[1], args[3]), planning, canvasControl, allSpaces, agentRules };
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
        return { active: false, retained: prior, agentRules: await syncAgentRules() };
      }
      const previous = readRelease(old.previous);
      activate(old.previous);
      return { active: true, version: previous.version, release: old.previous,
        agentRules: await syncAgentRules(old.previous, previous) };
    }
    if (old && old.origin === settings.origin && old.space === settings.space && !!old.planning === planning &&
        !!old.canvasControl === canvasControl && !!old.allSpaces === allSpaces && old.agentRules === agentRules &&
        files.every(name => old.hashes[name] === hashes[name])) return {
          version, unchanged: true, release: prior, agentRules: await syncAgentRules(prior, old) };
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
    return { version, ...settings, release: path, agentRules: await syncAgentRules(path, settings) };
  } finally { rmSync(lock, { recursive: true }); }
}
async function main(args) {
  if (dirname(import.meta.dirname) !== root) return install(args);
  const release = readRelease(import.meta.dirname);
  if (release.version !== version || readlinkSync(current) !== import.meta.dirname) throw Error('Inactive or mismatched version');
  checkLinks(true);
  const { origin, hashes, space } = release;
  const profile = release.allSpaces === true ? 'all-spaces-planning' :
    release.planning === true ? 'selected-planning' : release.canvasControl === true ? 'canvas-control' : 'read-only';
  const status = { version, origin, space, hashes, profile, links: links.map(([path]) => path) };
  if (args[0] === 'doctor') {
    const { check } = await import('./agent-rules.mjs');
    status.agentRules = check(realpathSync(homedir()), Boolean(release.allSpaces && release.agentRules));
  }
  if (args.length === 1 && args[0] === 'doctor') return status;
  const { dispatch } = await import('./client.mjs');
  const result = await dispatch(origin, space, args, root, profile);
  return args[0] === 'doctor' ? { ...status, ...result } : result;
}
try {
  if (Number(process.versions.node.split('.')[0]) < 22) throw Error('Node 22 or newer required');
  const result = await main(process.argv.slice(2));
  console.log(typeof result === 'string' ? result : JSON.stringify(result));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
