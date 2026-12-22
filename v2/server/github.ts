import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import type { SpaceView } from '../core/planning.js';
import { visibleTaskIds } from '../core/visibility.js';
import { parseReference } from '../follow/reference.js';
import { prSnapshot, trackable } from '../follow/merge.js';
import { issueEdit, issueLinks } from '../follow/issues.js';
import { lookup } from '../follow/registration.js';
import { applyPrEdit } from '../client/pr-links.js';
import { access } from './pr-inbox.js';
import { acknowledge, catchup } from './catchup.js';
import type { Sources } from './changes.js';

const id = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v);
const invalid = () => Error('Invalid GitHub command');
function secret(file: string) {
  const key = file + '.changes-key';
  try {
    writeFileSync(key, randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
  }
  const value = readFileSync(key, 'utf8');
  if (!/^[a-f0-9]{64}$/.test(value)) throw Error('Invalid cursor key');
  return value;
}
export function addIssueNodes(view: SpaceView, file?: string) {
  const visible = visibleTaskIds(view.entries);
  const nodes = new Map<string, NonNullable<SpaceView['issueNodes']>[number]>();
  let links: ReturnType<typeof issueLinks>;
  try {
    links = access(file, false, (_, db) => issueLinks(db)) ?? [];
  } catch {
    return;
  } // Keep the board available during an observation store outage.
  for (const link of links) {
    if (link.removed || !visible.has(link.taskId)) continue;
    const key = link.repoId + '#' + link.number;
    const node = nodes.get(key) ?? { ...link, taskIds: [] as string[] };
    node.taskIds.push(link.taskId);
    nodes.set(key, node);
  }
  if (nodes.size) view.issueNodes = [...nodes.values()];
}
type Command = {
  action: string;
  operation: string;
  taskId: string;
  revision: number;
  ref: string;
  kind?: string;
  condition?: string;
  base?: string;
  stacked?: boolean;
};
function parse(input: Command) {
  const { action, ref, revision, operation, taskId, kind, base, condition, stacked } = input;
  const issue = ['link-issue', 'unlink-issue', 'refresh-issue'].includes(action);
  if (
    !id(operation) ||
    !id(taskId) ||
    typeof ref !== 'string' ||
    ref.length > 512 ||
    (!issue && action !== 'link-pr' && action !== 'unlink-pr') ||
    !Number.isSafeInteger(revision) ||
    revision < 0 ||
    Object.keys(input).some(
      (k) => !['action', 'operation', 'taskId', 'revision', 'ref', 'kind', 'base', 'condition', 'stacked'].includes(k),
    )
  )
    throw invalid();
  if (action === 'link-pr' && kind !== 'delivery' && kind !== 'tracking') throw invalid();
  if (action !== 'link-pr' && kind !== undefined) throw invalid();
  if (kind !== 'delivery' && (condition !== undefined || base !== undefined)) throw invalid();
  if (condition !== undefined && !['merge', 'review', 'approval', 'checks'].includes(condition)) throw invalid();
  if (base !== undefined && (typeof base !== 'string' || !base || base.length > 1024 || /\s/.test(base)))
    throw invalid();
  if (stacked !== undefined && (stacked !== true || !base || (condition ?? 'merge') !== 'merge')) throw invalid();
  if (issue && ref.startsWith('https://') && !/^https:\/\/github\.com\/[^/]+\/[^/]+\/issues\/[1-9]\d*$/.test(ref))
    throw invalid();
  const { repo, number } = parseReference(issue ? ref.replace(/\/issues\/(?=[1-9]\d*$)/, '/pull/') : ref);
  if (number > 2147483647) throw invalid();
  return { repo, number, issue };
}

// Both routes reauthorise the caller and hold the planning transaction. A
// pending operation resumes only on an authorised retry, never in the observer.
export function github(s: Sources, space: string, actor: string, raw: unknown, dry = false) {
  const { store, inboxFile } = s;
  const scope = store.listSpaces().find((x) => x.id === space);
  if (!scope) throw Error('Unknown space');
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw invalid();
  const input = raw as Command;
  if (!inboxFile) throw Error('GitHub observation store unavailable');
  if (input.action === 'changes' || input.action === 'mark-seen') {
    if (dry) throw invalid();
    const { action, ...args } = raw as { action: string; task: string; through: string };
    return action === 'changes'
      ? catchup(s, space, args, secret(inboxFile))
      : acknowledge(s, space, args, secret(inboxFile));
  }
  const result = access(inboxFile, !dry && input.action !== 'issue-links', (inbox, db) => {
    const exists = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='github_intents'").get();
    let cmd = input;
    const { operation } = input;
    const prior =
      id(operation) && exists
        ? db.prepare('SELECT * FROM github_intents WHERE operation=?').get(operation)
        : undefined;
    if (prior && (prior.actor !== actor || prior.space !== space))
      throw Error('Operation reused with different inputs');
    if (input.action === 'link-status') {
      if (!prior || dry || Object.keys(input).length !== 2) throw Error('Unknown link operation');
      cmd = JSON.parse(String(prior.command));
    }
    const { taskId, action, revision, kind, base, condition, stacked } = cmd;
    if (!id(taskId)) throw invalid();
    const placement = store.getPlacement(space, taskId);
    if (!placement || 'removed' in placement || store.get(taskId)?.kind !== 'task') throw Error('Unknown task');
    if (action === 'issue-links') return { taskId, links: issueLinks(db, taskId) };
    const { repo, number, issue } = parse(cmd);
    if (!action.startsWith('unlink-') && !scope.repositories?.some((r) => r.toLowerCase() === repo))
      throw Error('Register this repository on the space before linking');
    const request = JSON.stringify({
      action,
      taskId,
      operation,
      revision,
      ref: repo + '#' + number,
      kind,
      condition,
      base,
      stacked,
    });
    if (prior && prior.command !== request) {
      const old = JSON.parse(String(prior.command));
      if (!base || old.base || kind !== 'delivery' || JSON.stringify({ ...old, base }) !== request)
        throw Error('Operation reused with different inputs');
    }
    if (!dry) {
      db.exec(
        'CREATE TABLE IF NOT EXISTS github_intents(operation TEXT PRIMARY KEY, actor TEXT, space TEXT, command TEXT) STRICT',
      );
      db.prepare('INSERT OR REPLACE INTO github_intents VALUES(?,?,?,?)').run(operation, actor, space, request);
    }
    if (issue)
      return issueEdit(
        db,
        {
          action: action as 'link-issue' | 'unlink-issue' | 'refresh-issue',
          operation,
          taskId,
          spaceId: space,
          actor,
          repo,
          number,
          revision,
        },
        dry,
      );
    const prev = store
      .readPrRequirements(space, taskId)
      .links.find((l) => l.pr.repo === repo && l.pr.number === number);
    const scopeFields = { action, taskId, operation, revision };
    if (prior && !dry) {
      const receipt = store.prReceipt(operation, space, taskId);
      if (receipt)
        return { status: receipt.removed ? 'removed' : 'linked', operation, revision: receipt.revision };
    }
    if ((prev?.revision ?? 0) !== revision) throw Error('Stale revision');
    if (action === 'unlink-pr') {
      if (!prev || prev.removed) throw Error('Expected an active PR link');
      if (!dry)
        applyPrEdit(store, space, { ...scopeFields, pr: { repoId: prev.pr.repoId, number } }, inboxFile, inbox);
      return { status: dry ? 'preview' : 'removed', operation, revision: revision + 1 };
    }
    const matches = inbox.list().filter((r) => r.repo === repo && r.number === number);
    if (matches.length > 1) throw Error('Ambiguous PR identity');
    let record = matches[0];
    if (
      !(kind === 'tracking' ? trackable(record) : prSnapshot(record).fresh) ||
      (condition === 'checks' && !record.observation?.checksEvidence) ||
      ((condition === 'review' || condition === 'approval') && !record.observation?.reviewEvidence)
    ) {
      const acquired = lookup(db, { repo, number }, condition === 'checks', dry,
        kind === 'tracking' ? { after: record?.gapAt ?? -1 } : undefined);
      if (!acquired) return { status: dry ? 'preview' : 'pending', operation, unresolved: true };
      const { ref, observation } = acquired;
      if (record && record.repoId !== ref.repoId)
        throw Error('PR identity or base differs from the latest observation');
      if (kind === 'delivery' && !base)
        return { status: dry ? 'preview' : 'pending', operation, base: observation.base };
      record = dry
        ? { ...ref, active: true, standalone: false, tasks: [], gapAt: null, observation }
        : inbox.register(ref, observation);
    }
    const target = record.observation!.base;
    if (kind === 'delivery' && !base) return { status: dry ? 'preview' : 'pending', operation, base: target };
    if ((base && !stacked && base !== target) || (prev && prev.pr.repoId !== record.repoId))
      throw Error('PR identity or base differs from the latest observation');
    if (!dry)
      applyPrEdit(
        store,
        space,
        {
          ...scopeFields,
          pr: { repoId: record.repoId, repo, number },
          kind,
          ...(condition && { condition }),
          ...(base && { base }),
          ...(stacked && { stacked }),
        },
        inboxFile,
        inbox,
      );
    return { status: dry ? 'preview' : 'linked', operation, revision: revision + 1, base: target,
      ...(stacked && { stacked, finalBase: base }) };
  });
  if (result === null) throw Error('GitHub observation store unavailable');
  return result;
}
