// Invented tasks in the main states of the task panel. Nothing here is real.
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import type { Failed } from '../follow/evidence.js';
import { FollowStore, type Observation } from '../follow/store.js';
import { openFixture } from '../server/fixture.js';

export const repo = 'team/garden';
export const space = 'panel';
const minute = 60_000;

export function panelFixture(dir: string) {
  const store = openFixture(dir);
  const inbox = join(dir, 'pr-inbox.sqlite');
  const db = new DatabaseSync(inbox);
  const follow = new FollowStore(db);
  let count = 0;
  const op = () => 'panel-' + ++count;
  store.apply({ action: 'create-space', operation: op(), spaceId: space, title: 'Garden app' });
  store.apply({ action: 'rename-space', operation: op(), spaceId: space, title: 'Garden app', revision: 1, repositories: [repo] });

  const task = (id: string, title: string, goal = '', acceptanceCriteria = '', context = '') => {
    store.createAndPlace({ action: 'create', operation: op(), id, kind: 'task', title }, space, op());
    if (goal) store.apply({ action: 'set-description', operation: op(), id, revision: 1, description: { goal, acceptanceCriteria, context, links: [] } });
  };
  const child = (parentId: string, id: string, title: string) => {
    store.apply({ action: 'create-row', operation: op(), parentId, rowId: id, revision: 0, title });
    store.promoteAndPlace({ action: 'promote-row', operation: op(), parentId, rowId: id, revision: 1, childId: id }, space, op());
  };
  const after = (taskId: string, dependsOn: string) => store.apply({ action: 'add-dependency', operation: op(), taskId, dependsOn, revision: 0 });
  const report = (itemId: string, stage: 'Working' | 'Waiting' | 'Blocked' | 'Review' | 'Verified', note: string, needs?: string) => store.report({ spaceId: space, itemId,
    revision: store.canvasSnapshot(space, () => [])!.entries.find(entry => entry.item.id === itemId)!.updates?.[0]?.revision ?? 0, agent: 'Claude', stage, note, ...(needs && { needs }) });
  const observe = (number: number, title: string, rest: Partial<Observation> & { failed?: Failed } = {}, age = 3 * minute) => {
    const ref = { repo, repoId: 'R_garden', number };
    follow.follow(ref);
    follow.observe(ref, { at: Date.now() - age, state: 'open', head: number.toString(16).padStart(40, 'a'), checks: 'SUCCESS', draft: false, merged: false, title, base: 'main',
      author: 'sam', reviews: 'none', comments: 'none', reviewStates: [], approvals: [], changesRequested: [], ...rest } as Observation);
  };
  const needsMerge = (taskId: string, number: number, localWorkComplete = true) => {
    store.applyPrRequirement({ action: 'link-pr', operation: op(), spaceId: space, taskId, revision: 0, kind: 'delivery', base: 'main', pr: { forge: 'github.com', repoId: 'R_garden', repo, number } });
    if (localWorkComplete) store.applyPrRequirement({ action: 'set-pr-handoff', operation: op(), spaceId: space, taskId, revision: 0, localWorkComplete: true });
  };

  task('needs', 'Pick the colours of the season view', 'Make each season easy to recognise.', 'One set of colours is chosen and used everywhere.');
  observe(11, 'Add three sets of season colours', { passed: 16, approvals: [{ login: 'robin', team: true }], reviewStates: ['APPROVED'] });
  needsMerge('needs', 11, false);
  report('needs', 'Waiting', 'All three sets are in the preview. Tests pass.', 'Choose one of the three sets of colours in PR #11');

  task('review', 'Show frost warnings on the plant page', 'Warn the gardener the evening before a frost.', 'PR #12 is merged into main.', 'Part 1 of 2. It uses the forecast that the app reads already.');
  observe(12, 'Show frost warnings on the plant page', { checks: 'FAILURE', passed: 14, failed: { count: 2, jobs: [{ name: 'phone screenshots', url: 'https://github.com/team/garden/actions/runs/1' }, { name: 'lint' }] } });
  needsMerge('review', 12);
  report('review', 'Waiting', 'The screenshots differ by one pixel in the header.');
  task('notify', 'Send frost warnings as a notification');
  after('notify', 'review');

  task('blocked', 'Read the soil sensors over Bluetooth', 'Show the soil moisture without typing it in.', 'The app shows the value of a real sensor.');
  report('blocked', 'Working', 'Connecting works.');
  report('blocked', 'Blocked', 'The sensor maker has not sent the protocol description yet.');

  task('design', 'Draw the watering plan', 'Show what to water today at a glance.', 'The plan is readable on a small phone.');
  report('design', 'Working', 'The week view is drawn. The day view is next.');
  task('waits', 'Build the watering plan', 'Let the gardener tick off what is watered.', 'Ticking off works without a connection.');
  after('waits', 'design');

  task('done', 'Sort plants by bed', 'Find a plant by where it grows.', 'The list can be sorted by bed.');
  report('done', 'Verified', 'Sorting works and is tested on both phones.');

  task('stale', 'Cache the plant pictures', 'Open the list without waiting for pictures.', 'PR #13 is merged into main.');
  observe(13, 'Cache the plant pictures', { passed: 16 }, 3 * 60 * minute);
  needsMerge('stale', 13);

  task('release', 'Prepare the spring release', 'Get the spring version to the testers.');
  child('release', 'notes', 'Write the release notes');
  child('release', 'store-pictures', 'Take new store pictures');
  report('notes', 'Working', 'Private detail of the notes');
  observe(14, 'Update the store pictures');
  needsMerge('store-pictures', 14);
  const place = store.getPlacement(space, 'release')!;
  store.apply({ action: 'update-placement', operation: op(), spaceId: space, itemId: 'release', revision: place.revision, folded: true, bookmarked: false, position: null });

  return { store, follow, db, inbox, observe, report, op, close() { db.close(); store.close(); } };
}
