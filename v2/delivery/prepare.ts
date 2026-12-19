// @ref LLP 0009#delegating-draft-publication
// Reusable draft handoff preparation for parent T3 review.
// Verifies combined evidence in EvidenceStore, exact DraftRequest, pinned refs
// and test outcome without publishing, delegating, committing or touching network.
import { createHash } from 'node:crypto';
import type { DraftRequest } from './draft.js';
import type { EvidenceRevision, EvidenceStore } from './evidence.js';

export type PinnedRefs = Readonly<{
  base: string;
  head: string;
  destination?: string;
  branch?: string;
  diff?: string;
}>;

export type TestOutcome = Readonly<{
  status: 'passed' | 'failed';
  command: string;
  passed: number;
  failed: number;
  skipped?: number;
  exitCode?: number;
  base?: string;
  head?: string;
  outputSha256?: string;
}>;

export type EvidenceRef = Readonly<{
  store: Pick<EvidenceStore, 'read'>;
  reader: string;
  upload: string;
  revision: EvidenceRevision;
}>;

export type PrepareDraftInput = Readonly<{
  evidence: EvidenceRef;
  request: DraftRequest;
  pinned: PinnedRefs;
  tests: TestOutcome;
}>;

export type PrepareBlockerCode =
  | 'invalid-request'
  | 'unsafe-content'
  | 'invalid-pinned-refs'
  | 'invalid-evidence-ref'
  | 'invalid-test-outcome'
  | 'base-changed'
  | 'head-changed'
  | 'destination-changed'
  | 'branch-changed'
  | 'diff-changed'
  | 'evidence-read-denied'
  | 'missing-evidence'
  | 'stale-evidence'
  | 'corrupt-evidence'
  | 'evidence-mismatch'
  | 'tests-failed'
  | 'stale-test-outcome';

export type PrepareBlocker = Readonly<{
  code: PrepareBlockerCode;
  detail: string;
}>;

export type T3DraftHandoff = Readonly<{
  kind: 't3.draft-handoff';
  version: 1;
  publish: false;
  requestDigest: string;
  handoffDigest: string;
  request: Readonly<DraftRequest>;
  pinned: Readonly<{
    destination: string;
    branch: string;
    base: string;
    head: string;
  }>;
  evidence: Readonly<{
    upload: string;
    reader: string;
    manifestDigest: string;
    revision: EvidenceRevision;
    diff: Readonly<{ sha256: string; bytes: number }>;
    tests: Readonly<{ sha256: string; bytes: number }>;
  }>;
  tests: Readonly<{
    status: 'passed';
    command: string;
    passed: number;
    failed: 0;
    skipped: number;
    exitCode: 0;
    outputSha256: string;
  }>;
}>;

export type PrepareDraftResult =
  | Readonly<{ ok: true; handoff: T3DraftHandoff }>
  | Readonly<{ ok: false; blockers: readonly PrepareBlocker[] }>;

const REQUEST_FIELDS = [
  'operation', 'principal', 'account', 'repo', 'run', 'task', 'owner', 'branch',
  'destination', 'base', 'head', 'manifest', 'title', 'body', 'action',
] as const;

const REVISION_FIELDS = ['run', 'task', 'attempt', 'installation', 'base', 'head'] as const;
const MAX_EVIDENCE_BYTES = 256 * 1024;
const SHA1 = /^[a-f0-9]{40}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const SAFE_ID = /^[a-zA-Z0-9_.:-]{1,128}$/;
const LONE_SURROGATE = /[\0\ud800-\udfff]/u;
const SECRET_PATTERN = /BEGIN .*PRIVATE KEY|Authorization:\s*Bearer|(?:password|token|secret)\s*[:=]|gh[pousr]_[\w]{15,}/i;
const TAP_FAILURE = /^(?:not ok \d+\b|# fail [1-9]\d*$)/m;

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && !LONE_SURROGATE.test(value);
}

function hasSecret(value: string): boolean {
  return SECRET_PATTERN.test(value);
}

function isSafeBranch(branch: string): boolean {
  return branch.split('/').every(part => /^[a-zA-Z0-9_-]+$/.test(part));
}

function isSafeDestination(dest: string): boolean {
  return !dest.includes('..') &&
    dest.split('/').every(part => /^[a-zA-Z0-9._-]+$/.test(part) && part !== '.' && part !== '..');
}

function canonicalRequest(input: unknown): { request: Readonly<DraftRequest>; digest: string } | PrepareBlocker {
  if (!isRecord(input)) return { code: 'invalid-request', detail: 'Draft request must be an object' };
  if (Object.keys(input).length !== REQUEST_FIELDS.length) {
    return { code: 'invalid-request', detail: 'Draft request has missing or undeclared fields' };
  }
  const values: string[] = [];
  for (const key of REQUEST_FIELDS) {
    const val = input[key];
    if (!isNonEmptyText(val)) return { code: 'invalid-request', detail: `Invalid draft request field: ${key}` };
    if (hasSecret(val)) return { code: 'unsafe-content', detail: `Secret-like content in draft request field: ${key}` };
    values.push(val);
  }
  const r = Object.freeze({
    operation: values[0]!, principal: values[1]!, account: values[2]!, repo: values[3]!,
    run: values[4]!, task: values[5]!, owner: values[6]!, branch: values[7]!,
    destination: values[8]!, base: values[9]!, head: values[10]!, manifest: values[11]!,
    title: values[12]!, body: values[13]!, action: values[14] as 'draft',
  });
  if (r.action !== 'draft' || !SHA1.test(r.base) || !SHA1.test(r.head) || r.base === r.head ||
      !SHA256.test(r.manifest) || !isSafeBranch(r.branch) || !isSafeDestination(r.destination)) {
    return { code: 'invalid-request', detail: 'Invalid draft request action, refs, branch or manifest' };
  }
  return { request: r, digest: sha256(JSON.stringify(values)) };
}

function canonicalRevision(input: unknown): EvidenceRevision | null {
  if (!isRecord(input) || Object.keys(input).length !== REVISION_FIELDS.length) return null;
  const run = input.run, task = input.task, attempt = input.attempt,
    installation = input.installation, base = input.base, head = input.head;
  if (![run, task, attempt, installation].every(v => typeof v === 'string' && SAFE_ID.test(v)) ||
      typeof base !== 'string' || typeof head !== 'string' || !SHA1.test(base) || !SHA1.test(head)) {
    return null;
  }
  return Object.freeze({
    run: run as string, task: task as string, attempt: attempt as string,
    installation: installation as string, base, head,
  });
}

function evidenceManifestDigest(upload: string, revision: EvidenceRevision, diff: string, tests: string): string {
  const files = [diff, tests].map((text, i) => ({
    type: i ? 'tests' : 'diff',
    size: Buffer.byteLength(text),
    sha256: sha256(text),
  }));
  const body = JSON.stringify({ diff, tests });
  return sha256(JSON.stringify({ upload, ...revision, files, version: sha256(body) }));
}

function classifyEvidenceError(err: unknown): PrepareBlocker {
  const message = err instanceof Error ? err.message : String(err);
  if (/read denied/i.test(message)) return { code: 'evidence-read-denied', detail: message };
  if (/invalid evidence/i.test(message)) return { code: 'invalid-evidence-ref', detail: message };
  if (/unsafe evidence/i.test(message)) return { code: 'unsafe-content', detail: message };
  if (/missing/i.test(message)) return { code: 'missing-evidence', detail: message };
  if (/stale/i.test(message)) return { code: 'stale-evidence', detail: message };
  return { code: 'corrupt-evidence', detail: message };
}

/**
 * Computes the canonical SHA-256 digest for an exact DraftRequest, matching DraftTrial.
 */
export function draftRequestDigest(request: DraftRequest): string {
  const checked = canonicalRequest(request);
  if ('code' in checked) throw new Error(checked.detail);
  return checked.digest;
}

/**
 * Prepares a deterministic structured draft handoff for parent T3 review only when
 * combined evidence in EvidenceStore, the exact DraftRequest, pinned head/base refs,
 * and test outcome are all verified and unchanged.
 */
export function prepareDraftHandoff(input: PrepareDraftInput): PrepareDraftResult {
  const blockers: PrepareBlocker[] = [];
  const add = (code: PrepareBlockerCode, detail: string) => blockers.push(Object.freeze({ code, detail }));

  if (!isRecord(input)) {
    return Object.freeze({ ok: false, blockers: Object.freeze([Object.freeze({ code: 'invalid-request', detail: 'Input must be an object' })]) });
  }

  // 1. Validate exact draft request.
  const reqCheck = canonicalRequest(input.request);
  const req = 'code' in reqCheck ? null : reqCheck;
  if ('code' in reqCheck) add(reqCheck.code, reqCheck.detail);

  // 2. Validate pinned current head and destination base.
  const pinnedInput = input.pinned;
  let pinnedValid = false;
  if (!isRecord(pinnedInput) || typeof pinnedInput.base !== 'string' || typeof pinnedInput.head !== 'string' ||
      !SHA1.test(pinnedInput.base) || !SHA1.test(pinnedInput.head) || pinnedInput.base === pinnedInput.head ||
      (pinnedInput.destination !== undefined && !isNonEmptyText(pinnedInput.destination)) ||
      (pinnedInput.branch !== undefined && !isNonEmptyText(pinnedInput.branch)) ||
      (pinnedInput.diff !== undefined && !isNonEmptyText(pinnedInput.diff))) {
    add('invalid-pinned-refs', 'Pinned refs require valid distinct base and head SHAs');
  } else {
    if (!pinnedInput.destination || !pinnedInput.branch || !pinnedInput.diff) {
      add('invalid-pinned-refs', 'Current source, destination and combined diff are required');
    }
    pinnedValid = true;
    if (req) {
      if (pinnedInput.base !== req.request.base) add('base-changed', 'Destination base SHA changed since draft request');
      if (pinnedInput.head !== req.request.head) add('head-changed', 'Current head SHA changed since draft request');
      if (pinnedInput.destination !== undefined && pinnedInput.destination !== req.request.destination) {
        add('destination-changed', 'Destination branch changed since draft request');
      }
      if (pinnedInput.branch !== undefined && pinnedInput.branch !== req.request.branch) {
        add('branch-changed', 'Source branch changed since draft request');
      }
    }
  }

  // 3. Validate evidence reference and read verified combined evidence from EvidenceStore.
  const evInput = input.evidence;
  const rev = isRecord(evInput) ? canonicalRevision(evInput.revision) : null;
  let verifiedReview: { diff: string; tests: string } | null = null;
  let evReader = '';
  let evUpload = '';

  if (!isRecord(evInput) || !isRecord(evInput.store) || typeof evInput.store.read !== 'function' ||
      !isNonEmptyText(evInput.reader) || typeof evInput.upload !== 'string' || !SAFE_ID.test(evInput.upload) || !rev) {
    add('invalid-evidence-ref', 'Evidence reference requires store, reader, upload ID and valid revision');
  } else {
    evReader = evInput.reader;
    evUpload = evInput.upload;
    if ([evReader, evUpload, rev.run, rev.task, rev.attempt, rev.installation].some(hasSecret)) {
      add('unsafe-content', 'Secret-like content in evidence reference');
    }
    if (req) {
      if (rev.run !== req.request.run || rev.task !== req.request.task) {
        add('evidence-mismatch', 'Evidence revision run or task does not match draft request');
      }
      if (rev.base !== req.request.base || rev.head !== req.request.head) {
        add('stale-evidence', 'Evidence revision base or head does not match draft request');
      }
      if (pinnedValid && (rev.base !== pinnedInput.base || rev.head !== pinnedInput.head)) {
        if (!blockers.some(b => b.code === 'stale-evidence' || b.code === 'base-changed' || b.code === 'head-changed')) {
          add('stale-evidence', 'Evidence revision does not match pinned refs');
        }
      }
      try {
        const read = evInput.store.read(evReader, evUpload, rev, req.request.manifest);
        if (!isRecord(read) || Object.keys(read).sort().join(',') !== 'diff,tests' ||
            !isNonEmptyText(read.diff) || !isNonEmptyText(read.tests) ||
            Buffer.byteLength(read.diff) > MAX_EVIDENCE_BYTES || Buffer.byteLength(read.tests) > MAX_EVIDENCE_BYTES) {
          add('corrupt-evidence', 'Evidence store returned malformed review payload');
        } else if (hasSecret(read.diff) || hasSecret(read.tests)) {
          add('unsafe-content', 'Secret-like content detected in evidence payload');
        } else if (evidenceManifestDigest(evUpload, rev, read.diff, read.tests) !== req.request.manifest) {
          add('corrupt-evidence', 'Evidence payload digest does not match request manifest');
        } else {
          verifiedReview = { diff: read.diff, tests: read.tests };
          if (pinnedValid && pinnedInput.diff !== undefined && pinnedInput.diff !== read.diff) {
            add('diff-changed', 'Current diff does not match verified evidence diff');
          }
        }
      } catch (err) {
        const classified = classifyEvidenceError(err);
        add(classified.code, classified.detail);
      }
    }
  }

  // 4. Validate test outcome and bind to pinned refs and verified test evidence.
  const testsInput = input.tests;
  if (isRecord(testsInput) && (!testsInput.base || !testsInput.head || !testsInput.outputSha256 || testsInput.exitCode === undefined)) {
    add('invalid-test-outcome', 'Require tested refs, output digest and process status');
  }
  let verifiedTests: T3DraftHandoff['tests'] | null = null;
  if (!isRecord(testsInput) || !isNonEmptyText(testsInput.command) ||
      !Number.isSafeInteger(testsInput.passed) || testsInput.passed < 0 ||
      !Number.isSafeInteger(testsInput.failed) || testsInput.failed < 0 ||
      (testsInput.skipped !== undefined && (!Number.isSafeInteger(testsInput.skipped) || testsInput.skipped < 0)) ||
      (testsInput.exitCode !== undefined && !Number.isSafeInteger(testsInput.exitCode))) {
    add('invalid-test-outcome', 'Test outcome requires command and non-negative integer counts');
  } else {
    if (hasSecret(testsInput.command)) {
      add('unsafe-content', 'Secret-like content in test command');
    }
    const failed = testsInput.status !== 'passed' || testsInput.failed > 0 || testsInput.passed < 1 ||
      (testsInput.exitCode !== undefined && testsInput.exitCode !== 0);
    if (failed) {
      add('tests-failed', 'Combined tests did not pass cleanly');
    }
    if (testsInput.base !== undefined) {
      if (typeof testsInput.base !== 'string' || !SHA1.test(testsInput.base)) {
        add('invalid-test-outcome', 'Invalid test outcome base SHA');
      } else if (pinnedValid && testsInput.base !== pinnedInput.base) {
        add('stale-test-outcome', 'Test outcome base SHA does not match pinned base');
      }
    }
    if (testsInput.head !== undefined) {
      if (typeof testsInput.head !== 'string' || !SHA1.test(testsInput.head)) {
        add('invalid-test-outcome', 'Invalid test outcome head SHA');
      } else if (pinnedValid && testsInput.head !== pinnedInput.head) {
        add('stale-test-outcome', 'Test outcome head SHA does not match pinned head');
      }
    }
    if (testsInput.outputSha256 !== undefined) {
      if (typeof testsInput.outputSha256 !== 'string' || !SHA256.test(testsInput.outputSha256)) {
        add('invalid-test-outcome', 'Invalid test outcome outputSha256');
      } else if (verifiedReview && testsInput.outputSha256 !== sha256(verifiedReview.tests)) {
        add('stale-test-outcome', 'Test outcome digest does not match verified evidence test output');
      }
    }
    if (verifiedReview && TAP_FAILURE.test(verifiedReview.tests)) {
      if (!failed) add('tests-failed', 'Verified test evidence reports test failures');
    }
    if (verifiedReview && !failed) {
      verifiedTests = Object.freeze({
        status: 'passed' as const,
        command: testsInput.command,
        passed: testsInput.passed,
        failed: 0 as const,
        skipped: testsInput.skipped ?? 0,
        exitCode: 0 as const,
        outputSha256: sha256(verifiedReview.tests),
      });
    }
  }

  if (blockers.length > 0 || !req || !rev || !verifiedReview || !verifiedTests) {
    return Object.freeze({ ok: false, blockers: Object.freeze(blockers) });
  }

  const pinned = Object.freeze({
    destination: req.request.destination,
    branch: req.request.branch,
    base: req.request.base,
    head: req.request.head,
  });
  const evidence = Object.freeze({
    upload: evUpload,
    reader: evReader,
    manifestDigest: req.request.manifest,
    revision: rev,
    diff: Object.freeze({ sha256: sha256(verifiedReview.diff), bytes: Buffer.byteLength(verifiedReview.diff) }),
    tests: Object.freeze({ sha256: sha256(verifiedReview.tests), bytes: Buffer.byteLength(verifiedReview.tests) }),
  });

  const payload = {
    kind: 't3.draft-handoff' as const,
    version: 1 as const,
    publish: false as const,
    requestDigest: req.digest,
    request: req.request,
    pinned,
    evidence,
    tests: verifiedTests,
  };
  const handoffDigest = sha256(JSON.stringify(payload));
  const handoff: T3DraftHandoff = Object.freeze({
    kind: payload.kind,
    version: payload.version,
    publish: payload.publish,
    requestDigest: payload.requestDigest,
    handoffDigest,
    request: payload.request,
    pinned: payload.pinned,
    evidence: payload.evidence,
    tests: payload.tests,
  });

  return Object.freeze({ ok: true, handoff });
}
