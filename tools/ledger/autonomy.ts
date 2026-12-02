/** How far the agent goes at the pr gate without asking, once the task's checks have passed; a task with none is at `ask` (D59). */
export const AUTONOMY_LEVELS = ['ask', 'commit', 'push', 'pr'] as const;
export type Autonomy = (typeof AUTONOMY_LEVELS)[number];
export const AUTONOMY_LEVEL_NAMES = AUTONOMY_LEVELS.join(', ');
export const isAutonomy = (level: string): level is Autonomy => (AUTONOMY_LEVELS as readonly string[]).includes(level);

/** The level a task has without an autonomy line. */
export const DEFAULT_AUTONOMY = 'ask' satisfies Autonomy;

export type AutonomyAction = 'commit' | 'push' | 'pr';

/** The actions each level above `ask` runs without asking, in order. */
export const AUTONOMY_RUNS: Readonly<Record<Exclude<Autonomy, 'ask'>, readonly AutonomyAction[]>> = {
  commit: ['commit'],
  push: ['commit', 'push'],
  pr: ['commit', 'push', 'pr'],
};
