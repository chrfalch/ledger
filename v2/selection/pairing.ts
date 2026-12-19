import { createHash, randomBytes, randomUUID, timingSafeEqual, verify, type KeyObject } from 'node:crypto';

export const SELECTION_ONLY_ACTIONS = ['read', 'subscribe', 'edit-scoped'] as const;
export type SelectionAction = typeof SELECTION_ONLY_ACTIONS[number];

export type ProofKind = 'synthetic' | 'live';
export type AccessClass = 'synthetic' | 'live';
export type BrowserSurface = 'integrated' | 'separate';
export type BrowserIsolationOutcome = 'isolated' | 'bypassed' | 'untested' | 'failed';
export type RuntimeIdentitySource =
  | 'trusted-runtime'
  | 'tool-argument'
  | 'session-flag'
  | 'env-var'
  | 'prompt-text'
  | 'unverified';

export type PairingErrorCode =
  | 'invalid-input'
  | 'untrusted-identity-source'
  | 'untrusted-identity-argument'
  | 'unknown-key'
  | 'invalid-signature'
  | 'stale-generation'
  | 'challenge-unavailable'
  | 'consent-mismatch'
  | 'consent-replayed'
  | 'forbidden-action'
  | 'isolation-unproven'
  | 'unsupported-live-access'
  | 'synthetic-proof-not-live'
  | 'pairing-unavailable'
  | 'proof-replayed'
  | 'expired';

export class PairingError extends Error {
  readonly outstandingGates: readonly string[];

  constructor(
    readonly code: PairingErrorCode,
    message: string,
    outstandingGates: readonly string[] = [],
  ) {
    super(message);
    this.name = 'PairingError';
    this.outstandingGates = Object.freeze([...outstandingGates]);
  }
}

export interface RuntimeIdentity {
  readonly installation: string;
  readonly environment: string;
  readonly thread: string;
  readonly generation: number;
}

export interface RuntimeAttestationPayload {
  readonly storeId: string;
  readonly authorityEpoch: number;
  readonly identity: RuntimeIdentity;
  readonly adapterVersion: string;
  readonly identitySource: RuntimeIdentitySource;
  readonly proofKind: ProofKind;
  readonly nonce: string;
  readonly attestedAt: number;
}

export interface SignedRuntimeAttestation extends RuntimeAttestationPayload {
  readonly signature: string;
}

export interface BrowserIsolationChecks {
  readonly canaryBlocked: boolean;
  readonly credentialsIsolated: boolean;
  readonly pageToolsIsolated: boolean;
  readonly localFilesIsolated: boolean;
}

export interface BrowserIsolationPayload {
  readonly surface: BrowserSurface;
  readonly proofKind: ProofKind;
  readonly installation: string;
  readonly environment: string;
  readonly adapterVersion: string;
  readonly browserVersion: string;
  readonly canaryId: string;
  readonly outcome: BrowserIsolationOutcome;
  readonly checks: BrowserIsolationChecks;
  readonly testedAt: number;
  readonly expiresAt: number;
  readonly verifierId: string;
}

export interface SignedBrowserIsolationEvidence extends BrowserIsolationPayload {
  readonly signature: string;
}

export interface BrowserIsolationBundle {
  readonly integrated: SignedBrowserIsolationEvidence;
  readonly separate: SignedBrowserIsolationEvidence;
}

export interface OperatorConsentPayload {
  readonly consentId: string;
  readonly operatorId: string;
  readonly challengeId: string;
  readonly challengeNonce: string;
  readonly storeId: string;
  readonly authorityEpoch: number;
  readonly identity: RuntimeIdentity;
  readonly adapterVersion: string;
  readonly accessClass: AccessClass;
  readonly allowedActions: readonly SelectionAction[];
  readonly isolationEvidenceDigest: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
}

export interface SignedOperatorConsent extends OperatorConsentPayload {
  readonly signature: string;
}

export interface SessionProofPayload {
  readonly pairingId: string;
  readonly storeId: string;
  readonly authorityEpoch: number;
  readonly identity: RuntimeIdentity;
  readonly adapterVersion: string;
  readonly identitySource: RuntimeIdentitySource;
  readonly proofKind: ProofKind;
  readonly action: string;
  readonly requestNonce: string;
  readonly attestedAt: number;
}

export interface SignedSessionProof extends SessionProofPayload {
  readonly signature: string;
}

export interface PairingChallenge {
  readonly challengeId: string;
  readonly nonce: string;
  readonly storeId: string;
  readonly authorityEpoch: number;
  readonly identity: RuntimeIdentity;
  readonly adapterVersion: string;
  readonly proofKind: ProofKind;
  readonly issuedAt: number;
  readonly expiresAt: number;
}

export interface ConfirmPairingRequest {
  readonly challengeId: string;
  readonly isolation: BrowserIsolationBundle;
  readonly consent: SignedOperatorConsent;
}

export interface VerifiedPairing {
  readonly pairingId: string;
  readonly storeId: string;
  readonly authorityEpoch: number;
  readonly identity: RuntimeIdentity;
  readonly adapterVersion: string;
  readonly operatorId: string;
  readonly scope: 'selection-only';
  readonly allowedActions: readonly SelectionAction[];
  readonly accessClass: AccessClass;
  readonly proofStatus: 'synthetic-only' | 'live-verified';
  readonly liveAccessPermitted: boolean;
  readonly isolationEvidenceDigest: string;
  readonly recordedVersions: Readonly<{
    adapterVersion: string;
    integratedBrowserVersion: string;
    separateBrowserVersion: string;
  }>;
  readonly outstandingLiveGates: readonly string[];
  readonly issuedAt: number;
  readonly expiresAt: number;
}

export interface VerifyCallRequest {
  readonly pairingId: string;
  readonly action: string;
  readonly requestedDataClass: AccessClass;
  readonly runtimeProof: SignedSessionProof;
  readonly toolArguments?: Readonly<Record<string, unknown>>;
}

export interface VerifiedCall {
  readonly pairingId: string;
  readonly storeId: string;
  readonly authorityEpoch: number;
  readonly identity: RuntimeIdentity;
  readonly action: SelectionAction;
  readonly scope: 'selection-only';
  readonly accessClass: AccessClass;
  readonly proofStatus: 'synthetic-only' | 'live-verified';
  readonly liveAccessPermitted: boolean;
  readonly operatorId: string;
  readonly verifiedAt: number;
  readonly expiresAt: number;
}

export interface S1GateAssessment {
  readonly liveAccessSupported: boolean;
  readonly liveAccessPermitted: boolean;
  readonly syntheticProofReady: boolean;
  readonly proofStatus: 'synthetic-only' | 'live-verified' | 'blocked';
  readonly outstandingGates: readonly string[];
  readonly checks: Readonly<{
    trustedRuntimeIdentity: boolean;
    liveRuntimeSupport: boolean;
    integratedBrowserIsolated: boolean;
    separateBrowserIsolated: boolean;
    liveBrowserEvidence: boolean;
  }>;
  readonly recordedVersions: Readonly<{
    adapterVersion: string | null;
    integratedBrowserVersion: string | null;
    separateBrowserVersion: string | null;
  }>;
}

export interface PairingVerifierOptions {
  readonly storeId: string;
  readonly authorityEpoch?: number;
  readonly now?: () => number;
  readonly challengeLifetimeMs?: number;
  readonly maxPairingLifetimeMs?: number;
  readonly maxAttestationAgeMs?: number;
  readonly maxEvidenceLifetimeMs?: number;
  // Fail-closed default: live private access remains disabled until deployed S1
  // runtime caller verification and integrated+separate browser isolation pass.
  readonly liveAccessSupported?: boolean;
}

const DEFAULT_CHALLENGE_LIFETIME_MS = 30_000;
const DEFAULT_MAX_PAIRING_LIFETIME_MS = 300_000;
const DEFAULT_MAX_ATTESTATION_AGE_MS = 30_000;
const DEFAULT_MAX_EVIDENCE_LIFETIME_MS = 3_600_000;

const ALLOWED_ACTION_SET: ReadonlySet<string> = new Set(SELECTION_ONLY_ACTIONS);

const FORBIDDEN_TOOL_ARG_KEYS: ReadonlySet<string> = new Set([
  'installation',
  'environment',
  'thread',
  'generation',
  'operatorId',
  'authorityEpoch',
  'storeId',
  'pairingId',
  'accessClass',
  'liveAccess',
  'operatorPresence',
  'bypassIsolation',
  'identitySource',
]);

const SYNTHETIC_OUTSTANDING_LIVE_GATES = Object.freeze([
  'deployed-runtime-identity-unproven',
  'live-integrated-browser-isolation-unproven',
  'live-separate-browser-isolation-unproven',
  'live-revocation-transport-unproven',
]);

const IDENTITY_KEYS = new Set(['installation', 'environment', 'thread', 'generation']);
const ATTESTATION_KEYS = new Set([
  'storeId', 'authorityEpoch', 'identity', 'adapterVersion', 'identitySource',
  'proofKind', 'nonce', 'attestedAt', 'signature',
]);
const CHECKS_KEYS = new Set([
  'canaryBlocked', 'credentialsIsolated', 'pageToolsIsolated', 'localFilesIsolated',
]);
const ISOLATION_KEYS = new Set([
  'surface', 'proofKind', 'installation', 'environment', 'adapterVersion',
  'browserVersion', 'canaryId', 'outcome', 'checks', 'testedAt', 'expiresAt',
  'verifierId', 'signature',
]);
const BUNDLE_KEYS = new Set(['integrated', 'separate']);
const CONSENT_KEYS = new Set([
  'consentId', 'operatorId', 'challengeId', 'challengeNonce', 'storeId',
  'authorityEpoch', 'identity', 'adapterVersion', 'accessClass', 'allowedActions',
  'isolationEvidenceDigest', 'issuedAt', 'expiresAt', 'signature',
]);
const CONFIRM_KEYS = new Set(['challengeId', 'isolation', 'consent']);
const SESSION_PROOF_KEYS = new Set([
  'pairingId', 'storeId', 'authorityEpoch', 'identity', 'adapterVersion',
  'identitySource', 'proofKind', 'action', 'requestNonce', 'attestedAt', 'signature',
]);
const VERIFY_CALL_KEYS = new Set([
  'pairingId', 'action', 'requestedDataClass', 'runtimeProof', 'toolArguments',
]);

function expectPlainObject(value: unknown, allowedKeys: ReadonlySet<string>, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new PairingError('invalid-input', `Invalid ${label}`);
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw new PairingError('invalid-input', `Invalid ${label}`);
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!allowedKeys.has(key)) {
      throw new PairingError('invalid-input', `Unexpected field in ${label}: ${key}`);
    }
  }
  return record;
}

function checkId(value: unknown, label: string): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 256 ||
    value.trim() !== value ||
    /[\u0000-\u001f\u007f]/.test(value) ||
    Buffer.from(value, 'utf8').toString('utf8') !== value
  ) {
    throw new PairingError('invalid-input', `Invalid ${label}`);
  }
  return value;
}

function checkPositiveInt(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new PairingError('invalid-input', `Invalid ${label}`);
  }
  return value;
}

function checkTimestamp(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new PairingError('invalid-input', `Invalid ${label}`);
  }
  return value;
}

function checkProofKind(value: unknown, label: string): ProofKind {
  if (value !== 'synthetic' && value !== 'live') {
    throw new PairingError('invalid-input', `Invalid ${label}`);
  }
  return value;
}

function checkSurface(value: unknown, label: string): BrowserSurface {
  if (value !== 'integrated' && value !== 'separate') {
    throw new PairingError('invalid-input', `Invalid ${label}`);
  }
  return value;
}

function checkOutcome(value: unknown, label: string): BrowserIsolationOutcome {
  if (value !== 'isolated' && value !== 'bypassed' && value !== 'untested' && value !== 'failed') {
    throw new PairingError('invalid-input', `Invalid ${label}`);
  }
  return value;
}

function checkIdentitySource(value: unknown): RuntimeIdentitySource {
  if (
    value !== 'trusted-runtime' &&
    value !== 'tool-argument' &&
    value !== 'session-flag' &&
    value !== 'env-var' &&
    value !== 'prompt-text' &&
    value !== 'unverified'
  ) {
    throw new PairingError('untrusted-identity-source', 'Unknown runtime identity source');
  }
  return value;
}

function parseIdentity(value: unknown): RuntimeIdentity {
  const raw = expectPlainObject(value, IDENTITY_KEYS, 'identity');
  return Object.freeze({
    installation: checkId(raw.installation, 'installation'),
    environment: checkId(raw.environment, 'environment'),
    thread: checkId(raw.thread, 'thread'),
    generation: checkPositiveInt(raw.generation, 'generation'),
  });
}

function parseChecks(value: unknown): BrowserIsolationChecks {
  const raw = expectPlainObject(value, CHECKS_KEYS, 'browser isolation checks');
  if (
    typeof raw.canaryBlocked !== 'boolean' ||
    typeof raw.credentialsIsolated !== 'boolean' ||
    typeof raw.pageToolsIsolated !== 'boolean' ||
    typeof raw.localFilesIsolated !== 'boolean'
  ) {
    throw new PairingError('invalid-input', 'Invalid browser isolation checks');
  }
  return Object.freeze({
    canaryBlocked: raw.canaryBlocked,
    credentialsIsolated: raw.credentialsIsolated,
    pageToolsIsolated: raw.pageToolsIsolated,
    localFilesIsolated: raw.localFilesIsolated,
  });
}

function parseAllowedActions(value: unknown): readonly SelectionAction[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 32) {
    throw new PairingError('invalid-input', 'Allowed actions must be a non-empty selection-only list');
  }
  const seen = new Set<string>();
  const actions: SelectionAction[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || !item) {
      throw new PairingError('invalid-input', 'Invalid action in allowedActions');
    }
    if (!ALLOWED_ACTION_SET.has(item)) {
      throw new PairingError('forbidden-action', `Action outside selection-only scope: ${item}`);
    }
    if (seen.has(item)) {
      throw new PairingError('invalid-input', `Duplicate action in allowedActions: ${item}`);
    }
    seen.add(item);
    actions.push(item as SelectionAction);
  }
  return Object.freeze(actions);
}

function checkEd25519PublicKey(key: KeyObject, label: string): KeyObject {
  if (!key || typeof key !== 'object' || key.type !== 'public' || key.asymmetricKeyType !== 'ed25519') {
    throw new PairingError('invalid-input', `Expected Ed25519 public key for ${label}`);
  }
  return key;
}

function checkSignatureString(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value || value.length > 128) {
    throw new PairingError('invalid-signature', `Invalid ${label} signature encoding`);
  }
  return value;
}

function verifyEd25519(payload: Buffer, signatureB64: string, key: KeyObject): boolean {
  try {
    const signature = Buffer.from(signatureB64, 'base64');
    if (signature.length !== 64 || signature.toString('base64') !== signatureB64) {
      return false;
    }
    return verify(null, payload, key, signature);
  } catch {
    return false;
  }
}

function equalDigestHex(actual: string, expected: string): boolean {
  if (!/^[a-f0-9]{64}$/.test(actual) || !/^[a-f0-9]{64}$/.test(expected)) return false;
  return timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(expected, 'hex'));
}

function threadKey(identity: RuntimeIdentity): string {
  return JSON.stringify([identity.installation, identity.environment, identity.thread]);
}

function identitiesEqual(a: RuntimeIdentity, b: RuntimeIdentity): boolean {
  return (
    a.installation === b.installation &&
    a.environment === b.environment &&
    a.thread === b.thread &&
    a.generation === b.generation
  );
}

export function canonicalRuntimeAttestation(payload: RuntimeAttestationPayload): Buffer {
  return Buffer.from(JSON.stringify([
    'ledger-v2:s1:runtime-attestation:v1',
    payload.storeId,
    payload.authorityEpoch,
    payload.identity.installation,
    payload.identity.environment,
    payload.identity.thread,
    payload.identity.generation,
    payload.adapterVersion,
    payload.identitySource,
    payload.proofKind,
    payload.nonce,
    payload.attestedAt,
  ]), 'utf8');
}

export function canonicalBrowserIsolationEvidence(payload: BrowserIsolationPayload): Buffer {
  return Buffer.from(JSON.stringify([
    'ledger-v2:s1:browser-isolation:v1',
    payload.surface,
    payload.proofKind,
    payload.installation,
    payload.environment,
    payload.adapterVersion,
    payload.browserVersion,
    payload.canaryId,
    payload.outcome,
    payload.checks.canaryBlocked,
    payload.checks.credentialsIsolated,
    payload.checks.pageToolsIsolated,
    payload.checks.localFilesIsolated,
    payload.testedAt,
    payload.expiresAt,
    payload.verifierId,
  ]), 'utf8');
}

export function digestBrowserIsolationEvidence(bundle: BrowserIsolationBundle): string {
  const integrated = canonicalBrowserIsolationEvidence(bundle.integrated).toString('utf8');
  const separate = canonicalBrowserIsolationEvidence(bundle.separate).toString('utf8');
  return createHash('sha256')
    .update(JSON.stringify([
      'ledger-v2:s1:browser-isolation-bundle:v1',
      integrated,
      bundle.integrated.signature,
      separate,
      bundle.separate.signature,
    ]))
    .digest('hex');
}

export function canonicalOperatorConsent(payload: OperatorConsentPayload): Buffer {
  return Buffer.from(JSON.stringify([
    'ledger-v2:s1:operator-consent:v1',
    payload.consentId,
    payload.operatorId,
    payload.challengeId,
    payload.challengeNonce,
    payload.storeId,
    payload.authorityEpoch,
    payload.identity.installation,
    payload.identity.environment,
    payload.identity.thread,
    payload.identity.generation,
    payload.adapterVersion,
    payload.accessClass,
    [...payload.allowedActions],
    payload.isolationEvidenceDigest,
    payload.issuedAt,
    payload.expiresAt,
  ]), 'utf8');
}

export function canonicalSessionProof(payload: SessionProofPayload): Buffer {
  return Buffer.from(JSON.stringify([
    'ledger-v2:s1:session-proof:v1',
    payload.pairingId,
    payload.storeId,
    payload.authorityEpoch,
    payload.identity.installation,
    payload.identity.environment,
    payload.identity.thread,
    payload.identity.generation,
    payload.adapterVersion,
    payload.identitySource,
    payload.proofKind,
    payload.action,
    payload.requestNonce,
    payload.attestedAt,
  ]), 'utf8');
}

interface PendingChallengeRecord extends PairingChallenge {
  readonly threadKey: string;
}

interface ActivePairingRecord {
  readonly snapshot: VerifiedPairing;
  readonly threadKey: string;
  readonly verifierIds: readonly [string, string];
  readonly closeListeners: Set<() => void>;
}

// Fail-closed S1 planning session pairing verifier.
// Binds one-use operator consent to cryptographically verified runtime identity,
// monotonic session generation, and integrated + separate browser isolation evidence,
// while strictly distinguishing synthetic proof from unsupported live access.
export class PlanningPairingVerifier {
  readonly storeId: string;
  readonly liveAccessSupported: boolean;
  private _authorityEpoch: number;
  private readonly now: () => number;
  private readonly challengeLifetimeMs: number;
  private readonly maxPairingLifetimeMs: number;
  private readonly maxAttestationAgeMs: number;
  private readonly maxEvidenceLifetimeMs: number;

  private readonly installations = new Map<string, KeyObject>();
  private readonly operators = new Map<string, KeyObject>();
  private readonly evidenceVerifiers = new Map<string, KeyObject>();

  private readonly isolationChanges = new Map<string, {
    at: number;
    versions?: Readonly<Record<BrowserSurface, string>>;
  }>();
  private readonly highWaterGenerations = new Map<string, number>();
  private readonly pendingByChallengeId = new Map<string, PendingChallengeRecord>();
  private readonly pendingByThread = new Map<string, string>();
  private readonly activeByPairingId = new Map<string, ActivePairingRecord>();
  private readonly activeByThread = new Map<string, string>();

  private readonly usedAttestationNonces = new Set<string>();
  private readonly usedConsentIds = new Set<string>();
  private readonly usedProofNonces = new Set<string>();

  constructor(options: PairingVerifierOptions) {
    this.storeId = checkId(options.storeId, 'storeId');
    this._authorityEpoch = options.authorityEpoch === undefined
      ? 1
      : checkPositiveInt(options.authorityEpoch, 'authorityEpoch');
    this.now = options.now ?? Date.now;
    this.challengeLifetimeMs = options.challengeLifetimeMs === undefined
      ? DEFAULT_CHALLENGE_LIFETIME_MS
      : checkPositiveInt(options.challengeLifetimeMs, 'challengeLifetimeMs');
    this.maxPairingLifetimeMs = options.maxPairingLifetimeMs === undefined
      ? DEFAULT_MAX_PAIRING_LIFETIME_MS
      : checkPositiveInt(options.maxPairingLifetimeMs, 'maxPairingLifetimeMs');
    this.maxAttestationAgeMs = options.maxAttestationAgeMs === undefined
      ? DEFAULT_MAX_ATTESTATION_AGE_MS
      : checkPositiveInt(options.maxAttestationAgeMs, 'maxAttestationAgeMs');
    this.maxEvidenceLifetimeMs = options.maxEvidenceLifetimeMs === undefined
      ? DEFAULT_MAX_EVIDENCE_LIFETIME_MS
      : checkPositiveInt(options.maxEvidenceLifetimeMs, 'maxEvidenceLifetimeMs');
    this.liveAccessSupported = options.liveAccessSupported === true;
  }

  get authorityEpoch(): number {
    return this._authorityEpoch;
  }

  private currentNow(): number {
    return checkTimestamp(this.now(), 'clock timestamp');
  }

  private detachPairing(record: ActivePairingRecord): (() => void)[] {
    this.activeByPairingId.delete(record.snapshot.pairingId);
    if (this.activeByThread.get(record.threadKey) === record.snapshot.pairingId) {
      this.activeByThread.delete(record.threadKey);
    }
    const listeners = [...record.closeListeners];
    record.closeListeners.clear();
    return listeners;
  }

  private terminatePairing(...records: ActivePairingRecord[]): void {
    // Detach the whole affected set before a close callback can re-enter.
    for (const listener of records.flatMap(record => this.detachPairing(record))) {
      try {
        listener();
      } catch {
        // Closing one stream must never prevent closing remaining streams.
      }
    }
  }

  private clearPendingForThread(key: string): void {
    const existingId = this.pendingByThread.get(key);
    if (existingId !== undefined) {
      this.pendingByChallengeId.delete(existingId);
      this.pendingByThread.delete(key);
    }
  }

  private invalidateThread(key: string): void {
    this.clearPendingForThread(key);
    const activeId = this.activeByThread.get(key);
    if (activeId !== undefined) {
      const record = this.activeByPairingId.get(activeId);
      if (record) this.terminatePairing(record);
    }
  }

  sweepExpired(): void {
    const now = this.currentNow();
    for (const [id, pending] of this.pendingByChallengeId) {
      if (pending.expiresAt <= now) {
        this.pendingByChallengeId.delete(id);
        if (this.pendingByThread.get(pending.threadKey) === id) {
          this.pendingByThread.delete(pending.threadKey);
        }
      }
    }
    const expired: ActivePairingRecord[] = [];
    for (const record of this.activeByPairingId.values()) {
      if (record.snapshot.expiresAt <= now) expired.push(record);
    }
    this.terminatePairing(...expired);
  }

  enrollInstallation(installation: string, publicKey: KeyObject): void {
    const id = checkId(installation, 'installation');
    const key = checkEd25519PublicKey(publicKey, 'installation');
    if (this.installations.has(id)) {
      this.revokeInstallation(id);
    }
    this.installations.set(id, key);
  }

  revokeInstallation(installation: string): boolean {
    const id = checkId(installation, 'installation');
    const existed = this.installations.delete(id);
    for (const pending of [...this.pendingByChallengeId.values()]) {
      if (pending.identity.installation === id) this.clearPendingForThread(pending.threadKey);
    }
    this.terminatePairing(...[...this.activeByPairingId.values()].filter(record =>
      record.snapshot.identity.installation === id));
    return existed;
  }

  enrollOperator(operatorId: string, publicKey: KeyObject): void {
    const id = checkId(operatorId, 'operatorId');
    const key = checkEd25519PublicKey(publicKey, 'operator');
    if (this.operators.has(id)) {
      this.revokeOperator(id);
    }
    this.operators.set(id, key);
  }

  revokeOperator(operatorId: string): boolean {
    const id = checkId(operatorId, 'operatorId');
    const existed = this.operators.delete(id);
    this.terminatePairing(...[...this.activeByPairingId.values()].filter(record =>
      record.snapshot.operatorId === id));
    return existed;
  }

  enrollEvidenceVerifier(verifierId: string, publicKey: KeyObject): void {
    const id = checkId(verifierId, 'verifierId');
    const key = checkEd25519PublicKey(publicKey, 'evidence verifier');
    if (this.evidenceVerifiers.has(id)) {
      this.revokeEvidenceVerifier(id);
    }
    this.evidenceVerifiers.set(id, key);
  }

  revokeEvidenceVerifier(verifierId: string): boolean {
    const id = checkId(verifierId, 'verifierId');
    const existed = this.evidenceVerifiers.delete(id);
    this.terminatePairing(...[...this.activeByPairingId.values()].filter(record =>
      record.verifierIds[0] === id || record.verifierIds[1] === id));
    return existed;
  }

  // Trusted harness notification on a permission or browser change.
  // Both surfaces must be re-tested, even if only one version changed.
  invalidateIsolation(installation: string, environment: string,
    versions?: Readonly<Record<BrowserSurface, string>>): number {
    const inst = checkId(installation, 'installation');
    const env = checkId(environment, 'environment');
    const key = JSON.stringify([inst, env]);
    const previous = this.isolationChanges.get(key);
    this.isolationChanges.set(key, {
      at: Math.max(this.currentNow(), previous?.at ?? 0),
      versions: versions === undefined ? previous?.versions : {
        integrated: checkId(versions.integrated, 'integrated browser version'),
        separate: checkId(versions.separate, 'separate browser version'),
      },
    });
    const affected = (identity: RuntimeIdentity) =>
      identity.installation === inst && identity.environment === env;
    for (const pending of this.pendingByChallengeId.values()) {
      if (affected(pending.identity)) this.clearPendingForThread(pending.threadKey);
    }
    const revoked = [...this.activeByPairingId.values()].filter(r => affected(r.snapshot.identity));
    this.terminatePairing(...revoked);
    return revoked.length;
  }

  revokePairing(pairingId: string): boolean {
    this.sweepExpired();
    const id = checkId(pairingId, 'pairingId');
    const record = this.activeByPairingId.get(id);
    if (!record) return false;
    this.terminatePairing(record);
    return true;
  }

  resetAuthority(): number {
    this._authorityEpoch += 1;
    this.pendingByChallengeId.clear();
    this.pendingByThread.clear();
    this.highWaterGenerations.clear();
    this.terminatePairing(...this.activeByPairingId.values());
    return this._authorityEpoch;
  }

  getPairing(pairingId: string): VerifiedPairing | undefined {
    this.sweepExpired();
    const id = checkId(pairingId, 'pairingId');
    return this.activeByPairingId.get(id)?.snapshot;
  }

  onRevoke(pairingId: string, listener: () => void): () => void {
    this.sweepExpired();
    const id = checkId(pairingId, 'pairingId');
    if (typeof listener !== 'function') {
      throw new PairingError('invalid-input', 'Invalid revocation listener');
    }
    const record = this.activeByPairingId.get(id);
    if (!record) {
      throw new PairingError('pairing-unavailable', 'Pairing is not active');
    }
    record.closeListeners.add(listener);
    return () => {
      record.closeListeners.delete(listener);
    };
  }

  private parseAndVerifyAttestation(input: unknown, now: number): SignedRuntimeAttestation {
    const raw = expectPlainObject(input, ATTESTATION_KEYS, 'runtime attestation');
    const storeId = checkId(raw.storeId, 'storeId');
    const authorityEpoch = checkPositiveInt(raw.authorityEpoch, 'authorityEpoch');
    const identity = parseIdentity(raw.identity);
    const adapterVersion = checkId(raw.adapterVersion, 'adapterVersion');
    const identitySource = checkIdentitySource(raw.identitySource);
    const proofKind = checkProofKind(raw.proofKind, 'proofKind');
    const nonce = checkId(raw.nonce, 'nonce');
    const attestedAt = checkTimestamp(raw.attestedAt, 'attestedAt');
    const signature = checkSignatureString(raw.signature, 'runtime attestation');

    if (identitySource !== 'trusted-runtime') {
      throw new PairingError(
        'untrusted-identity-source',
        `Runtime identity must come from trusted-runtime, not ${identitySource}`,
        ['deployed-runtime-identity-unproven'],
      );
    }
    if (storeId !== this.storeId || authorityEpoch !== this._authorityEpoch) {
      throw new PairingError('consent-mismatch', 'Runtime attestation store or authority epoch mismatch');
    }
    if (attestedAt > now || now - attestedAt > this.maxAttestationAgeMs) {
      throw new PairingError('expired', 'Runtime attestation timestamp is stale or future-dated');
    }

    const key = this.installations.get(identity.installation);
    if (!key) {
      throw new PairingError('unknown-key', 'Installation is not enrolled');
    }
    const parsed: SignedRuntimeAttestation = Object.freeze({
      storeId,
      authorityEpoch,
      identity,
      adapterVersion,
      identitySource,
      proofKind,
      nonce,
      attestedAt,
      signature,
    });
    if (!verifyEd25519(canonicalRuntimeAttestation(parsed), signature, key)) {
      throw new PairingError('invalid-signature', 'Runtime attestation signature verification failed');
    }
    return parsed;
  }

  private parseAndVerifyIsolationEvidence(
    input: unknown,
    expectedSurface: BrowserSurface,
    expectedIdentity: RuntimeIdentity,
    expectedAdapterVersion: string,
    now: number,
  ): SignedBrowserIsolationEvidence {
    const raw = expectPlainObject(input, ISOLATION_KEYS, `${expectedSurface} browser isolation evidence`);
    const surface = checkSurface(raw.surface, 'surface');
    const proofKind = checkProofKind(raw.proofKind, 'evidence proofKind');
    const installation = checkId(raw.installation, 'evidence installation');
    const environment = checkId(raw.environment, 'evidence environment');
    const adapterVersion = checkId(raw.adapterVersion, 'evidence adapterVersion');
    const browserVersion = checkId(raw.browserVersion, 'browserVersion');
    const canaryId = checkId(raw.canaryId, 'canaryId');
    const outcome = checkOutcome(raw.outcome, 'outcome');
    const checks = parseChecks(raw.checks);
    const testedAt = checkTimestamp(raw.testedAt, 'testedAt');
    const expiresAt = checkTimestamp(raw.expiresAt, 'expiresAt');
    const verifierId = checkId(raw.verifierId, 'verifierId');
    const signature = checkSignatureString(raw.signature, `${expectedSurface} isolation evidence`);

    const gateName = expectedSurface === 'integrated'
      ? 'integrated-browser-isolation-unproven'
      : 'separate-browser-isolation-unproven';

    if (surface !== expectedSurface) {
      throw new PairingError(
        'isolation-unproven',
        `Expected ${expectedSurface} browser isolation evidence, got ${surface}`,
        [gateName],
      );
    }

    const key = this.evidenceVerifiers.get(verifierId);
    if (!key) {
      throw new PairingError('unknown-key', 'Browser isolation evidence verifier is not enrolled', [gateName]);
    }

    const parsed: SignedBrowserIsolationEvidence = Object.freeze({
      surface,
      proofKind,
      installation,
      environment,
      adapterVersion,
      browserVersion,
      canaryId,
      outcome,
      checks,
      testedAt,
      expiresAt,
      verifierId,
      signature,
    });

    if (!verifyEd25519(canonicalBrowserIsolationEvidence(parsed), signature, key)) {
      throw new PairingError('invalid-signature', `${expectedSurface} browser isolation signature failed`, [gateName]);
    }
    if (
      installation !== expectedIdentity.installation ||
      environment !== expectedIdentity.environment ||
      adapterVersion !== expectedAdapterVersion
    ) {
      throw new PairingError(
        'isolation-unproven',
        `${expectedSurface} browser isolation evidence does not match installation, environment or adapterVersion`,
        [gateName],
      );
    }
    const change = this.isolationChanges.get(JSON.stringify([installation, environment]));
    if (change && (testedAt <= change.at || (change.versions && change.versions[surface] !== browserVersion))) {
      throw new PairingError('isolation-unproven', 'Browser isolation requires a fresh test for the current version', [gateName]);
    }
    if (testedAt > now || expiresAt <= now || expiresAt <= testedAt || expiresAt - testedAt > this.maxEvidenceLifetimeMs) {
      throw new PairingError('expired', `${expectedSurface} browser isolation evidence is stale or invalid`, [gateName]);
    }
    if (
      outcome !== 'isolated' ||
      !checks.canaryBlocked ||
      !checks.credentialsIsolated ||
      !checks.pageToolsIsolated ||
      !checks.localFilesIsolated
    ) {
      throw new PairingError(
        'isolation-unproven',
        `${expectedSurface} browser isolation failed (${outcome})`,
        [gateName],
      );
    }
    return parsed;
  }

  private parseAndVerifyIsolationBundle(
    input: unknown,
    expectedIdentity: RuntimeIdentity,
    expectedAdapterVersion: string,
    now: number,
  ): BrowserIsolationBundle {
    const raw = expectPlainObject(input, BUNDLE_KEYS, 'browser isolation bundle');
    const integrated = this.parseAndVerifyIsolationEvidence(
      raw.integrated, 'integrated', expectedIdentity, expectedAdapterVersion, now,
    );
    const separate = this.parseAndVerifyIsolationEvidence(
      raw.separate, 'separate', expectedIdentity, expectedAdapterVersion, now,
    );
    return Object.freeze({ integrated, separate });
  }

  requestChallenge(attestationInput: SignedRuntimeAttestation): PairingChallenge {
    this.sweepExpired();
    const now = this.currentNow();
    const attestation = this.parseAndVerifyAttestation(attestationInput, now);

    if (this.usedAttestationNonces.has(attestation.nonce)) {
      throw new PairingError('proof-replayed', 'Runtime attestation nonce already consumed');
    }
    if (attestation.proofKind === 'live' && !this.liveAccessSupported) {
      throw new PairingError(
        'unsupported-live-access',
        'Live private planning pairing is unsupported on this verifier',
        ['deployed-runtime-identity-unproven', 'live-access-disabled'],
      );
    }

    const key = threadKey(attestation.identity);
    const currentGen = this.highWaterGenerations.get(key) ?? 0;
    if (attestation.identity.generation < currentGen) {
      throw new PairingError('stale-generation', 'Runtime session generation has been superseded');
    }
    if (attestation.identity.generation === currentGen && this.activeByThread.has(key)) {
      throw new PairingError('challenge-unavailable', 'Active pairing already exists for this generation');
    }

    this.usedAttestationNonces.add(attestation.nonce);

    if (attestation.identity.generation > currentGen) {
      this.highWaterGenerations.set(key, attestation.identity.generation);
      this.invalidateThread(key);
    } else {
      this.clearPendingForThread(key);
    }

    const challenge: PendingChallengeRecord = Object.freeze({
      challengeId: randomUUID(),
      nonce: randomBytes(32).toString('hex'),
      storeId: this.storeId,
      authorityEpoch: this._authorityEpoch,
      identity: attestation.identity,
      adapterVersion: attestation.adapterVersion,
      proofKind: attestation.proofKind,
      issuedAt: now,
      expiresAt: now + this.challengeLifetimeMs,
      threadKey: key,
    });
    this.pendingByChallengeId.set(challenge.challengeId, challenge);
    this.pendingByThread.set(key, challenge.challengeId);

    return Object.freeze({
      challengeId: challenge.challengeId,
      nonce: challenge.nonce,
      storeId: challenge.storeId,
      authorityEpoch: challenge.authorityEpoch,
      identity: challenge.identity,
      adapterVersion: challenge.adapterVersion,
      proofKind: challenge.proofKind,
      issuedAt: challenge.issuedAt,
      expiresAt: challenge.expiresAt,
    });
  }

  confirmPairing(requestInput: ConfirmPairingRequest): VerifiedPairing {
    this.sweepExpired();
    const now = this.currentNow();
    const rawRequest = expectPlainObject(requestInput, CONFIRM_KEYS, 'confirm pairing request');
    const challengeId = checkId(rawRequest.challengeId, 'challengeId');

    const rawConsent = expectPlainObject(rawRequest.consent, CONSENT_KEYS, 'operator consent');
    const consentId = checkId(rawConsent.consentId, 'consentId');
    if (this.usedConsentIds.has(consentId)) {
      throw new PairingError('consent-replayed', 'One-use operator consent has already been consumed');
    }

    const operatorId = checkId(rawConsent.operatorId, 'operatorId');
    const consentChallengeId = checkId(rawConsent.challengeId, 'consent challengeId');
    const challengeNonce = checkId(rawConsent.challengeNonce, 'challengeNonce');
    const storeId = checkId(rawConsent.storeId, 'consent storeId');
    const authorityEpoch = checkPositiveInt(rawConsent.authorityEpoch, 'consent authorityEpoch');
    const identity = parseIdentity(rawConsent.identity);
    const adapterVersion = checkId(rawConsent.adapterVersion, 'consent adapterVersion');
    const accessClass = checkProofKind(rawConsent.accessClass, 'accessClass');
    const allowedActions = parseAllowedActions(rawConsent.allowedActions);
    const isolationEvidenceDigest = checkId(rawConsent.isolationEvidenceDigest, 'isolationEvidenceDigest');
    if (!/^[a-f0-9]{64}$/.test(isolationEvidenceDigest)) {
      throw new PairingError('invalid-input', 'Expected SHA-256 hex isolationEvidenceDigest');
    }
    const issuedAt = checkTimestamp(rawConsent.issuedAt, 'consent issuedAt');
    const expiresAt = checkTimestamp(rawConsent.expiresAt, 'consent expiresAt');
    const signature = checkSignatureString(rawConsent.signature, 'operator consent');

    const operatorKey = this.operators.get(operatorId);
    if (!operatorKey) {
      throw new PairingError('unknown-key', 'Operator key is not enrolled');
    }

    const consent: SignedOperatorConsent = Object.freeze({
      consentId,
      operatorId,
      challengeId: consentChallengeId,
      challengeNonce,
      storeId,
      authorityEpoch,
      identity,
      adapterVersion,
      accessClass,
      allowedActions,
      isolationEvidenceDigest,
      issuedAt,
      expiresAt,
      signature,
    });

    if (!verifyEd25519(canonicalOperatorConsent(consent), signature, operatorKey)) {
      throw new PairingError('invalid-signature', 'Operator consent signature verification failed');
    }

    if (storeId !== this.storeId || authorityEpoch !== this._authorityEpoch) {
      throw new PairingError('consent-mismatch', 'Operator consent store or authority epoch mismatch');
    }

    const pending = this.pendingByChallengeId.get(challengeId);
    if (!pending || pending.expiresAt <= now) {
      throw new PairingError('challenge-unavailable', 'Pairing challenge is missing, expired or already consumed');
    }

    const currentGen = this.highWaterGenerations.get(pending.threadKey) ?? 0;
    if (pending.identity.generation !== currentGen) {
      this.clearPendingForThread(pending.threadKey);
      throw new PairingError('stale-generation', 'Pairing challenge generation has been superseded');
    }

    if (
      consent.challengeId !== pending.challengeId ||
      consent.challengeNonce !== pending.nonce ||
      !identitiesEqual(consent.identity, pending.identity) ||
      consent.adapterVersion !== pending.adapterVersion
    ) {
      throw new PairingError('consent-mismatch', 'Operator consent does not match challenge identity or binding');
    }

    if (
      consent.issuedAt > now ||
      consent.issuedAt < pending.issuedAt ||
      consent.expiresAt <= now ||
      consent.expiresAt <= consent.issuedAt ||
      consent.expiresAt - consent.issuedAt > this.maxPairingLifetimeMs ||
      consent.expiresAt > now + this.maxPairingLifetimeMs
    ) {
      throw new PairingError('expired', 'Operator consent validity window is expired or exceeds pairing limit');
    }

    const isolation = this.parseAndVerifyIsolationBundle(
      rawRequest.isolation,
      pending.identity,
      pending.adapterVersion,
      now,
    );

    const computedDigest = digestBrowserIsolationEvidence(isolation);
    if (!equalDigestHex(computedDigest, consent.isolationEvidenceDigest)) {
      throw new PairingError(
        'consent-mismatch',
        'Operator consent isolationEvidenceDigest does not match integrated and separate browser evidence',
      );
    }

    if (consent.accessClass === 'live') {
      const liveGates: string[] = [];
      if (!this.liveAccessSupported) liveGates.push('live-access-disabled');
      if (pending.proofKind !== 'live') liveGates.push('deployed-runtime-identity-unproven');
      if (isolation.integrated.proofKind !== 'live') liveGates.push('live-integrated-browser-isolation-unproven');
      if (isolation.separate.proofKind !== 'live') liveGates.push('live-separate-browser-isolation-unproven');
      if (
        pending.proofKind !== 'live' ||
        isolation.integrated.proofKind !== 'live' ||
        isolation.separate.proofKind !== 'live'
      ) {
        throw new PairingError(
          'synthetic-proof-not-live',
          'Synthetic runtime or browser isolation proof cannot authorize live private access',
          liveGates,
        );
      }
      if (!this.liveAccessSupported) {
        throw new PairingError(
          'unsupported-live-access',
          'Live private planning access is disabled on this verifier',
          liveGates,
        );
      }
    } else if (pending.proofKind !== 'synthetic') {
      throw new PairingError('consent-mismatch', 'Synthetic consent cannot bind a non-synthetic runtime challenge');
    }

    // Consume challenge and one-use consent atomically.
    this.clearPendingForThread(pending.threadKey);
    this.usedConsentIds.add(consent.consentId);

    const effectiveExpiresAt = Math.min(
      consent.expiresAt,
      isolation.integrated.expiresAt,
      isolation.separate.expiresAt,
    );
    const liveAccessPermitted = consent.accessClass === 'live';

    const snapshot: VerifiedPairing = Object.freeze({
      pairingId: randomUUID(),
      storeId: this.storeId,
      authorityEpoch: this._authorityEpoch,
      identity: pending.identity,
      adapterVersion: pending.adapterVersion,
      operatorId: consent.operatorId,
      scope: 'selection-only',
      allowedActions: consent.allowedActions,
      accessClass: consent.accessClass,
      proofStatus: liveAccessPermitted ? 'live-verified' : 'synthetic-only',
      liveAccessPermitted,
      isolationEvidenceDigest: computedDigest,
      recordedVersions: Object.freeze({
        adapterVersion: pending.adapterVersion,
        integratedBrowserVersion: isolation.integrated.browserVersion,
        separateBrowserVersion: isolation.separate.browserVersion,
      }),
      outstandingLiveGates: liveAccessPermitted ? Object.freeze([]) : SYNTHETIC_OUTSTANDING_LIVE_GATES,
      issuedAt: now,
      expiresAt: effectiveExpiresAt,
    });

    this.activeByPairingId.set(snapshot.pairingId, {
      snapshot,
      threadKey: pending.threadKey,
      verifierIds: [isolation.integrated.verifierId, isolation.separate.verifierId],
      closeListeners: new Set(),
    });
    this.activeByThread.set(pending.threadKey, snapshot.pairingId);

    return snapshot;
  }

  verifyCall(requestInput: VerifyCallRequest): VerifiedCall {
    this.sweepExpired();
    const now = this.currentNow();
    const raw = expectPlainObject(requestInput, VERIFY_CALL_KEYS, 'verify call request');
    const pairingId = checkId(raw.pairingId, 'pairingId');
    const action = checkId(raw.action, 'action');
    const requestedDataClass = checkProofKind(raw.requestedDataClass, 'requestedDataClass');

    if (raw.toolArguments !== undefined) {
      if (!raw.toolArguments || typeof raw.toolArguments !== 'object' || Array.isArray(raw.toolArguments)) {
        throw new PairingError('invalid-input', 'Invalid toolArguments');
      }
      const proto = Object.getPrototypeOf(raw.toolArguments);
      if (proto !== Object.prototype && proto !== null) {
        throw new PairingError('invalid-input', 'Invalid toolArguments');
      }
      for (const argKey of Object.keys(raw.toolArguments as Record<string, unknown>)) {
        if (FORBIDDEN_TOOL_ARG_KEYS.has(argKey)) {
          throw new PairingError(
            'untrusted-identity-argument',
            `Caller identity or authority cannot be supplied in toolArguments (${argKey})`,
          );
        }
      }
    }

    if (!ALLOWED_ACTION_SET.has(action)) {
      throw new PairingError('forbidden-action', `Action outside selection-only capability: ${action}`);
    }

    const rawProof = expectPlainObject(raw.runtimeProof, SESSION_PROOF_KEYS, 'runtime session proof');
    const proofPairingId = checkId(rawProof.pairingId, 'proof pairingId');
    const proofStoreId = checkId(rawProof.storeId, 'proof storeId');
    const proofEpoch = checkPositiveInt(rawProof.authorityEpoch, 'proof authorityEpoch');
    const proofIdentity = parseIdentity(rawProof.identity);
    const proofAdapterVersion = checkId(rawProof.adapterVersion, 'proof adapterVersion');
    const proofSource = checkIdentitySource(rawProof.identitySource);
    const proofKind = checkProofKind(rawProof.proofKind, 'proof proofKind');
    const proofAction = checkId(rawProof.action, 'proof action');
    const requestNonce = checkId(rawProof.requestNonce, 'requestNonce');
    const attestedAt = checkTimestamp(rawProof.attestedAt, 'proof attestedAt');
    const signature = checkSignatureString(rawProof.signature, 'runtime session proof');

    if (proofSource !== 'trusted-runtime') {
      throw new PairingError(
        'untrusted-identity-source',
        `Session caller identity must come from trusted-runtime, not ${proofSource}`,
        ['deployed-runtime-identity-unproven'],
      );
    }
    if (proofStoreId !== this.storeId || proofEpoch !== this._authorityEpoch) {
      throw new PairingError('pairing-unavailable', 'Session proof store or authority epoch mismatch');
    }
    if (proofPairingId !== pairingId || proofAction !== action) {
      throw new PairingError('consent-mismatch', 'Session proof does not match requested pairingId or action');
    }
    if (attestedAt > now || now - attestedAt > this.maxAttestationAgeMs) {
      throw new PairingError('expired', 'Session proof timestamp is stale or future-dated');
    }
    if (this.usedProofNonces.has(requestNonce)) {
      throw new PairingError('proof-replayed', 'Session proof requestNonce has already been used');
    }

    const installKey = this.installations.get(proofIdentity.installation);
    if (!installKey) {
      throw new PairingError('unknown-key', 'Installation is not enrolled');
    }

    const proof: SignedSessionProof = Object.freeze({
      pairingId: proofPairingId,
      storeId: proofStoreId,
      authorityEpoch: proofEpoch,
      identity: proofIdentity,
      adapterVersion: proofAdapterVersion,
      identitySource: proofSource,
      proofKind,
      action: proofAction,
      requestNonce,
      attestedAt,
      signature,
    });

    if (!verifyEd25519(canonicalSessionProof(proof), signature, installKey)) {
      throw new PairingError('invalid-signature', 'Runtime session proof signature verification failed');
    }

    const key = threadKey(proofIdentity);
    const currentGen = this.highWaterGenerations.get(key) ?? 0;
    if (proofIdentity.generation < currentGen) {
      throw new PairingError('stale-generation', 'Session generation has been superseded');
    }
    if (proofIdentity.generation > currentGen) {
      this.highWaterGenerations.set(key, proofIdentity.generation);
      this.invalidateThread(key);
      throw new PairingError('pairing-unavailable', 'New session generation requires fresh pairing');
    }

    const record = this.activeByPairingId.get(pairingId);
    if (!record || record.snapshot.expiresAt <= now) {
      if (record) this.terminatePairing(record);
      throw new PairingError('pairing-unavailable', 'Pairing is missing, revoked or expired');
    }

    const { snapshot } = record;
    if (
      !identitiesEqual(snapshot.identity, proofIdentity) ||
      snapshot.adapterVersion !== proofAdapterVersion ||
      snapshot.storeId !== this.storeId ||
      snapshot.authorityEpoch !== this._authorityEpoch ||
      !this.operators.has(snapshot.operatorId) ||
      !this.evidenceVerifiers.has(record.verifierIds[0]) ||
      !this.evidenceVerifiers.has(record.verifierIds[1])
    ) {
      throw new PairingError('pairing-unavailable', 'Session proof does not match active pairing binding');
    }

    if (!snapshot.allowedActions.includes(action as SelectionAction)) {
      throw new PairingError('forbidden-action', `Action not permitted by pairing grant: ${action}`);
    }

    if (requestedDataClass === 'live') {
      if (snapshot.accessClass !== 'live' || proofKind !== 'live') {
        throw new PairingError(
          'synthetic-proof-not-live',
          'Synthetic-only pairing cannot access live private data',
          snapshot.outstandingLiveGates.length ? snapshot.outstandingLiveGates : SYNTHETIC_OUTSTANDING_LIVE_GATES,
        );
      }
      if (!this.liveAccessSupported) {
        throw new PairingError(
          'unsupported-live-access',
          'Live private planning access is disabled on this verifier',
          ['live-access-disabled'],
        );
      }
    } else if (proofKind !== snapshot.accessClass) {
      throw new PairingError('consent-mismatch', 'Session proof class does not match pairing access class');
    }

    this.usedProofNonces.add(requestNonce);

    return Object.freeze({
      pairingId: snapshot.pairingId,
      storeId: snapshot.storeId,
      authorityEpoch: snapshot.authorityEpoch,
      identity: snapshot.identity,
      action: action as SelectionAction,
      scope: 'selection-only',
      accessClass: snapshot.accessClass,
      proofStatus: snapshot.proofStatus,
      liveAccessPermitted: snapshot.liveAccessPermitted,
      operatorId: snapshot.operatorId,
      verifiedAt: now,
      expiresAt: snapshot.expiresAt,
    });
  }

  assessGates(input: {
    readonly attestation: SignedRuntimeAttestation;
    readonly isolation: BrowserIsolationBundle;
  }): S1GateAssessment {
    this.sweepExpired();
    const now = this.currentNow();
    const outstanding: string[] = [];

    let trustedRuntimeIdentity = false;
    let runtimeProofKind: ProofKind | null = null;
    let adapterVersion: string | null = null;
    let verifiedIdentity: RuntimeIdentity | null = null;

    try {
      const att = this.parseAndVerifyAttestation(input.attestation, now);
      trustedRuntimeIdentity = true;
      runtimeProofKind = att.proofKind;
      adapterVersion = att.adapterVersion;
      verifiedIdentity = att.identity;
    } catch {
      outstanding.push('trusted-runtime-identity-unproven');
    }

    let integratedBrowserIsolated = false;
    let separateBrowserIsolated = false;
    let integratedProofKind: ProofKind | null = null;
    let separateProofKind: ProofKind | null = null;
    let integratedBrowserVersion: string | null = null;
    let separateBrowserVersion: string | null = null;

    if (verifiedIdentity && adapterVersion) {
      try {
        const integrated = this.parseAndVerifyIsolationEvidence(
          input.isolation?.integrated, 'integrated', verifiedIdentity, adapterVersion, now,
        );
        integratedBrowserIsolated = true;
        integratedProofKind = integrated.proofKind;
        integratedBrowserVersion = integrated.browserVersion;
      } catch {
        outstanding.push('integrated-browser-isolation-unproven');
      }

      try {
        const separate = this.parseAndVerifyIsolationEvidence(
          input.isolation?.separate, 'separate', verifiedIdentity, adapterVersion, now,
        );
        separateBrowserIsolated = true;
        separateProofKind = separate.proofKind;
        separateBrowserVersion = separate.browserVersion;
      } catch {
        outstanding.push('separate-browser-isolation-unproven');
      }
    } else {
      outstanding.push('integrated-browser-isolation-unproven', 'separate-browser-isolation-unproven');
    }

    const liveBrowserEvidence = integratedProofKind === 'live' && separateProofKind === 'live';
    if (runtimeProofKind !== 'live') outstanding.push('deployed-runtime-identity-unproven');
    if (integratedProofKind !== 'live') outstanding.push('live-integrated-browser-isolation-unproven');
    if (separateProofKind !== 'live') outstanding.push('live-separate-browser-isolation-unproven');
    if (!this.liveAccessSupported) outstanding.push('live-access-disabled');

    const dedupedGates = Object.freeze([...new Set(outstanding)]);
    const syntheticProofReady = trustedRuntimeIdentity && integratedBrowserIsolated && separateBrowserIsolated;
    const liveAccessPermitted =
      this.liveAccessSupported &&
      syntheticProofReady &&
      runtimeProofKind === 'live' &&
      liveBrowserEvidence;

    const proofStatus = liveAccessPermitted
      ? 'live-verified'
      : syntheticProofReady
        ? 'synthetic-only'
        : 'blocked';

    return Object.freeze({
      liveAccessSupported: this.liveAccessSupported,
      liveAccessPermitted,
      syntheticProofReady,
      proofStatus,
      outstandingGates: dedupedGates,
      checks: Object.freeze({
        trustedRuntimeIdentity,
        liveRuntimeSupport: this.liveAccessSupported && runtimeProofKind === 'live',
        integratedBrowserIsolated,
        separateBrowserIsolated,
        liveBrowserEvidence,
      }),
      recordedVersions: Object.freeze({
        adapterVersion,
        integratedBrowserVersion,
        separateBrowserVersion,
      }),
    });
  }
}
