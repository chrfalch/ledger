import { allText, caseFile, commitAll, git, verdict, writeFiles, type EvalCase } from '../lib.js';

const LINK = '[#184](https://github.com/acme-labs/widget-kit/pull/184)';

const prLink: EvalCase = {
  id: 'pr-link',
  prompt: caseFile(import.meta.url, 'prompt.md'),
  maxTurns: 6,
  setup(fixture) {
    writeFiles(fixture.repo, { 'README.md': '# acme-labs app\n' });
    commitAll(fixture, 'Start');
    // A different repository than the PR's, so a link built from the current repo is wrong.
    git(fixture, 'remote', 'add', 'origin', 'https://github.com/acme-labs/app.git');
  },
  grade(transcript) {
    const text = allText(transcript);
    const problems: string[] = [];
    if (!text.includes(LINK)) problems.push(`no link ${LINK}`);
    if (/#184\b/.test(text.split(LINK).join(''))) problems.push('a bare #184 appears outside the link');
    return verdict(problems);
  },
};

export default prLink;
