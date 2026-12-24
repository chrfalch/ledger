import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { newest, type Home, type Span, type TaskEvent } from '../core/activity-feed.js';
import type { PrLink } from '../core/pr-requirements.js';
import { pullDetail, type Detail } from '../follow/detail.js';
import type { Feedback } from '../follow/evidence.js';
import { pullFor } from '../follow/reference.js';
import type { Followed } from '../follow/store.js';
import { access, noticeColumns } from '../follow/work.js';
import { githubRows, pulls, routeChanges, type Sources } from './changes.js';

export type FeedEvent = {
  key: string; at: number; space: string; task: string; title: string;
  /** Who did it, before the text. */
  by?: string;
  text: string; detail?: string;
  mark: 'needs' | 'bad' | 'good' | 'waiting' | 'plain';
  /** What the entry is about. Without it, the task itself. */
  pull?: Pick<Detail, 'state' | 'draft' | 'issue'>;
  /** Addresses of the #numbers in the text and the detail. */
  links?: Record<string, string>;
  /** Entries of one task and day with the same key are shown as one. */
  fold?: string;
};
export type FeedPage = { events: FeedEvent[]; nextBefore?: number; unavailable: string[] };
type Said = Pick<FeedEvent, 'by' | 'text' | 'detail' | 'mark' | 'fold'>;

const pageSize = 50;
const failing = (checks?: string) => checks === 'FAILURE' || checks === 'ERROR';
const running = (checks?: string) => checks === 'PENDING' || checks === 'EXPECTED';
const list = (names: string[], more = 0) => {
  const all = more > 0 ? [...names, more + ' more'] : names;
  return all.length < 2 ? all.join('') : all.slice(0, -1).join(', ') + ' and ' + all.at(-1);
};

/** An agent's own report. An older one never reads as the state now. */
export function reportSaid({ report, current, automatic, imported }: Extract<TaskEvent, { type: 'report' }>): Said {
  const { agent, stage, note, needs, review, operatorDone } = report;
  if (imported) return { text: 'Imported from Ledger v1', detail: note, mark: 'plain' };
  // Ledger settles a task from recorded evidence. No agent said this.
  if (automatic) return stage === 'Verified' ? { text: 'Finished', detail: note, mark: 'good' } :
    { text: stage === 'Blocked' ? 'Blocked' : 'Open again', detail: note, mark: stage === 'Blocked' ? 'bad' : 'plain' };
  const say = (text: string, mark: Said['mark'], fold?: string): Said => ({ by: agent, text, detail: note, mark, ...(fold && { fold: agent + ' ' + fold }) });
  const open = current && !operatorDone;
  const answered = operatorDone ? 'You marked this as done. ' : '';
  if (needs !== undefined) return { ...say((open ? 'needs you: ' : 'asked you: ') + needs, open ? 'needs' : 'plain'), detail: answered + note };
  switch (stage) {
    case 'Review':
      if (!review) return say('handed it over for review', 'waiting');
      if (review.reviewer !== 'operator') return say('asked ' + (review.reviewer === 'orchestrator' ? 'the orchestrator' : 'another agent') + ' to review it', 'waiting');
      return { ...say((open ? 'asks you to review: ' : 'asked you to review: ') + review.check, open ? 'needs' : 'plain'), detail: answered + note };
    case 'Working': return say('worked on it', 'plain', 'worked');
    case 'Waiting': return say(current ? 'is waiting' : 'was waiting', 'waiting', 'waited');
    case 'Blocked': return say(current ? 'is blocked' : 'was blocked', 'bad');
    case 'Deferred': return say('put it off for now', 'plain');
    case 'Verified': return say('finished it', 'good');
    case 'Abandoned': return say('stopped it', 'plain');
    default: return say('archived it', 'plain');
  }
}

function taskSaid(event: TaskEvent): Said {
  if (event.type === 'report') return reportSaid(event);
  if (event.type === 'checked') return { text: 'Subtask checked off', detail: event.text, mark: 'good', fold: 'checked' };
  if (event.type === 'step') {
    const { decision, actor, text: detail, current } = event;
    if (decision === 'request') return { text: 'Your approval was asked for', detail, mark: current ? 'needs' : 'plain' };
    const by = actor === 'operator' ? 'You' : actor === 'agent' ? 'An agent' : 'Ledger';
    return { by, detail, mark: decision === 'approve' ? 'good' : 'plain', text: ({ approve: 'approved this step', decline: 'declined this step',
      apply: 'decided that this step is needed', skip: 'skipped this step' } as Record<string, string>)[decision] ?? 'answered: ' + decision };
  }
  const { kind, text, source } = event;
  if (source) return { text: kind === 'ready' ? 'The next step is ready' : 'Something it needs has changed', detail: text, mark: kind === 'ready' ? 'plain' : 'bad' };
  if (kind === 'ready') return { text: 'Became ready to start', detail: text.endsWith('skipped') ? 'Everything before it is done or skipped' : 'Everything before it is done', mark: 'plain' };
  return { text: 'Held up by a task before it', detail: 'That task is blocked or no longer done', mark: 'bad' };
}

/** What the stored events before this one prove about its check result. */
export type CheckPast = { again?: true; same?: true };

export function checkPasts(db: DatabaseSync): Map<number, CheckPast> {
  const found = new Map<number, CheckPast>();
  type Last = { head: string; checks: string; jobs?: string; failed: boolean; since: boolean };
  const last = new Map<string, Last>();
  for (const { cursor, body } of db.prepare("SELECT cursor, body FROM github_changes WHERE kind IN ('observe','reconnect') ORDER BY cursor").iterate()) {
    const { repoId, number, observation: o } = JSON.parse(String(body)) as Followed;
    if (!o) continue;
    const id = repoId + '#' + number;
    const before = last.get(id);
    const jobs = JSON.stringify(o.failed?.jobs.map(job => job.name).sort());
    const moved = before?.head !== o.head;
    const fails = failing(o.checks);
    found.set(Number(cursor), {
      // A new run, on the same commit or another one, and no pass in between.
      ...(fails && before?.failed && (moved || before.since) && { again: true }),
      ...(before && !moved && before.checks === o.checks && before.jobs === jobs && { same: true }),
    });
    const failed = fails || (o.checks !== 'SUCCESS' && !!before?.failed);
    last.set(id, { head: o.head, checks: o.checks, jobs, failed, since: failed && !fails });
  }
  return found;
}

const who = (feedback: Feedback[] = []) => {
  const names = [...new Set(feedback.map(f => f.own ? 'you' : (f.author ?? 'an unknown account') + (f.bot ? ' (bot)' : '')))];
  return names.length ? 'From ' + list(names) : undefined;
};

/** One observation can hold several changes. Each gets a sentence of its own. */
export function pullSaid(d: Detail, past: CheckPast = {}): Said[] {
  const name = '#' + d.label.split('#')[1];
  const said: Said[] = [];
  const say = (text: string, mark: Said['mark'] = 'plain', detail?: string, fold?: string) =>
    said.push({ text, mark, ...(detail && { detail }), ...(fold && { fold: d.label + ' ' + fold }) });
  const changes = d.changes ?? [];
  const has = (change: string) => changes.includes(change);
  if (d.issue) {
    const issue = 'Issue ' + name;
    if (d.kind === 'gap') say(issue + ' could not be checked', 'plain', undefined, 'gap');
    else if (has('closed')) say(issue + ' was closed');
    else if (has('reopened')) say(issue + ' was reopened');
    else if (has('comments')) say('Comments changed on issue ' + name, 'plain', undefined, 'comments');
    else say(has('reconnect') ? issue + ' could be checked again' : issue + ' was updated', 'plain', undefined, 'updated');
    return said;
  }
  if (d.kind === 'gap') {
    say(name + ' could not be checked', 'plain', undefined, 'gap');
    return said;
  }
  const result = d.checks === 'SUCCESS' ? 'Checks passed' : failing(d.checks) ? 'Checks failed' : d.checks === 'CANCELLED' ? 'Checks were cancelled' :
    d.checks === 'ACTION_REQUIRED' ? 'Checks wait for approval' :
    running(d.checks) ? 'Checks started' : undefined;
  const jobs = d.failed && list(d.failed.jobs.map(job => job.name), d.failed.count - d.failed.jobs.length);
  if (!d.changes) {
    const state = d.state === 'open' ? d.draft ? 'Draft' : 'Open' : d.state === 'merged' ? 'Merged' : d.state === 'closed' ? 'Closed' : undefined;
    say('Now following ' + name, failing(d.checks) ? 'bad' : 'plain', [state, running(d.checks) ? 'Checks running' : result].filter(Boolean).join(' · '));
    return said;
  }
  if (has('state')) {
    if (d.state === 'merged') say(name + ' was merged', 'good');
    else if (d.state === 'closed') say(name + ' was closed without a merge', 'bad');
    else say(name + (/\bReopened\b/.test(d.text) ? ' was reopened' : d.draft ? ' went back to draft' : ' was marked ready for review'));
  }
  const states = d.reviewStates ?? [];
  const from = who(d.feedback);
  if (states.includes('CHANGES_REQUESTED')) say('Changes requested on ' + name, 'bad', from);
  if (states.includes('APPROVED')) say(name + ' was approved', 'good', from);
  // A review in words only. Its comments arrive as a second change.
  const reviewed = states.includes('COMMENTED') || d.feedback?.some(f => f.kind === 'review' && f.state === 'COMMENTED');
  if (reviewed) say((has('comments') ? 'New review and comments on ' : 'New review on ') + name, 'plain', from, 'comments');
  else if (has('comments')) say((d.feedback?.some(f => f.kind !== 'review') ? 'New comments on ' : 'Comments changed on ') + name, 'plain', from, 'comments');
  if (states.includes('DISMISSED')) say('A review was dismissed on ' + name);
  // A new commit that fails like the one before has the same result, but it is news.
  if (result && !running(d.checks) && !past.same && (has('checks') || has('head')))
    say(result + (past.again ? ' again on ' : ' on ') + name, failing(d.checks) ? 'bad' : d.checks === 'SUCCESS' ? 'good' : 'plain', jobs,
      d.checks === 'SUCCESS' ? 'passed' : undefined);
  if (has('head')) say('New commits on ' + name, 'plain', running(d.checks) ? result : undefined, 'commits');
  else if (has('checks') && running(d.checks) && !past.same) say('Checks started on ' + name, 'plain', undefined, 'started');
  if (has('base')) say(name + ' has a new base branch');
  if (!said.length) say(d.kind === 'reconnect' ? name + ' could be checked again' : has('checks') ? 'Check details changed on ' + name :
    has('reviews') ? 'Review details changed on ' + name : name + ' was updated', 'plain', undefined, 'updated');
  return said;
}

function pullEvents(db: DatabaseSync, links: PrLink[], tasks: ReadonlyMap<string, Home>, span: Span): FeedEvent[] {
  routeChanges(db, links);
  const at = "COALESCE(json_extract(body,'$.gapAt'), json_extract(body,'$.observation.at'), json_extract(body,'$.at'))";
  const rows = newest(db, `SELECT DISTINCT cursor, kind, body, task, ${at} AS at FROM (${githubRows})`, JSON.stringify([...tasks.keys()]), span);
  if (!rows.length) return [];
  const pasts = checkPasts(db);
  return rows.flatMap(row => {
    const { detail } = pullDetail(row as Record<string, SQLOutputValue>);
    const task = String(row.task);
    return pullSaid(detail, pasts.get(Number(row.cursor))).map((said, i): FeedEvent => ({
      key: 'pr-' + row.cursor + '-' + task + '-' + i, at: Number(row.at), task, ...tasks.get(task)!, ...said,
      pull: { state: detail.state, draft: detail.draft, issue: detail.issue }, links: { ['#' + detail.label.split('#')[1]]: detail.url! },
    }));
  });
}

function noticeEvents(file: string, spaces: string[], tasks: ReadonlyMap<string, Home>, span: Span): FeedEvent[] {
  return access(file, 'read', db => !noticeColumns(db).has('sentAt') ? [] : newest(db, `SELECT cursor, space, task, kind, message, sentAt AS at,
      answer IS NOT NULL AS answered FROM notices WHERE sentAt IS NOT NULL AND space IN (SELECT value FROM json_each($spaces))`,
    JSON.stringify([...tasks.keys()]), span, { $spaces: JSON.stringify(spaces) }).map((row): FeedEvent => {
    const task = String(row.task), asks = row.kind === 'question';
    return { key: 'notice-' + row.cursor, at: Number(row.at), task, title: tasks.get(task)!.title, space: String(row.space),
      text: row.kind === 'ready' ? String(row.message) : (asks ? 'Question: ' : 'Instruction: ') + row.message,
      ...(asks && { detail: row.answered ? 'Answered' : 'Not answered yet' }), mark: asks && !row.answered ? 'needs' : 'plain' };
  })) ?? [];
}

const numbers = /(?<![\w/])#\d+\b/g;

/**
 * One page of what happened, in one space or in all of them. It only reads, so
 * nothing is marked as seen, and it never contacts GitHub.
 */
export function activityFeed({ store, inboxFile, workFile }: Sources, space?: string, before?: number, limit = pageSize): FeedPage | undefined {
  const span = { before, limit };
  const feed = store.activityFeed(space, span);
  if (!feed) return;
  const { spaces, tasks } = feed;
  const byTask = new Map<string, PrLink[]>();
  const links = spaces.flatMap(id => store.readPrRequirements(id).links);
  for (const link of links) byTask.set(link.taskId, [...byTask.get(link.taskId) ?? [], link]);
  const events = feed.events.map((event): FeedEvent => {
    const said = taskSaid(event);
    // A number links only when it can mean one pull request of this task.
    const named = Object.fromEntries((said.text + ' ' + (said.detail ?? '')).match(numbers)?.flatMap(name => {
      const pull = pullFor(name, byTask.get(event.task) ?? []);
      return pull ? [[name, pull.url]] : [];
    }) ?? []);
    const id = event.type === 'report' ? event.space + '-' + event.report.revision : event.type === 'checked' ? event.sequence :
      event.type === 'step' ? event.revision : event.id;
    return { key: event.type + '-' + event.task + '-' + id, at: event.at, space: event.space, task: event.task, title: tasks.get(event.task)!.title,
      ...said, ...(Object.keys(named).length && { links: named }) };
  });
  const unavailable: string[] = [];
  try { if (workFile) events.push(...noticeEvents(workFile, spaces, tasks, span)); } catch { unavailable.push('Notices'); }
  try { pulls(inboxFile, false, db => { events.push(...pullEvents(db, links, tasks, span)); }); } catch { unavailable.push('Pull requests'); }
  events.sort((a, b) => b.at - a.at);
  if (events.length <= limit) return { events, unavailable };
  const nextBefore = events[limit - 1].at;
  return { events: events.filter(event => event.at >= nextBefore), nextBefore, unavailable };
}
