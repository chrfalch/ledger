import type { FeedEvent } from '../server/activity.js';

/** The newest entry of its kind, with the ones it stands for. */
export type Entry = FeedEvent & { earlier: FeedEvent[] };
export type Group = { key: string; space: string; task: string; title: string; entries: Entry[] };
export type Day = { key: string; label: string; groups: Group[] };

const dayOf = (at: number | Date) => { const d = new Date(at); return new Date(d.getFullYear(), d.getMonth(), d.getDate()); };

/** By the calendar, so a day with a clock change is still one day. */
export function dayLabel(at: number, now: number) {
  const day = dayOf(at), today = dayOf(now);
  if (day >= today) return 'Today';
  if (+day === +new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1)) return 'Yesterday';
  return day.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long',
    ...(day.getFullYear() !== today.getFullYear() && { year: 'numeric' }) });
}

/**
 * Days, then tasks, then entries, all newest first. Takes every loaded page at
 * once, so a task or a repeated entry that crosses two pages is still one.
 */
export function groupActivity(events: FeedEvent[], now: number): Day[] {
  const days = new Map<string, Day>();
  const groups = new Map<string, Group>();
  const folds = new Map<string, Entry>();
  for (const event of events) {
    const label = dayLabel(event.at, now);
    if (!days.has(label)) days.set(label, { key: label, label, groups: [] });
    const key = [label, event.space, event.task].join(' ');
    let group = groups.get(key);
    if (!group) {
      group = { key, space: event.space, task: event.task, title: event.title, entries: [] };
      groups.set(key, group);
      days.get(label)!.groups.push(group);
    }
    const fold = event.fold && key + ' ' + event.fold;
    const same = fold && folds.get(fold);
    if (same) {
      same.earlier.push(event);
      continue;
    }
    const entry = { ...event, earlier: [] };
    group.entries.push(entry);
    if (fold) folds.set(fold, entry);
  }
  return [...days.values()];
}
