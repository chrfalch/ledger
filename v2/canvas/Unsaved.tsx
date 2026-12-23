import { parseReference } from '../follow/reference';
import { Icon } from './icons';
import { labels } from './InPlace';
import { dropPull, retryPull, usePullJobs } from './prLinks';
import { useEdits } from './textEdits';

export const shortPull = (url: string) => {
  const { repo, number } = parseReference(url);
  return repo.split('/')[1] + ' #' + number;
};

/** PR links from the new-task window that are not made yet. */
export function PullJobs({ task }: { task: string }) {
  const jobs = usePullJobs().filter(job => job.task === task);
  if (!jobs.length) return null;
  return <div className="pull-jobs">{jobs.map(job => <p key={job.url} data-failed={job.status === 'failed' || undefined}>
    <span role="status">{job.status === 'failed' ? `${shortPull(job.url)} is not linked. ${job.error}` :
      job.tries ? `Waiting for GitHub before linking ${shortPull(job.url)}…` : `Linking ${shortPull(job.url)}…`}</span>
    {job.status === 'failed' && <button type="button" className="link" onClick={() => retryPull(job)}>Retry</button>}
    <button type="button" aria-label={`Leave ${shortPull(job.url)} as a plain link`} title="Leave it as a plain link" onClick={() => dropPull(job)}><Icon name="close" /></button>
  </p>)}</div>;
}

/** Text or PR links of a task that is not on screen and need a hand. */
export function UnsavedNotice({ shown }: { shown?: string }) {
  const edit = useEdits().find(other => other.item !== shown && (other.status === 'failed' || other.status === 'conflict'));
  const job = usePullJobs().find(other => other.task !== shown && other.status === 'failed');
  const target = edit ? { space: edit.space, task: edit.item } : job;
  if (!target) return null;
  return <div className="undo-notice unsaved-notice" role="status">
    <span>{edit ? edit.status === 'conflict' ? `${labels[edit.field]} of “${edit.name}” was also changed somewhere else` : `${labels[edit.field]} of “${edit.name}” is not saved` :
      `${shortPull(job!.url)} is not linked to “${job!.name}”`}</span>
    <a className="inbox-link" href={'#' + target.space + '?task=' + encodeURIComponent(target.task)}>Open</a>
  </div>;
}
