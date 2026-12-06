/** The address of the task page of `ledger serve` at `base` that opens the task graph on `slug` of the repo `repoKey`. */
export const taskLink = (base: string, repoKey: string, slug: string): string => `${base}/?${new URLSearchParams({ repo: repoKey, tab: 'graph', task: slug })}`;

/** `slug` as a Markdown link to its taskLink. */
export const markdownTaskLink = (base: string, repoKey: string, slug: string): string => `[${slug}](${taskLink(base, repoKey, slug)})`;

/** How a text names the task `slug` of the repo `repoKey`. */
export type TaskNamer = (slug: string, repoKey: string) => string;

export const plainName: TaskNamer = (slug) => slug;

/** A Markdown link to each task with a link base, else its slug. */
export const taskNamer = (base: string | undefined): TaskNamer => (base === undefined ? plainName : (slug, repoKey) => markdownTaskLink(base, repoKey, slug));
