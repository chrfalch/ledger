import { ago } from '../core/evidence-age.js';
import type { Target } from '../core/delivery-order.js';
import { asks, operatorDelivery } from '../core/asks.js';
import { inFinishedRun } from '../core/completion.js';
import { asksOperator, displayStage, usesChildProgress } from '../core/parent-progress.js';
import type { SpaceView } from '../core/planning.js';
import { visibleTaskIds } from '../core/visibility.js';
import { parseReference, pullFor } from '../follow/reference.js';
import { stateLabel } from './delivery.js';
import { before, deliveryText, ended, quoted, stepOf } from './ruleText.js';
import { buttons, flagRow, stateRow, type AttemptNeeds, type Row } from '../core/dispatch-text.js';

type Entry = SpaceView['entries'][number];
type Delivery = NonNullable<Entry['delivery']>['requirements'][number];
type Release = NonNullable<Entry['npmLinks']>[number];

/** Opens something. It never approves, merges, publishes or dispatches by itself. */
export type LeadAction = { label: string } & ({ url: string } | { task: string } | { section: 'task-step' | 'task-pulls' } |
  /** The Start sheet. */ { start: true } | /** The attempt in Run & details. */ { attempt: { action: string; number: number } });
export type Lead = {
  /** The case it is about, for tests and counts. */
  state: string;
  tone: 'needs' | 'blocked' | 'waiting' | 'working' | 'plain' | 'done' | 'unknown';
  title: string; text: string; action?: LeadAction;
  /** Already says what the latest report says. */
  told?: true;
};

const day = 24 * 60 * 60_000;
const nothing = 'Nothing for you to do.';
const sentence = (text: string) => /[.!?…:]$/.test(text.trim()) ? text.trim() : text.trim() + '.';
const count = (n: number, one: string) => n === 1 ? '1 ' + one : n + ' ' + one + 's';
const reviewers = { orchestrator: 'Waiting for the orchestrator to review it', independent: 'Waiting for another agent to review it', operator: 'Waiting for your review' };
const folded: Record<string, [Lead['tone'], string]> = {
  Planned: ['plain', 'Not started'], Working: ['working', 'Being worked on'], Review: ['waiting', 'In review'], Waiting: ['waiting', 'Waiting'],
  Blocked: ['blocked', 'Blocked'], Deferred: ['plain', 'Put off for now'], Verified: ['done', 'Done'], Skipped: ['done', 'Skipped'],
  Abandoned: ['done', 'Stopped'], Archived: ['done', 'Archived'],
};
const states: Record<string, string> = { Working: 'is being worked on', Review: 'is in review', Waiting: 'is waiting too', Blocked: 'is blocked',
  Deferred: 'is put off for now', Abandoned: 'was stopped', Archived: 'was archived', Planned: 'has not started' };
const finishing = { merge: 'Merging', approval: 'An approval of', review: 'A new review of', checks: 'Passing the required checks of' };
const met = { merge: 'is merged', approval: 'is approved', review: 'is reviewed', checks: 'passes its checks' };

/**
 * What a task waits for and who acts next. Only the operator's own part comes
 * first, then what blocks it, then what it waits for. Shares its words with the
 * rules page, so the two cannot disagree.
 */
export function lead(view: SpaceView, entry: Entry, now = Date.now()): Lead {
  const tasks = new Map(view.entries.map(other => [other.item.id, other]));
  const visible = visibleTaskIds(view.entries);
  const known = new Map<string, Lead | undefined>();
  const bases = new Map<string, Lead | undefined>();
  return read(entry)!;

  /** Undefined only in a loop of parents and subtasks, which cannot be drawn but must not hang the page. */
  function read(entry: Entry): Lead | undefined {
    const { id } = entry.item;
    if (!known.has(id)) {
      known.set(id, undefined);
      const lead = describe(entry);
      bases.set(id, lead);
      known.set(id, attempts(entry, lead));
    }
    return known.get(id);
  }

  /** The lead without any attempt. "Can start now" reads this. @ref LLP 0026#the-base-lead */
  function base(entry: Entry) {
    read(entry);
    return bases.get(entry.item.id);
  }

  /** The attempt rows laid over the base lead, in the order of LLP 0026. */
  function attempts(entry: Entry, lead: Lead): Lead {
    if (entry.item.kind !== 'task' || entry.template) return lead;
    const { needs = [], attempt } = entry.start ?? {};
    const startable = lead.state === 'ready' || lead.state === 'new' || lead.state === 'unreported';
    const { observed: fact } = entry;
    const observed: Lead | undefined = fact && (lead.tone !== 'needs' || lead.state === 'subtask-needs') ? { state: 'observed', tone: 'needs', title: 'Needs you',
      text: `${sentence(fact.why)} Ledger saw it ${ago(fact.at, now)}.`, ...(fact.url && { action: { label: 'Open PR', url: fact.url } }) } : undefined;
    if (!visible.has(entry.item.id)) return needs.length && lead.state !== 'approval' ? needing(needs) : observed ?? lead;
    if (needs.length && lead.state !== 'needs' && lead.state !== 'review-you') return needing(needs);
    if (observed) return observed;
    const row = attempt && startable ? stateRow(attempt, now) : undefined;
    if (row && attempt) return shown(row, { action: attempt.action, number: attempt.number, link: attempt.link });
    if (entry.getsStart && (lead.state === 'ready' || lead.state === 'new')) return { ...lead, action: { label: buttons.start, start: true } };
    return lead;

    function needing([first, ...rest]: AttemptNeeds[]): Lead {
      const lead = shown(flagRow(first), first);
      const also = rest.map(other => sentence(flagRow(other).title));
      return also.length ? { ...lead, text: `${lead.text} Also: ${also.join(' ')}` } : lead;
    }
    function shown(row: Row, about: { action: string; number: number; link?: string }): Lead {
      const target = { action: about.action, number: about.number };
      const action: LeadAction | undefined = row.button === 'start' ? entry.getsStart ? { label: buttons.start, start: true } : undefined
        : row.button === 'thread' ? about.link ? { label: buttons.thread, url: about.link } : undefined
        : row.button === 'attempt' ? { label: buttons.attempt, attempt: target }
        : row.button === 'answer' ? { label: buttons.answer, attempt: target } : undefined;
      return { state: row.state, tone: row.tone, title: row.title, text: row.text, ...(action && { action }) };
    }
  }

  function describe(entry: Entry): Lead {
    const { item, completion, stepState: gate, delivery } = entry;
    const context = { view, entry, state: stateLabel };
    const report = entry.updates?.[0];
    const stage = displayStage(entry);
    const say = (state: string, tone: Lead['tone'], title: string, text: string, action?: LeadAction): Lead => ({ state, tone, title, text, ...(action && { action }) });
    const told = (lead: Lead): Lead => ({ ...lead, told: true });
    if (item.kind === 'idea') return say('idea', 'plain', 'An idea', 'Nothing here waits to be done. Promote it to a task when you want it done.');
    if (entry.template) return say('template', 'plain', entry.template === 'root' ? 'A saved workflow' : 'A step of a saved workflow', ended(entry)!);
    if (!visible.has(item.id)) return hidden();
    if (!completion) return say('unknown', 'unknown', 'State not known', 'Ledger has no current state for this task.');

    const children = (entry.rows ?? []).flatMap(row => row.childId && tasks.get(row.childId) || []);
    const first = before(context);
    const over = ended(entry);
    const said = report && `${sentence(report.note)} ${report.agent} reported it ${ago(report.at, now)}.`;
    const alone = completion.reasons.length === 1;

    if (over) return finished(over);
    if (inFinishedRun(entry, tasks)) return say('run-over', 'plain', 'Nothing left to do here', 'The workflow run that this step belongs to is over.');
    const [own] = asks(entry, tasks);
    if (own === 'Report') return requested(report!);
    if (own === 'Decision' || own === 'Approval') return decide(own);
    if (own) {
      const turn = operatorDelivery(entry)!;
      return 'pr' in turn ? pull(turn.pr!) : npm(turn.release!);
    }
    for (const other of children) {
      const inner = visible.has(other.item.id) ? read(other) : undefined;
      if (inner?.tone !== 'needs') continue;
      const part = entry.run ? 'step' : 'subtask';
      return say('subtask-needs', 'needs', `A ${part} needs you`, inner.state === 'subtask-needs' ? inner.text :
        `${quoted(other.item.title)}: ${inner.state === 'needs' ? inner.text : sentence(inner.title)}`,
        { label: 'Open ' + part, task: inner.state === 'subtask-needs' && inner.action && 'task' in inner.action ? inner.action.task : other.item.id });
    }
    if (report?.operatorDone && asksOperator(report) && stage === report.stage) return told(say('answered', 'waiting', 'You did your part',
      `You marked it as done ${ago(report.operatorDone, now)}. ${report.agent} has not reported since then.`));
    if (stage === 'Blocked') return blocked();
    if (stage === 'Deferred') return usesChildProgress(entry) ? say('deferred', 'plain', 'Put off for now', 'Every subtask that is still open is put off.')
      : told(say('deferred', 'plain', 'Put off for now', said ?? 'No reason is recorded.'));
    if (stage === 'Working' || stage === 'Review') return usesChildProgress(entry) ? through(stage)! : stage === 'Working' ? working() : review();
    if (stage === 'Waiting') return waiting();
    return planned();

    function hidden(): Lead {
      let parent = item.parentId ? tasks.get(item.parentId) : undefined;
      for (let i = 0; parent && !visible.has(parent.item.id) && i < tasks.size; i++) parent = tasks.get(parent.item.parentId ?? '');
      const where = parent ? `inside ${quoted(parent.item.title)}, which is folded` : 'inside a folded task';
      const needs = asks(entry, tasks);
      if (gate && needs.includes('Approval')) return say('approval', 'needs', 'Waiting for your approval',
        `This task is ${where}. Unfold that one to see what else this task waits for.`, { label: 'Approve or decline', section: 'task-step' });
      if (needs.length) return say('folded-needs', 'needs', 'Needs you', `This task is ${where}. Unfold that one to see what it asks.`);
      if (entry.ready) return say('ready', 'plain', 'Ready to start', `This task is ${where}.`);
      const known = folded[entry.foldedState?.stage ?? (entry.foldedState ? 'Planned' : '')];
      if (!known) return say('folded-unknown', 'unknown', 'State not known', `This task is ${where}. Unfold that one to see its state.`);
      return say('folded', known[0], known[1], `This task is ${where}. Unfold that one to see ${known[0] === 'done' ? 'the details' : 'what is next here'}.`);
    }

    function requested({ needs, needsSince, review, agent, at }: NonNullable<typeof report>): Lead {
      const since = ago(needsSince ?? review?.since ?? at, now);
      const pull = pullFor(needs ?? review!.check, (view.prNodes ?? []).filter(node => node.links.some(link => link.taskId === item.id)).map(pr => ({ pr })));
      const action = pull && { label: 'Open PR', url: pull.url };
      if (needs === undefined) return told(say('review-you', 'needs', reviewers.operator, `${agent} asked ${since}. What to check is below.`, action));
      return say('needs', 'needs', 'Needs you', `${sentence(needs)} ${agent} asked ${since}.`, action);
    }

    function decide(what: 'Approval' | 'Decision'): Lead {
      if (what === 'Decision') return say('decision', 'needs', 'Waiting for your decision', 'Decide if this step is needed.', { label: 'Decide', section: 'task-step' });
      return say('approval', 'needs', 'Waiting for your approval', gate!.request ? 'Read what it covers below. The work waits until you answer.' : 'The work starts only after you approve it.',
        { label: 'Approve or decline', section: 'task-step' });
    }

    function finished(text: string): Lead {
      switch (completion!.stage) {
        case 'Verified': return say('done', 'done', 'Done', report?.stage === 'Verified' && !completion!.automatic
          ? `${text} ${report.agent} reported it ${ago(report.at, now)}.` : text + ' Ledger saw that everything it needed is there.');
        case 'Skipped': return say('skipped', 'done', 'Skipped', gate ? `${text} ${sentence(gate.reason)}` : text);
        case 'Abandoned': return told(say('stopped', 'done', 'Stopped', said ?? text));
        default: return told(say('archived', 'done', 'Archived', said ?? text));
      }
    }

    function blocked(): Lead {
      if (report?.stage === 'Blocked' && !completion!.automatic) return told(say('blocked', 'blocked', 'Blocked', said!));
      const pr = delivery?.requirements.find(other => other.outcome === 'blocked');
      if (pr) {
        const name = '#' + pr.number;
        return say('blocked-pr', 'blocked', 'Blocked by ' + name, pr.reason === 'PR closed without merging' ? `${name} was closed without being merged.` :
          pr.reason === 'Required check failed or was cancelled' ? `A required check of ${name} failed or was cancelled.` : sentence(pr.reason), openPull(pr));
      }
      const release = releases().find(({ status }) => status === 'withdrawn' || status === 'changed');
      if (release) return say('blocked-npm', 'blocked', 'Blocked by ' + nameOf(release), release.status === 'withdrawn' ? 'This version was taken off npm.' :
        'The package on npm is not the one that Ledger saw first.', openRelease(release));
      const step = entry.deliverySteps?.find(other => other.state === 'blocked');
      if (step) return say('blocked-order', 'blocked', 'Blocked', deliveryText(context, step) ?? sentence(step.nextAction));
      return through('Blocked') ?? say('blocked', 'blocked', 'Blocked', completion!.reasons[0] ? sentence(completion!.reasons[0]) : 'Ledger does not know why.');
    }

    function working(): Lead {
      if (now - report!.at > day) return say('quiet', 'unknown', 'No news for a while',
        `${report!.agent} reported work ${ago(report!.at, now)}. Ledger does not know if it still goes on.${first.until ? ` The rules say to wait until ${first.until}.` : ''}`);
      const updates = entry.updates!;
      const run = updates.findIndex(update => update.stage !== 'Working' || update.agent !== report!.agent);
      // Only the latest five reports are here, so an older start may be missing.
      const start = run > 0 ? updates[run - 1].at : updates.length < 5 ? updates.at(-1)!.at : undefined;
      const times = start === report!.at ? `Started ${ago(start, now)}.` : `${start ? `Started ${ago(start, now)}, last` : 'Last'} report ${ago(report!.at, now)}.`;
      return say('working', 'working', report!.agent + ' is working on it', first.until ? `The rules say to wait until ${first.until}. ${times}` :
        everything(entry) ? `${nothing} ${times}` : times);
    }

    function review(): Lead {
      if (!report?.review) return say('review', 'waiting', 'In review', 'Who reviews it is not recorded.');
      return say('review-agent', 'waiting', reviewers[report.review.reviewer], `${everything(entry) ? nothing + ' ' : ''}${report.agent} asked for it ${ago(report.review.since, now)}.`);
    }

    /** A parent that only shows the state of its subtasks. */
    function through(stage: 'Working' | 'Review' | 'Waiting' | 'Blocked'): Lead | undefined {
      const same = children.filter(other => displayStage(other) === stage);
      if (!same.length) return;
      const [title, tone] = ({ Working: ['being worked on', 'working'], Review: ['in review', 'waiting'], Waiting: ['', 'waiting'], Blocked: ['blocked', 'blocked'] } as const)[stage];
      const next = same[0];
      const inner = read(next);
      return say('subtask-' + stage.toLowerCase(), tone, stage === 'Waiting' ? `Waiting for ${count(same.length, 'subtask')}` : `${count(same.length, 'subtask')} ${same.length === 1 ? 'is' : 'are'} ${title}`,
        inner && visible.has(next.item.id) ? `${quoted(next.item.title)}: ${inner.told || inner.state === 'needs' ? inner.text : sentence(inner.title)}` : 'Unfold this task to see more.',
        visible.has(next.item.id) ? { label: 'Open subtask', task: next.item.id } : undefined);
    }

    function waiting(): Lead {
      if (first.until) return tasksFirst();
      if (gate?.status === 'pending') return item.step?.decider === 'agent' ? say('agent-decides', 'waiting', 'Waiting for an agent to decide', 'It decides if this step is needed.')
        : say('ledger-decides', 'waiting', 'Waiting for what decides this step', sentence(gate.reason));
      if (gate?.approval === 'declined') return say('declined', 'waiting', 'You declined the approval', 'The step waits until you approve or skip it.', { label: 'See the decision', section: 'task-step' });
      if (gate?.status === 'waiting') return say('gate', 'waiting', 'Waiting for an approval', sentence(gate.reason));
      return (usesChildProgress(entry) ? through('Waiting') : undefined) ?? outside() ?? rest();
    }

    function tasksFirst(): Lead {
      const [only] = first.open;
      const total = first.open.length + first.hidden;
      const text = stage === 'Waiting' ? `This task waits until ${first.until}.` : `This task can start when ${first.until}.`;
      const other = total === 1 && only ? read(only) : undefined;
      return say('task', 'waiting', total === 1 ? 'Waiting for another task' : `Waiting for ${total} other tasks`,
        other ? `${text} That task ${other.tone === 'needs' ? 'needs you' : states[displayStage(only) ?? 'Planned']}.` : text,
        total === 1 && only ? { label: 'Open task', task: only.item.id } : undefined);
    }

    /** PRs and releases. One that is known goes before one that is not. */
    function outside(): Lead | undefined {
      const prs = delivery?.requirements.filter(({ outcome }) => outcome === 'waiting' || outcome === 'unknown') ?? [];
      const open = releases().filter(({ status }) => status !== 'published');
      const pr = prs.find(({ outcome }) => outcome === 'waiting');
      const release = open.find(({ status }) => status === 'missing');
      const found = pr ? pull(pr) : release ? npm(release) : prs[0] ? pull(prs[0]) : open[0] && npm(open[0]);
      const more = prs.length + open.length - 1;
      return found && (more > 0 ? { ...found, text: `${found.text} ${more} more ${more === 1 ? 'PR or release is' : 'PRs or releases are'} open too.` } : found);
    }

    function pull(pr: Delivery): Lead {
      const node = view.prNodes?.find(other => other.repoId === pr.repoId && other.number === pr.number);
      const name = '#' + pr.number;
      const open = openPull(pr);
      const step = stepOf(entry, { type: 'pr', taskId: item.id, repoId: pr.repoId, number: pr.number });
      const order = step && step.reasons.length ? step.state === 'waiting' ? deliveryText(context, step) :
        step.state === 'unknown' && node?.fresh ? `Ledger does not know if what comes before ${name} is done.` : undefined : undefined;
      const checks = ['FAILURE', 'ERROR'].includes(node?.checks ?? '') ? 'A check failed. ' : ['PENDING', 'EXPECTED'].includes(node?.checks ?? '') ? 'Its checks are still running. ' : '';
      const end = order ?? (alone ? `${finishing[pr.condition]} ${name} finishes this task.` :
        completion!.needsLocalWork ? 'The local work is not marked complete yet.' : `This task needs more than ${name}.`);
      const reason = pr.reason;
      if (pr.outcome === 'unknown') {
        const past = node?.lastKnown?.state;
        const wait = `This task waits until it ${met[pr.condition]}.`;
        return say('pr-unknown', 'unknown', `Not known how ${name} stands now`, node?.fresh ? `${sentence(reason)} ${order ?? wait}` :
          (node?.observedAt !== undefined ? `Ledger last checked it ${ago(node.observedAt, now)}${past && past !== 'unknown' ? `, when it was ${past === 'draft' ? 'a draft' : past}` : ''}.` :
            'Ledger has not read it yet.') + ' ' + (order ?? wait), open);
      }
      if (reason === 'Waiting to be marked ready for review') return say('pr-draft', 'waiting', name + ' is still a draft', 'It has to be marked ready for review first. ' + end, open);
      if (reason === 'Changes requested by a reviewer') {
        const names = node?.changesRequested?.map(login => '@' + login).join(', ');
        return say('pr-changes', 'waiting', 'Changes are requested on ' + name, `${names || 'A reviewer'} asked for changes. ${end}`, open);
      }
      if (reason === 'Waiting for review' || reason.startsWith('Waiting for a submitted review')) return say('pr-review', 'waiting', 'Waiting for a review on GitHub', checks + end, open);
      if (reason.startsWith('Waiting for approval')) return say('pr-approval', 'waiting', 'Waiting for an approval on GitHub', checks + end, open);
      if (reason === 'Required checks pending') return say('pr-checks', 'waiting', 'Waiting for checks on GitHub', `${alone && everything(entry) ? nothing + ' ' : ''}${end}`, open);
      if (reason === 'Required check has not reported') return say('pr-checks', 'waiting', 'Waiting for checks on GitHub', `A required check has not started on ${name}. ${end}`, open);
      if (reason.startsWith('Waiting for merge into ')) {
        if (order) return say('order', step!.state === 'unknown' ? 'unknown' : 'waiting', 'Not yet time to merge ' + name, order, open);
        if (step?.fulfilment === 'operator') return say('merge-you', 'needs', `Waiting for you to merge ${name}`, (checks + 'The rules of this task say that you do it.'), open);
        const who = step?.fulfilment === 'agent' ? 'An agent does it, if it has permission.' : step?.fulfilment === 'agent-with-approval' ? 'An agent asks you first.' :
          step?.fulfilment === 'automatic' ? 'It should happen by itself.' : 'Who does it is not decided.';
        return say('pr-merge', 'waiting', `Waiting for ${name} to be merged`, `${checks}${who} ${end}`, open);
      }
      const [, from, to] = /^Targets (.+), must reach (.+)$/.exec(reason) ?? [];
      return say('pr-other', 'waiting', 'Waiting for ' + name, `${to ? `It goes to ${from} now and has to reach ${to}.` : sentence(reason)} ${end}`, open);
    }

    function npm(release: Release): Lead {
      const name = nameOf(release);
      const checked = release.checkedAt ? `Ledger last checked it ${ago(release.checkedAt, now)}.` : 'Ledger has not checked it yet.';
      if (release.status !== 'missing') return say('npm-unknown', 'unknown', `Not known if ${name} is on npm`, `${checked} This task waits until it is.`, openRelease(release));
      const target: Target = { type: 'npm', taskId: item.id, name: release.name, version: release.version };
      const step = stepOf(entry, target);
      if (step?.reasons.length && (step.state === 'waiting' || step.state === 'unknown')) return say('order', step.state, 'Not yet time to publish ' + name,
        step.state === 'waiting' && deliveryText(context, step) || `Ledger does not know if what comes before ${name} is done.`);
      if (step?.fulfilment === 'operator') return say('publish-you', 'needs', `Waiting for you to publish ${name}`, `The rules of this task say that you do it. ${checked}`);
      return say('npm', 'waiting', `Waiting for ${name} on npm`, `It is not published yet. ${checked}`);
    }

    function rest(): Lead {
      if (report?.stage === 'Waiting' && !completion!.automatic) return told(say('waiting', 'waiting', 'Waiting', said!));
      const unchecked = entry.rows?.filter(row => !row.promoted && !row.completed).length ?? 0;
      if (unchecked) return say('checklist', 'waiting', `${count(unchecked, 'item')} not checked off`, 'Check off what is done in the list of subtasks.');
      if (completion!.reasons.some(reason => /^\d+ unfinished subtask/.test(reason))) return through('Waiting') ?? progress();
      if (completion!.needsLocalWork) return say('local-work', 'waiting', 'Local work is not marked complete', alone ? 'Everything else this task needed is done.' : 'Something else is still open too.',
        { label: 'Go to it', section: 'task-pulls' });
      if (completion!.reasons.includes('Coordinator verification required')) return say('coordinator', 'waiting', 'Waiting for the coordinator', 'It has to verify the work before this task is done.');
      return say('waiting', 'unknown', 'Waiting', completion!.reasons[0] ? sentence(completion!.reasons[0]) : 'Ledger does not know what it waits for.');
    }

    function planned(): Lead {
      if (first.until) return tasksFirst();
      // A task with subtasks says where to start.
      if (entry.ready && children.length) return { ...progress(), state: 'ready', title: 'Ready to start' };
      if (entry.ready) return say('ready', 'plain', 'Ready to start', gate?.approval === 'approved' ? 'You approved it. No work is reported yet.' :
        'Every task that comes first is done. No work is reported yet.');
      if (children.length) return progress();
      if (item.completed) return say('checked', 'plain', 'Checked off', 'It was checked off as a subtask. No work is reported here.');
      const prs = delivery?.requirements.filter(({ outcome }) => outcome !== 'satisfied') ?? [];
      const targets = [...prs.map(pr => `#${pr.number} ${met[pr.condition]}`), ...releases().filter(({ status }) => status !== 'published').map(release => nameOf(release) + ' is on npm')];
      if (delivery && !delivery.localWorkComplete && (delivery.requirements.length || releases().length)) return say('unreported', 'plain', 'No work is reported yet',
        targets.length ? `This task is done when its local work is complete and ${targets.length < 3 ? targets.join(' and ') : targets.length + ' PRs and releases are ready'}.` :
          'This task is done when its local work is marked complete.', prs.length === 1 ? openPull(prs[0]) : undefined);
      return say('new', 'plain', 'Not started', 'No other task has to come first. No work is reported yet.');
    }

    function progress(): Lead {
      const { verified = 0, skipped = 0, total = children.length, incomplete } = entry.childrenProgress ?? {};
      const left = children.filter(other => !['Verified', 'Skipped'].includes(displayStage(other) ?? ''));
      const next = left.filter(other => visible.has(other.item.id)).find(other => ['ready', 'new'].includes(base(other)?.state ?? ''));
      return say('progress', 'plain', `${verified + skipped} of ${count(total, 'subtask')} ${total === 1 ? 'is' : 'are'} done`,
        next ? `${quoted(next.item.title)} can start now.` : left.length && !left.some(other => visible.has(other.item.id)) ? 'Unfold this task to see what is next.' :
          incomplete ? 'Not every subtask is in this space.' : 'Open a subtask to see what it waits for.', next && { label: 'Open subtask', task: next.item.id });
    }

    function releases() { return entry.npmLinks?.filter(link => link.kind === 'delivery' && !link.removed) ?? []; }
  }

  /** True when nothing that could ask for the operator is out of sight. */
  function everything(entry: Entry, seen = new Set<string>()): boolean {
    return !entry.childrenProgress?.incomplete && !before({ view, entry }).hidden && (entry.rows ?? []).every(({ childId }) => {
      const other = childId ? tasks.get(childId) : undefined;
      return !childId || seen.has(childId) || !!other && visible.has(childId) && everything(other, seen.add(childId));
    });
  }
}

const nameOf = ({ name, version }: Release) => name + '@' + version;
const openPull = (pr: Delivery): LeadAction | undefined => {
  try { return { label: 'Open PR', url: parseReference(pr.repo + '#' + pr.number).url }; } catch { return undefined; }
};
const openRelease = (release: Release): LeadAction => ({ label: 'Open release', url: `https://www.npmjs.com/package/${release.name}/v/${release.version}` });
