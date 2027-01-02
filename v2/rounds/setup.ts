import type { DatabaseSync } from 'node:sqlite';
import { events, type PostAs } from './draft.js';
import type { PullFacts } from './pulls.js';
import type { Observation } from '../follow/store.js';
import { coverage, reviewPatience } from '../follow/triage.js';
import type { SpaceLogins } from '../core/planning.js';

// What one answer allows, and what became of it. Plain facts, so that something
// else can read later which part is still missing. `draft` is only in a yes from
// before the draft came first.
// @ref LLP 0021#what-one-yes-allows
export const partNames = ['post', 'close', 'bot', 'ci', 'draft'] as const;
export type PartName = typeof partNames[number];
export type PartState = 'not started' | 'started' | 'done' | 'failed' | 'not needed';
/** `allowed` is false for a part that still needs its own yes. */
export type Part = { part: PartName; allowed: boolean; state: PartState; at: number; note?: string };
export type SetUp = { space: string; repoId: string; repo: string; number: number; head: string; agreedAt: number; roundId: string; taskId?: string; parts: Part[] };

export class SetUps {
  constructor(private db: DatabaseSync) {}
  provision() {
    this.db.exec(`CREATE TABLE IF NOT EXISTS round_setups (
 space TEXT NOT NULL, repoId TEXT NOT NULL, number INTEGER NOT NULL, head TEXT NOT NULL, part TEXT NOT NULL,
 repo TEXT NOT NULL, roundId TEXT NOT NULL, taskId TEXT, agreedAt INTEGER NOT NULL,
 allowed INTEGER NOT NULL, state TEXT NOT NULL, at INTEGER NOT NULL, note TEXT,
 PRIMARY KEY (space, repoId, number, head, part)) STRICT`);
  }
  /** Replaces what was agreed before for this commit. */
  save({ space, repoId, repo, number, head, agreedAt, roundId, taskId, parts }: SetUp) {
    this.db.prepare('DELETE FROM round_setups WHERE space=? AND repoId=? AND number=? AND head=?').run(space, repoId, number, head);
    const insert = this.db.prepare('INSERT INTO round_setups VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)');
    for (const p of parts) insert.run(space, repoId, number, head, p.part, repo, roundId, taskId ?? null, agreedAt, Number(p.allowed), p.state, p.at, p.note ?? null);
  }
  /** What was agreed last for each pull request, or for one. */
  latest(space: string, repoId: string, number?: number): Map<number, SetUp> {
    const found = new Map<number, SetUp>();
    if (!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='round_setups'").get()) return found;
    const rows = this.db.prepare(`SELECT * FROM round_setups WHERE space=? AND repoId=? ${number === undefined ? '' : 'AND number=?'}`).all(...[space, repoId, ...(number === undefined ? [] : [number])]) as any[];
    rows.sort((a, b) => a.agreedAt - b.agreedAt || partNames.indexOf(a.part) - partNames.indexOf(b.part));
    for (const { part, allowed, state, at, note, taskId, ...row } of rows) {
      let setUp = found.get(row.number);
      if (!setUp || setUp.head !== row.head) found.set(row.number, setUp = { ...row, ...(taskId && { taskId }), parts: [] } as SetUp);
      setUp.parts.push({ part, allowed: !!allowed, state, at, ...(note && { note }) });
    }
    return found;
  }
}

type Logins = SpaceLogins | undefined;
export const botOf = (logins: Logins) => logins?.reviewBots?.[0];
const colleague = (logins: Logins, login: string) => [...logins?.own ?? [], ...logins?.internal ?? []].includes(login.toLowerCase());
const plural = (n: number, one: string, many: string) => n + ' ' + (n === 1 ? one : many);

/** What can be agreed to now: whether the bot can still be asked, what it said, and how CI can start. */
export function offers(facts: PullFacts, o: Observation | undefined, logins: Logins, now: number): { bot: boolean; botSaid?: string; ci: Part; runs: string } {
  const bot = botOf(logins), on = o?.head === facts.head ? o : undefined, decision = on?.triage?.decision;
  const request = facts.asked.find(r => r.who.toLowerCase() === bot);
  const waiting = !!request && colleague(logins, request.by) && now - request.at < reviewPatience;
  const decided = decision?.head === facts.head;
  const covered = facts.reviewed.some(login => login.toLowerCase() === bot) || !!on && coverage(on) === 'current' && !on.triage?.unread;
  const said = decided ? { ready: 'Ready for human review', comments: 'Ready for human review, with comments', changes: 'Asked for changes' }[decision.value]
    : covered ? 'Reviewed this commit' : waiting ? 'Was asked less than 2 hours ago'
    : on && coverage(on) === 'unknown' ? 'Decided, but not provably on this commit' : 'Has not reviewed this commit';
  const safety = facts.ciSafety, idle = facts.checks === 'unknown' || facts.checks === 'EXPECTED';
  const part = (state: PartState, allowed: boolean, note?: string): Part => ({ part: 'ci', allowed, state, at: now, ...(note && { note }) });
  const ci = facts.awaiting === 0 && (!idle || !safety.safe) ? part('not needed', true)
    : safety.safe ? part('not started', true)
    : part('not started', false, [safety.why, [...safety.files, ...(safety.more ? [`and ${safety.more} more`] : [])].join(', ')].filter(Boolean).join(': '));
  return { bot: !!bot && !covered && !waiting, ...(bot && { botSaid: said }), ci,
    runs: facts.awaiting ? plural(facts.awaiting, 'waiting CI run', 'waiting CI runs') : 'CI runs, if any wait' };
}

/** Parts that the operator agreed to and that did not happen, and a CI question without an answer. */
export function unfinished(setUp: SetUp, o: Observation | undefined): Part[] {
  return setUp.parts.filter(p => {
    if (p.state === 'done' || p.state === 'not needed' || p.part === 'draft') return false;
    if (!p.allowed) return !!o?.awaiting;
    // GitHub shows that it happened, whoever did it.
    const t = o?.triage;
    if (p.part === 'bot' && o && (coverage(o) === 'current' || (t?.pending && (t.asked?.[0]?.at ?? 0) >= setUp.agreedAt - reviewPatience))) return false;
    if (p.part === 'ci' && o && o.at > setUp.agreedAt && o.awaiting === 0 && !['unknown', 'EXPECTED', 'ACTION_REQUIRED'].includes(o.checks)) return false;
    return p.part !== 'post' || t?.teamReview?.head !== setUp.head;
  });
}

const said: Record<PartName, string> = { post: 'posting our review', close: 'closing it', bot: 'asking the review bot', ci: 'approving CI', draft: 'our draft' };
export function describeUnfinished(parts: Part[]) {
  const agreed = parts.filter(p => p.allowed);
  if (!agreed.length) return 'CI has not run. Starting it needs your own yes, because of the files it changes';
  const failed = agreed.filter(p => p.state === 'failed'), rest = agreed.filter(p => p.state !== 'failed');
  const names = (list: Part[]) => list.map(p => said[p.part]).join(' and ');
  return 'You agreed, but ' + [
    failed.length && names(failed) + ' failed' + (failed[0].note ? ` (${failed[0].note})` : ''),
    rest.length && names(rest) + ' did not happen',
  ].filter(Boolean).join(', and ');
}

// The exact commands for the parts that are left. Ledger never writes to GitHub.
// The agent does, as an account that the space lists, for this commit only.
// `agreed` is the saved text that the operator said yes to.
export function steps(setUp: SetUp, logins: Logins, agreed: { id: string; postAs?: PostAs } | undefined, record: (part: PartName, result: string) => string, only?: PartName[]) {
  const { repo, number, head, taskId, space } = setUp;
  const url = `https://github.com/${repo}/pull/${number}`, bot = botOf(logins), own = logins?.own ?? [];
  const open = setUp.parts.filter(p => (!only || only.includes(p.part)) && p.state !== 'done' && p.state !== 'not needed');
  const has = (part: PartName) => open.some(p => p.part === part && p.allowed);
  const github = open.some(p => p.allowed && p.part !== 'draft');
  const out: string[] = [];
  if (github && !own.length) {
    out.push('Do not write to GitHub. This space lists no account of the operator (`logins.own`), so nothing says which account may act. Tell the operator.');
  } else if (github) {
    out.push(`Before each GitHub command: \`gh api user --jq .login\` must print ${own.join(' or ')}, and \`gh pr view ${url} --json headRefOid,state --jq '.state+" "+.headRefOid'\` must print OPEN ${head}. ` +
      'If the account is wrong, stop, record the part as failed and tell the operator. If the commit is another one, the yes is gone: do nothing, the pull request is asked about again.');
    // The text comes from the card and is never copied by hand. The ID names the exact version.
    const send = (command: string) => agreed && `\`text=$(ledger-v2 --space ${space} read-saved ${taskId} --history 100 | ` +
      `jq -j '.history[] | select(.operation=="${agreed.id}").text | split("\\n\\n")[1:] | join("\\n\\n")') && [ -n "$text" ] && ${command}\``;
    const gone = 'The text that was agreed is no longer on the card. Do not write another one. Record the part as failed.';
    if (has('post')) out.push(!agreed?.postAs ? gone :
      `Post the review: ${send(`gh api -X POST repos/${repo}/pulls/${number}/reviews -f commit_id=${head} -f event=${events[agreed.postAs]} -f body="$text" --jq .html_url`)}. Then: ${record('post', 'done')}`);
    if (has('close')) out.push(!agreed ? gone : `Close it with the comment: ${send(`gh pr close ${url} --comment "$text"`)}. Then: ${record('close', 'done')}`);
    if (has('bot')) {
      const path = `repos/${repo}/pulls/${number}/requested_reviewers -f 'reviewers[]=${bot}'`;
      out.push(`Ask the review bot. If \`gh pr view ${url} --json reviewRequests\` already lists it, first remove the old request: \`gh api -X DELETE ${path}\`. Then: \`gh api -X POST ${path}\`. Then: ${record('bot', 'done')}`);
    }
    if (has('ci')) out.push(`Approve the waiting CI runs of this commit: \`for id in $(gh api --paginate "repos/${repo}/actions/runs?head_sha=${head}&status=action_required&per_page=100" --jq '.workflow_runs[].id'); do gh api -X POST "repos/${repo}/actions/runs/$id/approve" || { echo "failed $id"; break; }; done\`. No output means that none wait. When all worked: ${record('ci', 'done')}`);
  }
  const ci = open.find(p => p.part === 'ci' && !p.allowed);
  if (ci) out.push(`Ask one more question: may the waiting CI runs of this commit start? Give this reason and name the files: ${ci.note}. Yes: ${record('ci', 'yes')}. No: ${record('ci', 'no')}`);
  if (github) out.push(`If a part fails: ${record('PART' as PartName, 'failed "REASON"')}. Do not work around it. It comes back in Needs you.`);
  return out;
}
