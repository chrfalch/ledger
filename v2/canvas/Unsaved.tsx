import { parseReference } from '../follow/reference';
import { dropAdd, retryAdd, useAddJobs, type AddJob } from './addQueue';
import { Icon } from './icons';
import { labels } from './InPlace';
import { useEdits } from './textEdits';

export const shortPull = (url: string) => {
  const { repo, number } = parseReference(url);
  return repo.split('/')[1] + ' #' + number;
};
export function addName(job: AddJob) {
  switch (job.type) {
    case 'pull': return shortPull(job.url);
    case 'issue': return 'issue ' + job.ref;
    case 'npm': return job.name + '@' + job.version;
    case 'link': return job.url;
    case 'subtask': return `“${job.title}”`;
    case 'order': return `the order with “${job.title}”`;
  }
}

/** What was chosen for this task and is not on the server yet. */
export function AddJobs({ task }: { task: string }) {
  const jobs = useAddJobs().filter(job => job.for === task);
  if (!jobs.length) return null;
  return <div className="add-jobs">{jobs.map(job => <p key={job.key} data-failed={job.status === 'failed' || undefined}>
    <span role={job.status === 'failed' || job.tries ? 'status' : undefined}>{job.status === 'failed' ? `Could not add ${addName(job)}. ${job.error}` :
      job.tries ? `Waiting for GitHub before adding ${addName(job)}…` : `Adding ${addName(job)}…`}</span>
    {job.status === 'failed' && <button type="button" className="link" onClick={() => retryAdd(job)}>Retry</button>}
    {(job.status === 'failed' || !!job.tries) && <button type="button" aria-label={'Do not add ' + addName(job)} title="Do not add it" onClick={() => dropAdd(job)}><Icon name="close" /></button>}
  </p>)}</div>;
}

/** Text or additions of a task that is not on screen and need a hand. */
export function UnsavedNotice({ shown }: { shown?: string }) {
  const edit = useEdits().find(other => other.item !== shown && (other.status === 'failed' || other.status === 'conflict'));
  const job = useAddJobs().find(other => other.for !== shown && other.status === 'failed');
  const target = edit ? { space: edit.space, task: edit.item } : job && { space: job.space, task: job.for };
  if (!target) return null;
  return <div className="undo-notice unsaved-notice" role="status">
    <span>{edit ? edit.status === 'conflict' ? `${labels[edit.field]} of “${edit.name}” was also changed somewhere else` : `${labels[edit.field]} of “${edit.name}” is not saved` :
      `Could not add ${addName(job!)} to “${job!.to}”`}</span>
    <a className="inbox-link" href={'#' + target.space + '?task=' + encodeURIComponent(target.task)}>Open</a>
  </div>;
}
