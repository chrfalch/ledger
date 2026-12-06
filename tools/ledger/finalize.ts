import { fail } from './failure.js';
import { buildGate, FINALIZE_GATE, gateTask, type GateAction, type GateQuestion } from './gates.js';
import { repoKey } from './repo-key.js';
import { childrenOf, inRepo, type RepoOf, type Task } from './tasks.js';
import { currentTask, nextToStart, type Context } from './write.js';

// @ref LLP 0001#7-the-lifecycle — step 8, Finalize, and step 9, Up the tree (D21, D49, D70).

type Ref = { slug: string; main: string };
type Linked = { task: Task; ref: Ref };

function retire({ store, cwd }: Context, task: Task): GateAction {
  const what = task.place === 'backlog' ? 'Archive its ledger' : 'Archive its ledger and remove its worktree and branch';
  const leaves = currentTask(store, cwd)?.file === task.file ? ' The session leaves the worktree first.' : '';
  return { label: `Retire ${task.slug}`, description: `${what}, once a dry run finds no problem.${leaves}` };
}

/**
 * The done tasks of the repo other than `task` and its parent, as one action, so the gate keeps to three (D33). A task
 * whose worktree is not on this machine is left out: retire refuses it here.
 */
function retireOthers(tasks: Task[], { task, ref }: Linked, parent: Ref | undefined): GateAction[] {
  const isParent = (each: Task): boolean => parent !== undefined && each.slug === parent.slug && inRepo(each, parent.main);
  const done = tasks
    .filter((each) => each.place === 'active' && !each.elsewhere && each.status === 'done' && inRepo(each, ref.main) && each.slug !== task.slug && !isParent(each))
    .map(({ slug }) => slug)
    .sort();
  if (done.length === 0) return [];
  const description =
    done.length === 1 ? `Retire ${done[0]} after a dry run finds no problem.` : `Retire ${done.slice(0, -1).join(', ')} and ${done.at(-1)}, each after a dry run finds no problem.`;
  return [{ label: 'Retire the other done tasks', description }];
}

const start = ({ slug }: Ref): GateAction => ({ label: `Start ${slug}`, description: `Start ${slug} with \`/ledger:go ${slug}\`, after any retire that runs.` });

/**
 * What comes next in the tree of a finished task while it has a child left: that child, with the one to start if one can.
 * Otherwise nothing: a child task hands back to its parent, which starts its next child and finalizes itself.
 */
export type NextInTree = { kind: 'child'; ref?: Ref };

/** The parent `linked` names, at the main its parent line gives, else at the main `linked` is at. */
function parentRef({ task, ref }: Linked): Ref | undefined {
  const named = task.ledger.location.parent;
  return named && { slug: named.slug, main: named.main ?? ref.main };
}

/**
 * What comes next in the tree of `linked`, by the rule the finalize question and the session-start report both follow, so
 * the two never disagree. `linked.ref.main` is the checkout of the session: the task's children resolve against it.
 * `repoOf` tells the repo of a checkout: git for the gate, the store alone for the report.
 */
export function nextInTree(tasks: Task[], linked: Linked, repoOf: RepoOf): NextInTree | undefined {
  const left = childrenOf(linked.task, linked.ref.main, tasks, repoOf).filter(({ status }) => status !== 'retired');
  return left.length > 0 ? { kind: 'child', ref: nextToStart(tasks, linked, repoOf) } : undefined;
}

/** The gate's actions for `next`: the task's own next child to start. A task that hands back to its parent gets none. */
const upTheTree = (next: NextInTree | undefined): GateAction[] => (next?.ref === undefined ? [] : [start(next.ref)]);

const keep = (slug: string): GateAction => ({
  label: `Keep ${slug}`,
  description: `The task stays done. Its worktree, branch and record stay; retire it later with /ledger:retire ${slug}.`,
});

/**
 * The finalize questions for the task `slug`, by default the task of the worktree `context.cwd` is in. While the task can
 * be retired, the first question asks to retire it or keep it, one or the other, and a second asks what else should happen
 * (D60). Otherwise one question asks it all. The other actions retire the other done tasks of its repo, and start the
 * task's own next child; a child task hands back to its parent, so it starts no sibling and finalizes no parent. It runs
 * no dry run itself.
 */
export function finalizeQuestion(context: Context, slug?: string): GateQuestion[] {
  const { task, ref, tasks } = gateTask(context, FINALIZE_GATE, slug);
  const linked = { task, ref };
  const parent = parentRef(linked);
  const next = nextInTree(tasks, linked, repoKey);
  const waitsForChildren = next !== undefined;
  const others = [...retireOthers(tasks, linked, parent), ...upTheTree(next)];
  const topOfTree = parent === undefined && !waitsForChildren ? ' It is the top of its tree, so retiring it finishes the tree.' : '';
  if (task.status === 'retired' || waitsForChildren) {
    if (others.length === 0) fail(`${task.slug} has nothing left to finalize. No task is ready to retire or to start.`);
    return [
      buildGate(
        { name: FINALIZE_GATE, header: 'Finalize', question: (subject) => `${subject} is finished.${topOfTree} What should happen next?`, multiSelect: true, actions: others },
        task.slug,
      ),
    ];
  }
  const retireOrKeep = buildGate(
    {
      name: FINALIZE_GATE,
      header: 'Finalize',
      question: (subject) => `${subject} is finished.${topOfTree} Retire it or keep it?`,
      multiSelect: false,
      actions: [retire(context, task), keep(task.slug)],
      close: false,
    },
    task.slug,
  );
  if (others.length === 0) return [retireOrKeep];
  const after = buildGate(
    {
      name: FINALIZE_GATE,
      header: 'Next',
      question: (subject) => `What else should happen after ${subject}?`,
      multiSelect: true,
      actions: others,
      close: 'Nothing more from this list. The answer to the first question still runs.',
    },
    task.slug,
  );
  return [retireOrKeep, after];
}
