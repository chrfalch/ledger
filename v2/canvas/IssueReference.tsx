import type { IssueLink } from '../follow/issues.js';
import { Icon } from './icons';

export function issueState(issue: IssueLink) {
  const state =
    issue.state === 'closed'
      ? 'Closed' + (issue.reason ? ' · ' + issue.reason.replaceAll('_', ' ') : '')
      : issue.state === 'open'
        ? 'Open'
        : 'Status unknown';
  return !issue.fresh && issue.state !== 'unknown' ? 'Last known · ' + state : state;
}

export function IssueReference({ issue, compact }: { issue: IssueLink; compact?: boolean }) {
  const label = issue.repo + '#' + issue.number;
  return (
    <span className="change-mark pr-reference" data-tone="teal">
      <Icon name="issue" />
      <a
        href={'https://github.com/' + issue.repo + '/issues/' + issue.number}
        target="_blank"
        rel="noreferrer"
        aria-label={'Issue ' + label}
      >
        {compact ? 'Issue #' + issue.number : label}
      </a>
    </span>
  );
}
