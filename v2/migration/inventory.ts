// @ref LLP 0009#dependency-identity-across-migration-and-revival
// @ref LLP 0009#build-and-decide-in-stages
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileStoreAt } from '../../tools/ledger/file-store.js';
import { checkedAliases } from '../../tools/ledger/store.js';
import { FLEET_FILE } from '../../tools/ledger/fleet.js';
import type { Dependency } from '../../tools/ledger/format.js';
import { parseArchiveName } from '../../tools/ledger/paths.js';
import { ownNotes, parseRecord, type TaskRecord } from '../../tools/ledger/record.js';

export type ArchivedOutcome = 'completed' | 'abandoned' | 'unknown';
export type DependencyFlag = 'missing' | 'ambiguous' | 'archived-abandoned' | 'archived-unknown';
export type ReplicaFlag = 'unavailable' | 'exclusion-unproven' | 'unpushed-commits' | 'behind-remote' | 'dirty-worktree' | 'merge-conflict' | 'unique-aliases' | 'unique-evidence';
export type Place = 'active' | 'backlog' | 'archive';
export type ReplicaSpec = { id: string; path?: string; aliasesFile?: string; evidenceDir?: string; writerExcluded?: boolean; available?: boolean };
export type InventoryInput = { fixtureRoot: string; storeRoot: string; aliasesFile?: string; evidenceDir?: string; remotePath?: string; frozenRemoteTip?: string; replicas: readonly ReplicaSpec[] };
export type InventoryTask = { id: string; place: Place; repo: string; canonicalRepo: string; name: string; slug: string; mtimeMs: number; status: string; outcome?: ArchivedOutcome; outcomeReason?: string; host?: string; movedFrom?: string; startHost?: string; claimed: boolean; dependencies: Dependency[] };
export type DependencyResolution = { consumerId: string; originalRef: Dependency; targetRepo: string; status: 'resolved' | 'missing' | 'ambiguous'; targetId?: string; targetPlace?: Place; targetOutcome?: ArchivedOutcome; candidateIds?: string[]; satisfied: boolean; blocksAdmission: boolean; flag?: DependencyFlag };
export type ReplicaInventory = { id: string; confirmed: boolean; reasons: ReplicaFlag[]; head?: string; localOnlyCommits: number; dirtyPaths: string[]; uniqueAliases: Record<string, string>; uniqueEvidence: Record<string, string> };
export type MigrationInventory = { tasks: InventoryTask[]; aliases: Record<string, string>; evidenceDigests: Record<string, string>; dependencies: DependencyResolution[]; unresolvedDependencies: DependencyResolution[]; cycles: string[][]; replicas: ReplicaInventory[]; unconfirmedReplicas: ReplicaInventory[]; unreadable: string[]; hiddenMarkdown: string[]; activationBlocked: boolean };

const ABANDON_NOTE = /^\d{4}-\d{2}-\d{2} abandoned: /, PLACES: readonly Place[] = ['active', 'backlog', 'archive'];

function resolveSafe(target: string): string {
  let cur = path.resolve(target);
  const tail: string[] = [];
  while (!existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) return path.resolve(target);
    tail.unshift(path.basename(cur)); cur = parent;
  }
  return path.join(realpathSync(cur), ...tail);
}

export function assertDisposable(fixtureRoot: string, target: string, label: string): string {
  const tmp = realpathSync(tmpdir()), root = resolveSafe(fixtureRoot), resolved = resolveSafe(target);
  if (root === tmp || !root.startsWith(`${tmp}${path.sep}`)) throw new Error(`fixtureRoot must be disposable under ${tmp}`);
  if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) throw new Error(`${label} escapes disposable fixtureRoot`);
  return resolved;
}

export function classifyArchivedOutcome(record: TaskRecord): { outcome: ArchivedOutcome; reason: string } {
  const abandoned = ownNotes(record).some((line) => ABANDON_NOTE.test(line)), done = record.status?.value === 'done' && record.lost === undefined;
  if (abandoned && done) return { outcome: 'unknown', reason: 'conflicting-done-and-abandon' };
  if (abandoned) return { outcome: 'abandoned', reason: 'abandon-note' };
  return done ? { outcome: 'completed', reason: 'status-done' } : { outcome: 'unknown', reason: record.lost ? 'lost-task' : 'unproven-legacy-archive' };
}

function strictAliases(file: string, required: boolean) {
  if (!required && !existsSync(file)) return new Map<string, string>();
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('Invalid alias file');
  const { aliases, problem } = checkedAliases(Object.entries(raw));
  if (problem) throw Error(problem);
  return aliases;
}

function walkDigests(root: string): Record<string, string> {
  if (!existsSync(root) || !lstatSync(root).isDirectory()) return {};
  const out: Record<string, string> = Object.create(null);
  const visit = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) visit(full);
      else if (e.isFile()) out[path.relative(root, full).split(path.sep).join('/')] = createHash('sha256').update(readFileSync(full)).digest('hex');
      else throw Error('Unsupported evidence entry');
    }
  };
  visit(root); return out;
}

// Only ordinary, trusted fixture repositories are supported. Avoid discovery
// of a parent checkout or a linked worktree outside the fixture.
function gitRead(cwd: string, args: readonly string[]): { ok: boolean; stdout: string } {
  const gitDir = path.join(cwd, '.git');
  const metadata = existsSync(gitDir) ? gitDir : cwd;
  if (!existsSync(metadata) || !lstatSync(metadata).isDirectory() ||
      !existsSync(path.join(metadata, 'HEAD')) || !existsSync(path.join(metadata, 'objects'))) {
    return { ok: false, stdout: '' };
  }
  const ran = spawnSync('git', ['-C', cwd, '-c', 'core.fsmonitor=false', ...args], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '/usr/bin:/bin', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', LC_ALL: 'C' } });
  return { ok: ran.status === 0, stdout: (ran.stdout ?? '').replace(/\r?\n$/, '') };
}

function rankOf(t: InventoryTask): [string, number, number] {
  if (t.place !== 'archive') return ['', 0, t.mtimeMs];
  const p = parseArchiveName(t.name), s = p?.slug.startsWith(`${t.slug}-`) ? p.slug.slice(t.slug.length + 1) : '';
  return [p?.date ?? '', /^\d+$/.test(s) ? Number(s) : 1, t.mtimeMs];
}
const cmpRank = (a: [string, number, number], b: [string, number, number]): number => (b[0] < a[0] ? -1 : b[0] > a[0] ? 1 : 0) || b[1] - a[1] || b[2] - a[2];

function findCycles(edges: readonly DependencyResolution[]): string[][] {
  const adj = new Map<string, string[]>(), state = new Map<string, 1 | 2>(), stack: string[] = [], cycles: string[][] = [];
  for (const e of edges) if (e.status === 'resolved' && e.targetId) adj.set(e.consumerId, [...(adj.get(e.consumerId) ?? []), e.targetId]);
  const dfs = (n: string): void => {
    state.set(n, 1); stack.push(n);
    for (const next of adj.get(n) ?? []) state.get(next) === 1 ? cycles.push([...stack.slice(stack.indexOf(next)), next]) : state.get(next) === undefined && dfs(next);
    stack.pop(); state.set(n, 2);
  };
  for (const n of adj.keys()) if (state.get(n) === undefined) dfs(n);
  return cycles;
}

export function inventoryV1Fixture(input: InventoryInput): MigrationInventory {
  const root = input.fixtureRoot, storeRoot = assertDisposable(root, input.storeRoot, 'storeRoot');
  if (!existsSync(storeRoot) || !lstatSync(storeRoot).isDirectory()) throw Error('Missing fixture store');
  // v1 readers follow individual record paths, so checking the root alone is insufficient.
  for (const entry of readdirSync(storeRoot, { recursive: true, withFileTypes: true })) {
    if (entry.isSymbolicLink()) throw Error('Symlink in fixture store');
  }
  const aliasesFile = assertDisposable(root, input.aliasesFile ?? path.join(storeRoot, 'aliases.json'), 'aliasesFile');
  const evidenceDir = assertDisposable(root, input.evidenceDir ?? path.join(storeRoot, 'evidence'), 'evidenceDir');
  const remotePath = input.remotePath === undefined ? undefined : assertDisposable(root, input.remotePath, 'remotePath');
  const store = fileStoreAt({ backlog: path.join(storeRoot, 'backlog'), active: path.join(storeRoot, 'active'), archive: path.join(storeRoot, 'archive'), evidence: evidenceDir, registry: path.join(storeRoot, 'registry.json'), aliases: aliasesFile, labels: path.join(storeRoot, 'labels'), hosts: path.join(storeRoot, 'hosts'), fleet: path.join(storeRoot, FLEET_FILE), meter: path.join(storeRoot, 'meter') });
  const aliasMap = strictAliases(aliasesFile, input.aliasesFile !== undefined);
  const canonical = (repo: string): string => { let cur = repo; for (const seen = new Set<string>(); aliasMap.has(cur) && !seen.has(cur); cur = aliasMap.get(cur)!) seen.add(cur); return cur; };
  const tasks: InventoryTask[] = [], unreadable: string[] = [], hiddenMarkdown: string[] = [];
  for (const place of PLACES) for (const repo of store[place].repos()) {
    for (const bad of store[place].unreadable(repo)) unreadable.push(`${place}:${repo}:${bad}`);
    for (const hidden of store[place].hiddenMarkdown?.(repo) ?? []) hiddenMarkdown.push(`${place}:${repo}:${hidden}`);
    for (const entry of store[place].list(repo)) {
      const rec = entry.record ?? parseRecord(entry.text), slug = rec.slug || (place === 'archive' ? parseArchiveName(entry.name)?.slug : undefined) || entry.name;
      const archived = place === 'archive' ? classifyArchivedOutcome(rec) : undefined;
      tasks.push({ id: `${place}:${repo}:${entry.name}`, place, repo, canonicalRepo: canonical(repo), name: entry.name, slug, mtimeMs: entry.mtimeMs, status: rec.lost ? 'lost' : (rec.status?.value ?? (place === 'archive' ? 'retired' : place)), ...(archived ? { outcome: archived.outcome, outcomeReason: archived.reason } : {}), ...(rec.host ? { host: rec.host } : {}), ...(rec.moved ? { movedFrom: rec.moved.from } : {}), ...(rec.start ? { startHost: rec.start.host } : {}), claimed: rec.claim !== undefined, dependencies: rec.dependencies ?? [] });
    }
  }
  const dependencies: DependencyResolution[] = tasks.flatMap((c) => c.dependencies.map((ref): DependencyResolution => {
    const targetRepo = canonical(ref.repo ?? c.canonicalRepo), matching = tasks.filter((t) => t.slug === ref.slug && t.canonicalRepo === targetRepo);
    const tier = PLACES.map((p) => matching.filter((t) => t.place === p)).find((list) => list.length > 0);
    if (!tier) return { consumerId: c.id, originalRef: ref, targetRepo, status: 'missing', satisfied: false, blocksAdmission: true, flag: 'missing' };
    const ranked = [...tier].sort((a, b) => cmpRank(rankOf(a), rankOf(b)));
    if (ranked.length > 1 && cmpRank(rankOf(ranked[0]), rankOf(ranked[1])) === 0) return { consumerId: c.id, originalRef: ref, targetRepo, status: 'ambiguous', candidateIds: ranked.filter((t) => cmpRank(rankOf(ranked[0]), rankOf(t)) === 0).map((t) => t.id), satisfied: false, blocksAdmission: true, flag: 'ambiguous' };
    const w = ranked[0], satisfied = w.place === 'archive' && w.outcome === 'completed';
    const flag: DependencyFlag | undefined = w.place === 'archive' && !satisfied ? (w.outcome === 'abandoned' ? 'archived-abandoned' : 'archived-unknown') : undefined;
    return { consumerId: c.id, originalRef: ref, targetRepo, status: 'resolved', targetId: w.id, targetPlace: w.place, ...(w.outcome ? { targetOutcome: w.outcome } : {}), satisfied, blocksAdmission: flag !== undefined, ...(flag ? { flag } : {}) };
  }));
  if (input.evidenceDir && !lstatSync(evidenceDir).isDirectory()) throw Error('Invalid evidence directory');
  const evidenceDigests = walkDigests(evidenceDir);
  const remote = remotePath ? gitRead(remotePath, ['rev-parse', '--verify', 'HEAD']) : undefined;
  const frozenTip = input.frozenRemoteTip ?? remote?.stdout;
  if (remote && (!remote.ok || remote.stdout !== frozenTip)) throw Error('Cannot verify frozen remote tip');
  if (frozenTip !== undefined && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(frozenTip)) throw Error('Invalid frozen remote tip');
  const knownIds = new Set<string>([...input.replicas.map((r) => r.id), ...store.hosts.list().map((h) => h.host), ...Object.keys((store.fleet.read()?.dispatch.hosts as Record<string, unknown> | undefined) ?? {}), ...tasks.flatMap((t) => [t.host, t.movedFrom, t.startHost].filter((h): h is string => Boolean(h && h !== 'unknown host')))]);
  const specById = new Map(input.replicas.map((r) => [r.id, r]));
  if (specById.size !== input.replicas.length) throw Error('Duplicate replica identity');
  const replicas: ReplicaInventory[] = [...knownIds].sort().map((id) => {
    const spec = specById.get(id), reasons = new Set<ReplicaFlag>(), uniqueAliases: Record<string, string> = {}, uniqueEvidence: Record<string, string> = Object.create(null);
    let head: string | undefined, localOnlyCommits = 0, dirtyPaths: string[] = [];
    if (!frozenTip) reasons.add('unavailable');
    if (!spec || spec.writerExcluded !== true) reasons.add('exclusion-unproven');
    if (!spec || spec.available === false || !spec.path) reasons.add('unavailable');
    else {
      const clone = assertDisposable(root, spec.path, `replica:${id}`), tip = existsSync(clone) ? gitRead(clone, ['rev-parse', 'HEAD']) : { ok: false, stdout: '' };
      if (!tip.ok || !tip.stdout) reasons.add('unavailable');
      else {
        head = tip.stdout;
        const st = gitRead(clone, ['status', '--porcelain']);
        if (!st.ok) reasons.add('unavailable');
        dirtyPaths = st.ok && st.stdout ? st.stdout.split('\n') : [];
        if (dirtyPaths.length > 0) reasons.add('dirty-worktree');
        if (dirtyPaths.some((l) => /^(U.|.U|AA|DD)/.test(l))) reasons.add('merge-conflict');
        const ahead = gitRead(clone, frozenTip ? ['rev-list', '--count', `${frozenTip}..HEAD`] : ['rev-list', '--count', 'HEAD', '--not', '--remotes=origin']);
        localOnlyCommits = ahead.ok ? Number(ahead.stdout) : 1;
        if (!ahead.ok || localOnlyCommits > 0) reasons.add('unpushed-commits');
        else if (frozenTip && head !== frozenTip) reasons.add('behind-remote');
      }
      if (spec.aliasesFile) {
        for (const [k, v] of strictAliases(assertDisposable(root, spec.aliasesFile, `replica-aliases:${id}`), true)) if (aliasMap.get(k) !== v) uniqueAliases[k] = v;
        if (Object.keys(uniqueAliases).length > 0) reasons.add('unique-aliases');
      }
      if (spec.evidenceDir) {
        const dir = assertDisposable(root, spec.evidenceDir, `replica-evidence:${id}`);
        if (!lstatSync(dir).isDirectory()) throw Error('Invalid replica evidence directory');
        for (const [f, d] of Object.entries(walkDigests(dir))) if (evidenceDigests[f] !== d) uniqueEvidence[f] = d;
        if (Object.keys(uniqueEvidence).length > 0) reasons.add('unique-evidence');
      }
    }
    return { id, confirmed: reasons.size === 0, reasons: [...reasons], ...(head ? { head } : {}), localOnlyCommits, dirtyPaths, uniqueAliases, uniqueEvidence };
  });
  const unresolvedDependencies = dependencies.filter((d) => d.blocksAdmission), unconfirmedReplicas = replicas.filter((r) => !r.confirmed), cycles = findCycles(dependencies);
  return { tasks, aliases: Object.fromEntries(aliasMap), evidenceDigests, dependencies, unresolvedDependencies, cycles, replicas, unconfirmedReplicas, unreadable, hiddenMarkdown, activationBlocked: unconfirmedReplicas.length > 0 || unresolvedDependencies.length > 0 || cycles.length > 0 || unreadable.length > 0 || hiddenMarkdown.length > 0 };
}
