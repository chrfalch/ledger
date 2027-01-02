import type { DatabaseSync } from 'node:sqlite';
import { events, type Agreed } from './draft.js';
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
/** `allowed` is false for a part that still needs its own yes. `started` means that an agent began it, so it may have happened. `text` is what a post or a close publishes. */
export type Part = { part: PartName; allowed: boolean; state: PartState; at: number; note?: string; text?: Agreed };
export type SetUp = { space: string; repoId: string; repo: string; number: number; head: string; agreedAt: number; roundId: string; taskId?: string; parts: Part[] };

export class SetUps {
  constructor(private db: DatabaseSync) {}
  provision() {
    this.db.exec(`CREATE TABLE IF NOT EXISTS round_setups (
 space TEXT NOT NULL, repoId TEXT NOT NULL, number INTEGER NOT NULL, head TEXT NOT NULL, part TEXT NOT NULL,
 repo TEXT NOT NULL, roundId TEXT NOT NULL, taskId TEXT, agreedAt INTEGER NOT NULL,
 allowed INTEGER NOT NULL, state TEXT NOT NULL, at INTEGER NOT NULL, note TEXT,
 PRIMARY KEY (space, repoId, number, head, part)) STRICT`);
    const columns = this.db.prepare("SELECT name FROM pragma_table_info('round_setups')").all().map(c => c.name);
    for (const name of ['textId', 'textAs']) if (!columns.includes(name)) this.db.exec(`ALTER TABLE round_setups ADD COLUMN ${name} TEXT`);
  }
  /** Replaces what was agreed before for this commit. */
  save({ space, repoId, repo, number, head, agreedAt, roundId, taskId, parts }: SetUp) {
    this.provision();
    this.db.prepare('DELETE FROM round_setups WHERE space=? AND repoId=? AND number=? AND head=?').run(space, repoId, number, head);
    const insert = this.db.prepare('INSERT INTO round_setups VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
    for (const p of parts) insert.run(space, repoId, number, head, p.part, repo, roundId, taskId ?? null, agreedAt, Number(p.allowed), p.state, p.at, p.note ?? null, p.text?.id ?? null, p.text?.as ?? null);
  }
  /** What was agreed last for each pull request, or for one. */
  latest(space: string, repoId: string, number?: number): Map<number, SetUp> {
    const found = new Map<number, SetUp>();
    if (!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='round_setups'").get()) return found;
    const rows = this.db.prepare(`SELECT * FROM round_setups WHERE space=? AND repoId=? ${number === undefined ? '' : 'AND number=?'} ORDER BY rowid`).all(...[space, repoId, ...(number === undefined ? [] : [number])]) as any[];
    for (const { part, allowed, state, at, note, taskId, textId, textAs, ...row } of rows) {
      let setUp = found.get(row.number);
      if (!setUp || setUp.head !== row.head) found.set(row.number, setUp = { ...row, ...(taskId && { taskId }), parts: [] } as SetUp);
      setUp.parts.push({ part, allowed: !!allowed, state, at, ...(note && { note }), ...(textId && { text: { id: textId, as: textAs } }) });
    }
    return found;
  }
}

type Logins = SpaceLogins | undefined;
export const botOf = (logins: Logins) => logins?.reviewBots?.[0];
const colleague = (logins: Logins, login: string) => [...logins?.own ?? [], ...logins?.internal ?? []].includes(login.toLowerCase());
const plural = (n: number, one: string, many: string) => n + ' ' + (n === 1 ? one : many);

// How long a part that an agent began counts as running. Sending takes seconds.
export const runsFor = 5 * 60_000;
export const running = (p: Part, now: number) => p.state === 'started' && now - p.at < runsFor;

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
    // GitHub shows that it happened. The bot can be asked by anyone, but a review
    // counts only when it is ours. A colleague's says nothing about our text.
    const t = o?.triage, asked = t?.asked?.[0]?.at ?? 0;
    if (p.part === 'bot' && o && (coverage(o) === 'current' || asked >= setUp.agreedAt || (t?.pending && asked >= setUp.agreedAt - reviewPatience))) return false;
    if (p.part === 'ci' && o && o.at > setUp.agreedAt && o.awaiting === 0 && !['unknown', 'EXPECTED', 'ACTION_REQUIRED'].includes(o.checks)) return false;
    return !(p.part === 'post' && t?.teamReview?.own && t.teamReview.head === setUp.head && t.teamReview.at > setUp.agreedAt);
  });
}

const said: Record<PartName, string> = { post: 'posting our review', close: 'closing it', bot: 'asking the review bot', ci: 'approving CI', draft: 'our draft' };
export function describeUnfinished(parts: Part[]) {
  const agreed = parts.filter(p => p.allowed);
  if (!agreed.length) return 'CI has not run. Starting it needs your own yes, because of the files it changes';
  const by = (...states: PartState[]) => agreed.filter(p => states.includes(p.state));
  const failed = by('failed'), rest = by('not started'), unknown = by('started');
  const names = (list: Part[]) => list.map(p => said[p.part]).join(' and ');
  return 'You agreed, but ' + [
    failed.length && names(failed) + ' failed' + (failed[0].note ? ` (${failed[0].note})` : ''),
    rest.length && names(rest) + ' did not happen',
    unknown.length && `it is not known if ${names(unknown)} happened`,
  ].filter(Boolean).join(', and ');
}

// The exact commands for the parts that are left. Ledger never writes to GitHub.
// The agent does, as an account that the space lists, for this commit only.
// Each part is one chain. It claims the part, so that of two agents one goes on,
// and looks for the text on GitHub, because a lost reply looks like a failure. Any
// failing link stops it, so nothing is recorded as done that was not.
export function steps(setUp: SetUp, logins: Logins, ledger: { record: (part: string, result: string) => string; left: string }, now: number, only?: PartName[]) {
  const { repo, number, head, taskId, space } = setUp;
  const url = `https://github.com/${repo}/pull/${number}`, pull = `repos/${repo}/pulls/${number}`, bot = botOf(logins), own = logins?.own ?? [];
  const open = setUp.parts.filter(p => (!only || only.includes(p.part)) && p.state !== 'done' && p.state !== 'not needed' && p.part !== 'draft');
  const allowed = open.filter(p => p.allowed), ready = allowed.filter(p => !running(p, now));
  const out: string[] = [];
  // A post or a close names its text, so that the command of a replaced answer is refused before it sends.
  const begin = (part: PartName, text?: Agreed) => ledger.record(part, 'started' + (text ? ' ' + text.id : '')) + ' && ';
  const done = (part: PartName, text?: Agreed) => ' && ' + ledger.record(part, 'done' + (text ? ' ' + text.id : ''));
  const byUs = (login: string) => `(${login} // "" | ascii_downcase | IN(${own.map(name => `"${name}"`).join(',')}))`;
  const same = (value: string) => `(${value} | gsub("[[:space:]]+"; " "))`;
  // Publishes the agreed text once. It comes from the card by its ID and is never copied by hand.
  const publish = (text: Agreed, part: PartName, list: string, matches: string, send: string) =>
    `text=$(ledger-v2 --space ${space} read-saved ${taskId} --history 100 | jq -j '.history[] | select(.operation=="${text.id}").text | split("\\n\\n")[1:] | join("\\n\\n")') && [ -n "$text" ] && export text && ${begin(part, text)}` +
    `found=$(gh api --paginate "${list}" --jq '.[] | select(${matches}${byUs('.user.login')} and ${same('.body // ""')} == ${same('env.text')}) | .html_url') && ` +
    `{ [ -n "$found" ] || ${send}; }`;
  if (ready.length && !own.length) {
    out.push('Do not write to GitHub. This space lists no account of the operator (`logins.own`), so nothing says which account may act. Tell the operator.');
  } else if (ready.length) {
    out.push(`Before each GitHub command: \`gh api user --jq .login\` must print ${own.join(' or ')}, and \`gh pr view ${url} --json headRefOid,state --jq '.state+" "+.headRefOid'\` must print OPEN ${head}. ` +
      'If the account is wrong, record the part as failed and tell the operator. If the rest differs, the yes is gone: do nothing.');
    for (const { part, text } of ready) {
      if (part === 'post' || part === 'close') {
        const event = part === 'post' && text && text.as !== 'closing comment' ? events[text.as] : undefined;
        if (!text || (part === 'post' && !event)) out.push('The text that was agreed is not known. Do not write another one. Record the part as failed.');
        else if (event) out.push('Post the review. It first looks whether it is already there: `' +
          publish(text, part, pull + '/reviews', `.commit_id=="${head}" and .state=="${reviewed[event]}" and `, `gh api -X POST ${pull}/reviews -f commit_id=${head} -f event=${event} -f body="$text" --jq .html_url`) + done(part, text) + '`');
        else out.push('Close it with the comment. It first looks whether that is already there: `' +
          publish(text, part, `repos/${repo}/issues/${number}/comments`, '', `gh api -X POST repos/${repo}/issues/${number}/comments -f body="$text" --jq .html_url`) + ` && gh pr close ${url}` + done(part, text) + '`');
      }
      if (part === 'bot') {
        const path = pull + '/requested_reviewers', ask = `-f 'reviewers[]=${bot}'`;
        // The clocks of GitHub and the host differ a little. The bot is not offered while a request of ours is younger than 2 hours.
        const since = new Date(setUp.agreedAt - 60_000).toISOString().slice(0, 19) + 'Z';
        // An old request can be ignored, so it is replaced, unless this yes already made one.
        out.push(`Ask the review bot. It first looks whether this yes already did: \`${begin(part)}found=$(gh api --paginate "repos/${repo}/issues/${number}/events?per_page=100" --jq '.[] | select(.event=="review_requested" and .created_at >= "${since}" and (.requested_reviewer.login // "" | ascii_downcase)=="${bot}" and ${byUs('.review_requester.login')}) | .created_at') && ` +
          `{ [ -n "$found" ] || { asked=$(gh api ${path} --jq '.users[].login | select(ascii_downcase=="${bot}")') && { [ -z "$asked" ] || gh api -X DELETE ${path} ${ask}; } && gh api -X POST ${path} ${ask}; }; }` + done(part) + '`');
      }
      if (part === 'ci') out.push(`Approve the waiting CI runs of this commit: \`${begin(part)}ids=$(gh api --paginate "repos/${repo}/actions/runs?head_sha=${head}&status=action_required&per_page=100" --jq '.workflow_runs[].id') && ` +
        `(for id in $(printf '%s' "$ids"); do gh api -X POST "repos/${repo}/actions/runs/$id/approve" || exit 1; done)${done(part)}\``);
    }
  }
  const busy = allowed.filter(p => running(p, now));
  if (busy.length) out.push(`Another agent began ${busy.map(p => said[p.part]).join(' and ')} less than 5 minutes ago. Do not repeat it. See later what became of it: \`${ledger.left}\``);
  if (open.some(p => p.part === 'ci' && !p.allowed))
    out.push(`Ask one more question: may the waiting CI runs of this commit start? Give the reason and the file names from \`ciFiles\`. Yes: \`${ledger.record('ci', 'yes')}\`. No: \`${ledger.record('ci', 'no')}\``);
  if (ready.length) out.push(`If one fails: \`${ledger.record('PART', 'failed "REASON"')}\`. If one was cut off, it may have happened: run \`${ledger.left}\`, which checks first.`);
  return out;
}
const reviewed = { COMMENT: 'COMMENTED', REQUEST_CHANGES: 'CHANGES_REQUESTED', APPROVE: 'APPROVED' } as const;
