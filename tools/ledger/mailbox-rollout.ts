// @ref LLP 0004 "Rollout": no mailbox writer is turned on until every host runs readers of the records it writes.
import { run, withGitLimits } from './git.js';
import type { HostRecord } from './hosts.js';
import { ledgerRepo } from './paths.js';
import { runEnv } from './run-io.js';

/**
 * The last change to the mailbox record formats: d134c1e changed the launch log, and cde682e, merged here, added the
 * move request. Older code reads those records as broken, and an older pre-push check refuses a pull with mailbox
 * paths, so the writers wait until every host runs a commit that contains this one.
 */
export const MAILBOX_FLOOR = '92abf18fb7076f0c36573297bf150f978956211b';

/**
 * A host that keeps the writers of a floor off: its record names no ledger commit, or one that does not contain the
 * floor, that this checkout does not know, or that git could not check against the floor.
 */
export type OldHost = { host: string } & ({ why: 'no-commit' } | { why: 'lacks-floor' | 'unknown' | 'unchecked'; commit: string });

/** The checkout that knows the floors; tests give one of their own. */
const floorCheckout = (): string => runEnv().LEDGER_TEST_LEDGER_REPO || ledgerRepo;

/** The mailbox floor; tests give their own. */
const mailboxFloor = (): string => runEnv().LEDGER_TEST_MAILBOX_FLOOR || MAILBOX_FLOOR;

type Verdict = 'contains' | 'lacks-floor' | 'unknown' | 'unchecked';

/** git's answer for each commit it knows, which never changes; any other outcome is asked again, as a fetch or a retry may change it. */
const answers = new Map<string, 'contains' | 'lacks-floor'>();

/** The commits this process fetched for, each once, so a host that names one no fetch brings costs one fetch, not one a check. */
const fetchedFor = new Set<string>();

/** How long the fetch for a commit this checkout lacks may take. */
const FETCH_MS = 10_000;

/**
 * The full id of `commit` in `repo`; `unknown` when git says it has no such commit, `unchecked` when git could not tell.
 * git takes a branch or a tag of that name over a commit id, so only a commit whose id starts with `commit` counts.
 */
function lookUp(repo: string, commit: string): { full: string } | { why: 'unknown' | 'unchecked' } {
  const { status, stdout } = run(repo, ['rev-parse', '--quiet', '--verify', `${commit}^{commit}`]);
  if (status !== 0) return { why: status === 1 ? 'unknown' : 'unchecked' };
  const full = stdout.trim();
  return full.toLowerCase().startsWith(commit.toLowerCase()) ? { full } : { why: 'unknown' };
}

function verdictOf(commit: string, floor: string): Verdict {
  const repo = floorCheckout();
  const key = `${repo}\0${floor}\0${commit}`;
  const known = answers.get(key);
  if (known !== undefined) return known;
  let found = lookUp(repo, commit);
  // A host deployed after this machine names a commit this checkout lacks until it fetches; without the fetch, each
  // staggered deploy would keep the mailbox off on the other machines until they deploy too. A failed fetch leaves it unknown.
  if ('why' in found && found.why === 'unknown' && !fetchedFor.has(key)) {
    fetchedFor.add(key);
    withGitLimits(FETCH_MS, Date.now() + FETCH_MS, () => run(repo, ['fetch', '--quiet'], { ...runEnv(), GIT_TERMINAL_PROMPT: '0' }));
    found = lookUp(repo, commit);
  }
  if ('why' in found) return found.why;
  const { status } = run(repo, ['merge-base', '--is-ancestor', floor, found.full]);
  const answer = status === 0 ? 'contains' : status === 1 ? 'lacks-floor' : undefined;
  if (answer === undefined) return 'unchecked';
  answers.set(key, answer);
  return answer;
}

/** The hosts among `records` whose ledger commit does not contain `floor`, in their order. */
export function hostsBelow(floor: string, records: HostRecord[]): OldHost[] {
  return records.flatMap(({ host, ledgerCommit }): OldHost[] => {
    if (ledgerCommit === undefined) return [{ host, why: 'no-commit' }];
    const verdict = verdictOf(ledgerCommit, floor);
    return verdict === 'contains' ? [] : [{ host, why: verdict, commit: ledgerCommit }];
  });
}

/** The hosts among `records` whose ledger commit does not contain the mailbox floor, in their order. */
export const oldHosts = (records: HostRecord[]): OldHost[] => hostsBelow(mailboxFloor(), records);

/** The floor as messages name it. */
const shownFloor = (): string => mailboxFloor().slice(0, 7);

function waitReason(old: OldHost): string {
  switch (old.why) {
    case 'no-commit':
      return `${old.host}, whose host record names no ledger commit`;
    case 'lacks-floor':
      return `${old.host}, whose ledger commit ${old.commit} does not contain ${shownFloor()}`;
    case 'unknown':
      return `${old.host}, whose ledger commit ${old.commit} is unknown to this machine's ledger checkout`;
    case 'unchecked':
      return `${old.host}, whose ledger commit ${old.commit} could not be checked against ${shownFloor()} in this machine's ledger checkout`;
  }
}

/** Why the mailbox waits, for the old hosts `waitsFor`; none means the store holds no host record at all. */
export const mailboxWait = (waitsFor: OldHost[]): string =>
  waitsFor.length === 0 ? 'the mailbox waits for a host record, and the store has none' : `the mailbox waits for ${waitsFor.map(waitReason).join(', and for ')}`;
