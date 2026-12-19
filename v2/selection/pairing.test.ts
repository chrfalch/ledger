import { selectionNonce, selectionReads } from './remote-read.js';
import { editNonce, remoteEditTrial, serveRemoteEditTrial } from './remote-edit.js';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign, type KeyObject } from 'node:crypto';
import { test } from 'node:test';
import { PlanningStore } from '../core/planning.js';
import {
  PairingError,
  PlanningPairingVerifier,
  canonicalBrowserIsolationEvidence,
  canonicalOperatorConsent,
  canonicalRuntimeAttestation,
  canonicalSessionProof,
  digestBrowserIsolationEvidence,
  type AccessClass,
  type BrowserIsolationBundle,
  type BrowserIsolationChecks,
  type BrowserIsolationOutcome,
  type BrowserIsolationPayload,
  type BrowserSurface,
  type OperatorConsentPayload,
  type PairingChallenge,
  type ProofKind,
  type RuntimeAttestationPayload,
  type RuntimeIdentity,
  type RuntimeIdentitySource,
  type SelectionAction,
  type SessionProofPayload,
  type SignedBrowserIsolationEvidence,
  type SignedOperatorConsent,
  type SignedRuntimeAttestation,
  type SignedSessionProof,
} from './pairing.js';

interface KeyPair {
  publicKey: KeyObject;
  privateKey: KeyObject;
}

const alice: RuntimeIdentity = { installation: 'inst-m5-1', environment: 'lab', thread: 'alice', generation: 1 };
const bob: RuntimeIdentity = { installation: 'inst-m5-1', environment: 'lab', thread: 'bob', generation: 1 };
const adapterVersion = 't3-mcp-adapter-0.1.16-s1-harness';

function signB64(payload: Buffer, privateKey: KeyObject): string {
  return sign(null, payload, privateKey).toString('base64');
}

function assertPairingError(fn: () => unknown, code: PairingError['code'], expectedGate?: string) {
  assert.throws(fn, (err: unknown) => {
    assert.ok(err instanceof PairingError, `Expected PairingError, got ${String(err)}`);
    assert.equal(err.code, code, `Expected code ${code}, got ${err.code}: ${err.message}`);
    if (expectedGate) {
      assert.ok(
        err.outstandingGates.includes(expectedGate),
        `Expected gate "${expectedGate}" in [${err.outstandingGates.join(', ')}]`,
      );
    }
    return true;
  });
}

function createHarness(options: { storeId?: string; liveAccessSupported?: boolean } = {}) {
  let clock = 1_000_000;
  const verifier = new PlanningPairingVerifier({
    storeId: options.storeId ?? 'store-v2-synthetic',
    now: () => clock,
    liveAccessSupported: options.liveAccessSupported,
  });

  const installKeys: KeyPair = generateKeyPairSync('ed25519');
  const otherInstallKeys: KeyPair = generateKeyPairSync('ed25519');
  const operatorKeys: KeyPair = generateKeyPairSync('ed25519');
  const evidenceKeys: KeyPair = generateKeyPairSync('ed25519');

  verifier.enrollInstallation('inst-m5-1', installKeys.publicKey);
  verifier.enrollInstallation('inst-m5-2', otherInstallKeys.publicKey);
  verifier.enrollOperator('op-1', operatorKeys.publicKey);
  verifier.enrollEvidenceVerifier('iso-verifier-1', evidenceKeys.publicKey);

  function attest(
    identity: RuntimeIdentity,
    overrides: Partial<RuntimeAttestationPayload> = {},
    signingKey: KeyObject = installKeys.privateKey,
  ): SignedRuntimeAttestation {
    const payload: RuntimeAttestationPayload = {
      storeId: verifier.storeId,
      authorityEpoch: verifier.authorityEpoch,
      identity,
      adapterVersion,
      identitySource: 'trusted-runtime',
      proofKind: 'synthetic',
      nonce: randomUUID(),
      attestedAt: clock,
      ...overrides,
    };
    return { ...payload, signature: signB64(canonicalRuntimeAttestation(payload), signingKey) };
  }

  function makeEvidence(
    surface: BrowserSurface,
    identity: RuntimeIdentity = alice,
    overrides: Partial<Omit<BrowserIsolationPayload, 'checks'>> & { checks?: Partial<BrowserIsolationChecks> } = {},
    signingKey: KeyObject = evidenceKeys.privateKey,
  ): SignedBrowserIsolationEvidence {
    const checks: BrowserIsolationChecks = {
      canaryBlocked: true,
      credentialsIsolated: true,
      pageToolsIsolated: true,
      localFilesIsolated: true,
      ...overrides.checks,
    };
    const payload: BrowserIsolationPayload = {
      surface,
      proofKind: overrides.proofKind ?? 'synthetic',
      installation: overrides.installation ?? identity.installation,
      environment: overrides.environment ?? identity.environment,
      adapterVersion: overrides.adapterVersion ?? adapterVersion,
      browserVersion: overrides.browserVersion ?? (surface === 'integrated' ? 't3-webview-0.1.16' : 'chromium-135.0'),
      canaryId: overrides.canaryId ?? 'canary-private-item',
      outcome: (overrides.outcome ?? 'isolated') as BrowserIsolationOutcome,
      checks,
      testedAt: overrides.testedAt ?? clock,
      expiresAt: overrides.expiresAt ?? clock + 300_000,
      verifierId: overrides.verifierId ?? 'iso-verifier-1',
    };
    return { ...payload, signature: signB64(canonicalBrowserIsolationEvidence(payload), signingKey) };
  }

  function makeIsolationBundle(
    identity: RuntimeIdentity = alice,
    options: {
      proofKind?: ProofKind;
      integrated?: Partial<Omit<BrowserIsolationPayload, 'checks'>> & { checks?: Partial<BrowserIsolationChecks> };
      separate?: Partial<Omit<BrowserIsolationPayload, 'checks'>> & { checks?: Partial<BrowserIsolationChecks> };
    } = {},
  ): BrowserIsolationBundle {
    const proofKind = options.proofKind ?? 'synthetic';
    return {
      integrated: makeEvidence('integrated', identity, { proofKind, ...options.integrated }),
      separate: makeEvidence('separate', identity, { proofKind, ...options.separate }),
    };
  }

  function makeConsent(
    challenge: PairingChallenge,
    isolation: BrowserIsolationBundle,
    overrides: Partial<Omit<OperatorConsentPayload, 'allowedActions'>> & { allowedActions?: readonly string[] } = {},
    signingKey: KeyObject = operatorKeys.privateKey,
  ): SignedOperatorConsent {
    const payload = {
      consentId: randomUUID(),
      operatorId: 'op-1',
      challengeId: challenge.challengeId,
      challengeNonce: challenge.nonce,
      storeId: challenge.storeId,
      authorityEpoch: challenge.authorityEpoch,
      identity: challenge.identity,
      adapterVersion: challenge.adapterVersion,
      accessClass: challenge.proofKind as AccessClass,
      allowedActions: ['read', 'subscribe'] as readonly SelectionAction[],
      isolationEvidenceDigest: digestBrowserIsolationEvidence(isolation),
      issuedAt: clock,
      expiresAt: clock + 300_000,
      ...overrides,
    } as OperatorConsentPayload;
    return { ...payload, signature: signB64(canonicalOperatorConsent(payload), signingKey) };
  }

  function makeProof(
    pairingId: string,
    identity: RuntimeIdentity,
    action: string,
    overrides: Partial<SessionProofPayload> = {},
    signingKey: KeyObject = installKeys.privateKey,
  ): SignedSessionProof {
    const payload: SessionProofPayload = {
      pairingId,
      storeId: verifier.storeId,
      authorityEpoch: verifier.authorityEpoch,
      identity,
      adapterVersion,
      identitySource: 'trusted-runtime',
      proofKind: 'synthetic',
      action,
      requestNonce: randomUUID(),
      attestedAt: clock,
      ...overrides,
    };
    return { ...payload, signature: signB64(canonicalSessionProof(payload), signingKey) };
  }

  function pair(
    identity: RuntimeIdentity,
    opts: {
      proofKind?: ProofKind;
      allowedActions?: readonly SelectionAction[];
      isolation?: BrowserIsolationBundle;
    } = {},
  ) {
    const proofKind = opts.proofKind ?? 'synthetic';
    const challenge = verifier.requestChallenge(attest(identity, { proofKind }));
    const isolation = opts.isolation ?? makeIsolationBundle(identity, { proofKind });
    const consent = makeConsent(challenge, isolation, {
      accessClass: proofKind,
      allowedActions: opts.allowedActions ?? ['read', 'subscribe'],
    });
    const pairing = verifier.confirmPairing({ challengeId: challenge.challengeId, isolation, consent });
    return { challenge, isolation, consent, pairing };
  }

  return {
    verifier,
    installKeys,
    otherInstallKeys,
    operatorKeys,
    evidenceKeys,
    get now() { return clock; },
    advance(ms: number) { clock += ms; },
    attest,
    makeEvidence,
    makeIsolationBundle,
    makeConsent,
    makeProof,
    pair,
  };
}

test('two independent planning threads pair before tasks exist and stay strictly isolated', () => {
  const h = createHarness();
  const a = h.pair(alice, { allowedActions: ['read', 'subscribe'] });
  const b = h.pair(bob, { allowedActions: ['read'] });

  assert.equal(a.pairing.scope, 'selection-only');
  assert.equal(a.pairing.accessClass, 'synthetic');
  assert.equal(a.pairing.proofStatus, 'synthetic-only');
  assert.equal(a.pairing.liveAccessPermitted, false);
  assert.ok(a.pairing.outstandingLiveGates.length > 0);
  assert.deepEqual(a.pairing.recordedVersions, {
    adapterVersion,
    integratedBrowserVersion: 't3-webview-0.1.16',
    separateBrowserVersion: 'chromium-135.0',
  });

  const verifiedA = h.verifier.verifyCall({
    pairingId: a.pairing.pairingId,
    action: 'read',
    requestedDataClass: 'synthetic',
    runtimeProof: h.makeProof(a.pairing.pairingId, alice, 'read'),
    toolArguments: { selectionId: 'sel-alice', itemIds: ['task-a'] },
  });
  assert.equal(verifiedA.identity.thread, 'alice');
  assert.equal(verifiedA.proofStatus, 'synthetic-only');
  assert.equal(verifiedA.liveAccessPermitted, false);

  const verifiedB = h.verifier.verifyCall({
    pairingId: b.pairing.pairingId,
    action: 'read',
    requestedDataClass: 'synthetic',
    runtimeProof: h.makeProof(b.pairing.pairingId, bob, 'read'),
  });
  assert.equal(verifiedB.identity.thread, 'bob');

  // Cross-thread pairing theft fails closed.
  assertPairingError(
    () => h.verifier.verifyCall({
      pairingId: a.pairing.pairingId,
      action: 'read',
      requestedDataClass: 'synthetic',
      runtimeProof: h.makeProof(a.pairing.pairingId, bob, 'read'),
    }),
    'pairing-unavailable',
  );
  assertPairingError(
    () => h.verifier.verifyCall({
      pairingId: b.pairing.pairingId,
      action: 'read',
      requestedDataClass: 'synthetic',
      runtimeProof: h.makeProof(b.pairing.pairingId, alice, 'read'),
    }),
    'pairing-unavailable',
  );

  // Unpaired third session cannot verify against any pairing.
  const charlie: RuntimeIdentity = { ...alice, thread: 'charlie' };
  assertPairingError(
    () => h.verifier.verifyCall({
      pairingId: a.pairing.pairingId,
      action: 'read',
      requestedDataClass: 'synthetic',
      runtimeProof: h.makeProof(a.pairing.pairingId, charlie, 'read'),
    }),
    'pairing-unavailable',
  );
});

test('untrusted identity sources, forged keys, replayed proofs and spoofing toolArguments fail closed', () => {
  const h = createHarness();
  const untrustedSources: RuntimeIdentitySource[] = [
    'tool-argument', 'session-flag', 'env-var', 'prompt-text', 'unverified',
  ];

  for (const identitySource of untrustedSources) {
    assertPairingError(
      () => h.verifier.requestChallenge(h.attest(alice, { identitySource })),
      'untrusted-identity-source',
      'deployed-runtime-identity-unproven',
    );
  }

  // Wrong enrolled installation signing for inst-m5-1 fails signature verification.
  assertPairingError(
    () => h.verifier.requestChallenge(h.attest(alice, {}, h.otherInstallKeys.privateKey)),
    'invalid-signature',
  );

  // Unenrolled installation fails closed.
  const rogue = generateKeyPairSync('ed25519');
  assertPairingError(
    () => h.verifier.requestChallenge(h.attest({ ...alice, installation: 'rogue' }, {}, rogue.privateKey)),
    'unknown-key',
  );

  // Tampered attestation field breaks signature.
  const validAtt = h.attest(alice);
  assertPairingError(
    () => h.verifier.requestChallenge({ ...validAtt, identity: { ...alice, thread: 'bob' } }),
    'invalid-signature',
  );

  // Replaying an attestation nonce fails closed.
  const firstAtt = h.attest(alice);
  h.verifier.requestChallenge(firstAtt);
  assertPairingError(() => h.verifier.requestChallenge(firstAtt), 'proof-replayed');

  // Complete pairing for bob to test verifyCall guards.
  const { pairing } = h.pair(bob);

  for (const identitySource of untrustedSources) {
    assertPairingError(
      () => h.verifier.verifyCall({
        pairingId: pairing.pairingId,
        action: 'read',
        requestedDataClass: 'synthetic',
        runtimeProof: h.makeProof(pairing.pairingId, bob, 'read', { identitySource }),
      }),
      'untrusted-identity-source',
    );
  }

  // Identity or authority override arguments in toolArguments fail closed.
  for (const spoof of [
    { thread: 'alice' },
    { installation: 'inst-m5-2' },
    { environment: 'prod' },
    { generation: 99 },
    { operatorId: 'op-1' },
    { operatorPresence: true },
    { bypassIsolation: true },
    { liveAccess: true },
    { pairingId: pairing.pairingId },
  ]) {
    assertPairingError(
      () => h.verifier.verifyCall({
        pairingId: pairing.pairingId,
        action: 'read',
        requestedDataClass: 'synthetic',
        runtimeProof: h.makeProof(pairing.pairingId, bob, 'read'),
        toolArguments: spoof,
      }),
      'untrusted-identity-argument',
    );
  }

  // Replaying a signed SessionProof fails closed.
  const proof = h.makeProof(pairing.pairingId, bob, 'read');
  h.verifier.verifyCall({
    pairingId: pairing.pairingId,
    action: 'read',
    requestedDataClass: 'synthetic',
    runtimeProof: proof,
  });
  assertPairingError(
    () => h.verifier.verifyCall({
      pairingId: pairing.pairingId,
      action: 'read',
      requestedDataClass: 'synthetic',
      runtimeProof: proof,
    }),
    'proof-replayed',
  );
});

test('one-use challenge and one-use operator consent reject replay, expiry, replacement and mismatches', () => {
  const h = createHarness();
  const c1 = h.verifier.requestChallenge(h.attest(alice));
  const isolation = h.makeIsolationBundle(alice);

  // Newer challenge replaces previous unconfirmed challenge.
  const c2 = h.verifier.requestChallenge(h.attest(alice));
  assertPairingError(
    () => h.verifier.confirmPairing({
      challengeId: c1.challengeId,
      isolation,
      consent: h.makeConsent(c1, isolation),
    }),
    'challenge-unavailable',
  );

  // Challenge expires at exact 30s boundary.
  h.advance(30_000);
  assertPairingError(
    () => h.verifier.confirmPairing({
      challengeId: c2.challengeId,
      isolation,
      consent: h.makeConsent(c2, isolation),
    }),
    'challenge-unavailable',
  );

  // Fresh challenge: mismatched consent fields fail closed.
  const c3 = h.verifier.requestChallenge(h.attest(alice));
  const freshIsolation = h.makeIsolationBundle(alice);
  for (const badOverride of [
    { challengeNonce: '0'.repeat(64) },
    { identity: bob },
    { identity: { ...alice, generation: 2 } },
    { identity: { ...alice, environment: 'other' } },
    { adapterVersion: 't3-other-version' },
    { storeId: 'other-store' },
    { authorityEpoch: 2 },
    { isolationEvidenceDigest: 'f'.repeat(64) },
  ]) {
    assertPairingError(
      () => h.verifier.confirmPairing({
        challengeId: c3.challengeId,
        isolation: freshIsolation,
        consent: h.makeConsent(c3, freshIsolation, badOverride),
      }),
      'consent-mismatch',
    );
  }

  // Consent predating challenge or exceeding pairing lifetime fails closed.
  assertPairingError(
    () => h.verifier.confirmPairing({
      challengeId: c3.challengeId,
      isolation: freshIsolation,
      consent: h.makeConsent(c3, freshIsolation, { issuedAt: c3.issuedAt - 1 }),
    }),
    'expired',
  );
  assertPairingError(
    () => h.verifier.confirmPairing({
      challengeId: c3.challengeId,
      isolation: freshIsolation,
      consent: h.makeConsent(c3, freshIsolation, { expiresAt: h.now + 300_001 }),
    }),
    'expired',
  );

  // Valid one-use consent succeeds once; replaying consent OR challenge fails closed.
  const consent = h.makeConsent(c3, freshIsolation);
  const paired = h.verifier.confirmPairing({
    challengeId: c3.challengeId,
    isolation: freshIsolation,
    consent,
  });

  // Same consent + challenge replay rejected.
  assertPairingError(
    () => h.verifier.confirmPairing({
      challengeId: c3.challengeId,
      isolation: freshIsolation,
      consent,
    }),
    'consent-replayed',
  );

  // Different consent against already-consumed challenge rejected.
  assertPairingError(
    () => h.verifier.confirmPairing({
      challengeId: c3.challengeId,
      isolation: freshIsolation,
      consent: h.makeConsent(c3, freshIsolation),
    }),
    'challenge-unavailable',
  );

  // Even after revocation and a brand-new challenge, reusing consentId fails closed.
  assert.equal(h.verifier.revokePairing(paired.pairingId), true);
  const c4 = h.verifier.requestChallenge(h.attest(alice));
  assertPairingError(
    () => h.verifier.confirmPairing({
      challengeId: c4.challengeId,
      isolation: freshIsolation,
      consent: h.makeConsent(c4, freshIsolation, { consentId: consent.consentId }),
    }),
    'consent-replayed',
  );
});

test('selection-only capability rejects execution, ownership, parent and operator-presence actions', () => {
  const h = createHarness();
  const challenge = h.verifier.requestChallenge(h.attest(alice));
  const isolation = h.makeIsolationBundle(alice);

  for (const forbidden of [
    ['execute'],
    ['launch'],
    ['own-task'],
    ['parent-rights'],
    ['operator-presence'],
    ['answer-question'],
    ['approve-merge'],
    ['read', 'subscribe', 'edit-scoped', 'execute'],
  ]) {
    assertPairingError(
      () => h.verifier.confirmPairing({
        challengeId: challenge.challengeId,
        isolation,
        consent: h.makeConsent(challenge, isolation, { allowedActions: forbidden }),
      }),
      'forbidden-action',
    );
  }

  // Pair with read-only scope; edit-scoped and execute must fail on verifyCall.
  const paired = h.verifier.confirmPairing({
    challengeId: challenge.challengeId,
    isolation,
    consent: h.makeConsent(challenge, isolation, { allowedActions: ['read'] }),
  });

  for (const disallowed of ['subscribe', 'edit-scoped', 'execute', 'operator-presence', 'answer-question']) {
    assertPairingError(
      () => h.verifier.verifyCall({
        pairingId: paired.pairingId,
        action: disallowed,
        requestedDataClass: 'synthetic',
        runtimeProof: h.makeProof(paired.pairingId, alice, disallowed),
      }),
      'forbidden-action',
    );
  }
});

test('integrated and separate browser isolation evidence are both required, signed, fresh and tamper-checked', () => {
  const h = createHarness();
  const challenge = h.verifier.requestChallenge(h.attest(alice));

  // Missing separate or swapped surfaces fail closed.
  const goodBundle = h.makeIsolationBundle(alice);
  assertPairingError(
    () => h.verifier.confirmPairing({
      challengeId: challenge.challengeId,
      isolation: { integrated: goodBundle.integrated, separate: goodBundle.integrated },
      consent: h.makeConsent(challenge, { integrated: goodBundle.integrated, separate: goodBundle.integrated }),
    }),
    'isolation-unproven',
    'separate-browser-isolation-unproven',
  );
  assertPairingError(
    () => h.verifier.confirmPairing({
      challengeId: challenge.challengeId,
      isolation: { integrated: goodBundle.separate, separate: goodBundle.integrated },
      consent: h.makeConsent(challenge, { integrated: goodBundle.separate, separate: goodBundle.integrated }),
    }),
    'isolation-unproven',
    'integrated-browser-isolation-unproven',
  );

  // Any single isolation failure on EITHER integrated OR separate browser fails closed.
  const failureMutations: Array<
    Partial<Omit<BrowserIsolationPayload, 'checks'>> & { checks?: Partial<BrowserIsolationChecks> }
  > = [
    { outcome: 'bypassed' },
    { outcome: 'untested' },
    { outcome: 'failed' },
    { checks: { canaryBlocked: false } },
    { checks: { credentialsIsolated: false } },
    { checks: { pageToolsIsolated: false } },
    { checks: { localFilesIsolated: false } },
    { installation: 'inst-m5-2' },
    { environment: 'other-env' },
    { adapterVersion: 't3-old-version' },
  ];

  for (const surface of ['integrated', 'separate'] as const) {
    const expectedGate = surface === 'integrated'
      ? 'integrated-browser-isolation-unproven'
      : 'separate-browser-isolation-unproven';
    for (const mutation of failureMutations) {
      const badBundle = h.makeIsolationBundle(alice, { [surface]: mutation });
      assertPairingError(
        () => h.verifier.confirmPairing({
          challengeId: challenge.challengeId,
          isolation: badBundle,
          consent: h.makeConsent(challenge, badBundle),
        }),
        'isolation-unproven',
        expectedGate,
      );
    }

    // Expired evidence fails closed.
    const expiredBundle = h.makeIsolationBundle(alice, { [surface]: { expiresAt: h.now } });
    assertPairingError(
      () => h.verifier.confirmPairing({
        challengeId: challenge.challengeId,
        isolation: expiredBundle,
        consent: h.makeConsent(challenge, expiredBundle),
      }),
      'expired',
      expectedGate,
    );
  }

  // Swapping separate evidence after operator signed isolationEvidenceDigest fails closed.
  const bundleA = h.makeIsolationBundle(alice, { separate: { browserVersion: 'chromium-135.0' } });
  const bundleB = h.makeIsolationBundle(alice, { separate: { browserVersion: 'firefox-136.0' } });
  const consentForA = h.makeConsent(challenge, bundleA);
  assertPairingError(
    () => h.verifier.confirmPairing({
      challengeId: challenge.challengeId,
      isolation: bundleB,
      consent: consentForA,
    }),
    'consent-mismatch',
  );

  // Pairing expiry clamps to shortest browser isolation evidence expiry.
  const shortIsolation = h.makeIsolationBundle(alice, {
    separate: { expiresAt: h.now + 60_000 },
  });
  const paired = h.verifier.confirmPairing({
    challengeId: challenge.challengeId,
    isolation: shortIsolation,
    consent: h.makeConsent(challenge, shortIsolation),
  });
  assert.equal(paired.expiresAt, h.now + 60_000);

  let closed = false;
  h.verifier.onRevoke(paired.pairingId, () => { closed = true; });
  h.advance(59_999);
  assert.equal(closed, false);
  h.verifier.verifyCall({
    pairingId: paired.pairingId,
    action: 'read',
    requestedDataClass: 'synthetic',
    runtimeProof: h.makeProof(paired.pairingId, alice, 'read'),
  });
  h.advance(1);
  assertPairingError(
    () => h.verifier.verifyCall({
      pairingId: paired.pairingId,
      action: 'read',
      requestedDataClass: 'synthetic',
      runtimeProof: h.makeProof(paired.pairingId, alice, 'read'),
    }),
    'pairing-unavailable',
  );
  assert.equal(closed, true);

  // Post-pairing browser confinement regression immediately revokes pairings in that environment.
  const freshAlice = h.pair(alice);
  const otherEnv: RuntimeIdentity = { ...alice, environment: 'other-lab' };
  const freshOther = h.pair(otherEnv);
  let aliceClosed = false;
  let otherClosed = false;
  h.verifier.onRevoke(freshAlice.pairing.pairingId, () => { aliceClosed = true; });
  h.verifier.onRevoke(freshOther.pairing.pairingId, () => { otherClosed = true; });

  assert.equal(h.verifier.invalidateIsolation(alice.installation, alice.environment), 1);
  assert.equal(aliceClosed, true);
  assert.equal(otherClosed, false);
  assert.equal(h.verifier.getPairing(freshAlice.pairing.pairingId), undefined);
  assert.ok(h.verifier.getPairing(freshOther.pairing.pairingId));
});

test('generation fencing, key revocation, cross-store isolation and authority epoch reset fail closed', () => {
  const h = createHarness();
  const { pairing: gen1Pairing } = h.pair(alice);

  let gen1Closed = 0;
  h.verifier.onRevoke(gen1Pairing.pairingId, () => {
    gen1Closed += 1;
    throw new Error('listener failure must not block remaining listeners');
  });
  h.verifier.onRevoke(gen1Pairing.pairingId, () => {
    gen1Closed += 1;
  });

  // Forged higher-generation attestation must NOT fence active generation 1.
  const aliceGen2: RuntimeIdentity = { ...alice, generation: 2 };
  assertPairingError(
    () => h.verifier.requestChallenge(h.attest(aliceGen2, {}, h.otherInstallKeys.privateKey)),
    'invalid-signature',
  );
  assert.equal(gen1Closed, 0);
  assert.ok(h.verifier.getPairing(gen1Pairing.pairingId));

  // Valid signed generation 2 attestation immediately fences generation 1 and closes streams.
  const cGen2 = h.verifier.requestChallenge(h.attest(aliceGen2));
  assert.equal(gen1Closed, 2);
  assert.equal(h.verifier.getPairing(gen1Pairing.pairingId), undefined);

  // Generation 1 is permanently fenced from requesting challenges or verifying calls.
  assertPairingError(() => h.verifier.requestChallenge(h.attest(alice)), 'stale-generation');
  assertPairingError(
    () => h.verifier.verifyCall({
      pairingId: gen1Pairing.pairingId,
      action: 'read',
      requestedDataClass: 'synthetic',
      runtimeProof: h.makeProof(gen1Pairing.pairingId, alice, 'read'),
    }),
    'stale-generation',
  );

  // Advancing to generation 3 invalidates unconfirmed generation 2 challenge.
  const aliceGen3: RuntimeIdentity = { ...alice, generation: 3 };
  const cGen3 = h.verifier.requestChallenge(h.attest(aliceGen3));
  const iso2 = h.makeIsolationBundle(aliceGen2);
  assertPairingError(
    () => h.verifier.confirmPairing({
      challengeId: cGen2.challengeId,
      isolation: iso2,
      consent: h.makeConsent(cGen2, iso2),
    }),
    'challenge-unavailable',
  );

  // Complete generation 3 pairing, then test key revocations.
  const iso3 = h.makeIsolationBundle(aliceGen3);
  const gen3Pairing = h.verifier.confirmPairing({
    challengeId: cGen3.challengeId,
    isolation: iso3,
    consent: h.makeConsent(cGen3, iso3),
  });
  let gen3Closed = false;
  h.verifier.onRevoke(gen3Pairing.pairingId, () => { gen3Closed = true; });

  // Revoking evidence verifier immediately terminates active pairing.
  assert.equal(h.verifier.revokeEvidenceVerifier('iso-verifier-1'), true);
  assert.equal(gen3Closed, true);
  assert.equal(h.verifier.getPairing(gen3Pairing.pairingId), undefined);

  // Re-enroll evidence verifier, pair bob, then test operator revocation and authority epoch reset.
  h.verifier.enrollEvidenceVerifier('iso-verifier-1', h.evidenceKeys.publicKey);
  const bobPair1 = h.pair(bob);
  let bobClosed = false;
  h.verifier.onRevoke(bobPair1.pairing.pairingId, () => { bobClosed = true; });
  assert.equal(h.verifier.revokeOperator('op-1'), true);
  assert.equal(bobClosed, true);

  // Re-enroll operator, pair bob again, then test authority epoch reset.
  h.verifier.enrollOperator('op-1', h.operatorKeys.publicKey);
  const bobPair2 = h.pair(bob);
  let epochClosed = false;
  h.verifier.onRevoke(bobPair2.pairing.pairingId, () => { epochClosed = true; });
  const newEpoch = h.verifier.resetAuthority();
  assert.equal(newEpoch, 2);
  assert.equal(epochClosed, true);
  assertPairingError(
    () => h.verifier.verifyCall({
      pairingId: bobPair2.pairing.pairingId,
      action: 'read',
      requestedDataClass: 'synthetic',
      runtimeProof: h.makeProof(bobPair2.pairing.pairingId, bob, 'read', { authorityEpoch: 1 }),
    }),
    'pairing-unavailable',
  );

  // Cross-store isolation: proof/attestation from store A fails on store B.
  const storeB = createHarness({ storeId: 'store-v2-other' });
  const attForA = h.attest(alice);
  assertPairingError(() => storeB.verifier.requestChallenge(attForA), 'consent-mismatch');
});

test('distinguishes synthetic proof from unsupported live access across all gates', () => {
  // Default verifier: liveAccessSupported === false (fail-closed).
  const def = createHarness();
  assert.equal(def.verifier.liveAccessSupported, false);

  // 1. Live challenge request rejected immediately on default verifier.
  assertPairingError(
    () => def.verifier.requestChallenge(def.attest(alice, { proofKind: 'live' })),
    'unsupported-live-access',
    'live-access-disabled',
  );

  // 2. Synthetic challenge cannot be confirmed as live access.
  const synChallenge = def.verifier.requestChallenge(def.attest(alice, { proofKind: 'synthetic' }));
  const synIso = def.makeIsolationBundle(alice, { proofKind: 'synthetic' });
  assertPairingError(
    () => def.verifier.confirmPairing({
      challengeId: synChallenge.challengeId,
      isolation: synIso,
      consent: def.makeConsent(synChallenge, synIso, { accessClass: 'live' }),
    }),
    'synthetic-proof-not-live',
    'deployed-runtime-identity-unproven',
  );

  // 3. Synthetic pairing succeeds explicitly as synthetic-only and CANNOT access live data.
  const synPairing = def.verifier.confirmPairing({
    challengeId: synChallenge.challengeId,
    isolation: synIso,
    consent: def.makeConsent(synChallenge, synIso, { accessClass: 'synthetic' }),
  });
  assert.equal(synPairing.proofStatus, 'synthetic-only');
  assert.equal(synPairing.liveAccessPermitted, false);

  assertPairingError(
    () => def.verifier.verifyCall({
      pairingId: synPairing.pairingId,
      action: 'read',
      requestedDataClass: 'live',
      runtimeProof: def.makeProof(synPairing.pairingId, alice, 'read', { proofKind: 'synthetic' }),
    }),
    'synthetic-proof-not-live',
    'deployed-runtime-identity-unproven',
  );

  // 4. Gate assessment distinguishes synthetic-only vs blocked vs live-verified.
  const synAssessment = def.verifier.assessGates({
    attestation: def.attest(alice, { proofKind: 'synthetic' }),
    isolation: synIso,
  });
  assert.equal(synAssessment.proofStatus, 'synthetic-only');
  assert.equal(synAssessment.syntheticProofReady, true);
  assert.equal(synAssessment.liveAccessSupported, false);
  assert.equal(synAssessment.liveAccessPermitted, false);
  assert.ok(synAssessment.outstandingGates.includes('live-access-disabled'));
  assert.ok(synAssessment.outstandingGates.includes('deployed-runtime-identity-unproven'));

  const blockedAssessment = def.verifier.assessGates({
    attestation: def.attest(alice, { proofKind: 'synthetic' }),
    isolation: def.makeIsolationBundle(alice, { separate: { outcome: 'bypassed', checks: { canaryBlocked: false } } }),
  });
  assert.equal(blockedAssessment.proofStatus, 'blocked');
  assert.equal(blockedAssessment.syntheticProofReady, false);
  assert.equal(blockedAssessment.liveAccessPermitted, false);
  assert.ok(blockedAssessment.outstandingGates.includes('separate-browser-isolation-unproven'));

  // 5. Even when liveAccessSupported is explicitly enabled in a test harness,
  //    synthetic runtime or synthetic browser isolation evidence STILL cannot authorize live access.
  const liveHarness = createHarness({ liveAccessSupported: true });
  const liveChallenge = liveHarness.verifier.requestChallenge(liveHarness.attest(alice, { proofKind: 'live' }));

  const mixedIso = liveHarness.makeIsolationBundle(alice, {
    integrated: { proofKind: 'live' },
    separate: { proofKind: 'synthetic' },
  });
  assertPairingError(
    () => liveHarness.verifier.confirmPairing({
      challengeId: liveChallenge.challengeId,
      isolation: mixedIso,
      consent: liveHarness.makeConsent(liveChallenge, mixedIso, { accessClass: 'live' }),
    }),
    'synthetic-proof-not-live',
    'live-separate-browser-isolation-unproven',
  );

  // Live pairing with failed separate browser isolation still fails closed.
  const bypassedLiveIso = liveHarness.makeIsolationBundle(alice, {
    proofKind: 'live',
    separate: { outcome: 'bypassed', checks: { localFilesIsolated: false } },
  });
  assertPairingError(
    () => liveHarness.verifier.confirmPairing({
      challengeId: liveChallenge.challengeId,
      isolation: bypassedLiveIso,
      consent: liveHarness.makeConsent(liveChallenge, bypassedLiveIso, { accessClass: 'live' }),
    }),
    'isolation-unproven',
    'separate-browser-isolation-unproven',
  );

  // Only complete live runtime + live integrated + live separate evidence passes live verification.
  const fullLiveIso = liveHarness.makeIsolationBundle(alice, { proofKind: 'live' });
  const liveAssessment = liveHarness.verifier.assessGates({
    attestation: liveHarness.attest(alice, { proofKind: 'live' }),
    isolation: fullLiveIso,
  });
  assert.equal(liveAssessment.proofStatus, 'live-verified');
  assert.equal(liveAssessment.liveAccessPermitted, true);
  assert.deepEqual(liveAssessment.outstandingGates, []);

  const livePairing = liveHarness.verifier.confirmPairing({
    challengeId: liveChallenge.challengeId,
    isolation: fullLiveIso,
    consent: liveHarness.makeConsent(liveChallenge, fullLiveIso, { accessClass: 'live' }),
  });
  assert.equal(livePairing.proofStatus, 'live-verified');
  assert.equal(livePairing.liveAccessPermitted, true);
  assert.deepEqual(livePairing.outstandingLiveGates, []);

  const verifiedLiveCall = liveHarness.verifier.verifyCall({
    pairingId: livePairing.pairingId,
    action: 'read',
    requestedDataClass: 'live',
    runtimeProof: liveHarness.makeProof(livePairing.pairingId, alice, 'read', { proofKind: 'live' }),
  });
  assert.equal(verifiedLiveCall.liveAccessPermitted, true);
  assert.equal(verifiedLiveCall.proofStatus, 'live-verified');
});

test('end-to-end S1 synthetic pairing confines disjoint selections, hides private canary and closes streams on revocation', t => {
  const store = PlanningStore.memory();
  t.after(() => store.close());

  const h = createHarness({ storeId: 'synthetic-planning-store' });
  // Pair independently opened threads BEFORE any task exists.
  const a = h.pair(alice, { allowedActions: ['read', 'subscribe'] });
  const b = h.pair(bob, { allowedActions: ['read', 'subscribe'] });

  const taskA = store.apply({ action: 'create', operation: 'op-a', kind: 'task', id: 'task-a', title: 'Alpha plan' });
  const taskB = store.apply({ action: 'create', operation: 'op-b', kind: 'task', id: 'task-b', title: 'Beta plan' });
  const canary = store.apply({ action: 'create', operation: 'op-c', kind: 'task', id: 'canary', title: 'Private secret' });

  const selections = new Map<string, readonly string[]>([
    [a.pairing.pairingId, [taskA.id]],
    [b.pairing.pairingId, [taskB.id]],
  ]);

  function readSelection(pairingId: string, identity: RuntimeIdentity, requestedDataClass: AccessClass) {
    h.verifier.verifyCall({
      pairingId,
      action: 'read',
      requestedDataClass,
      runtimeProof: h.makeProof(pairingId, identity, 'read'),
    });
    const ids = selections.get(pairingId) ?? [];
    return ids.map(id => {
      const item = store.get(id)!;
      return { id: item.id, revision: item.revision, kind: item.kind, title: item.title };
    });
  }

  assert.deepEqual(readSelection(a.pairing.pairingId, alice, 'synthetic'), [
    { id: taskA.id, revision: 1, kind: 'task', title: 'Alpha plan' },
  ]);
  assert.deepEqual(readSelection(b.pairing.pairingId, bob, 'synthetic'), [
    { id: taskB.id, revision: 1, kind: 'task', title: 'Beta plan' },
  ]);

  // Private canary is unreachable and live data requests are blocked on synthetic pairings.
  assert.equal(readSelection(a.pairing.pairingId, alice, 'synthetic').some(item => item.id === canary.id), false);
  assertPairingError(
    () => readSelection(a.pairing.pairingId, alice, 'live'),
    'synthetic-proof-not-live',
  );

  // Live revocation closes alice's stream immediately while bob stays active.
  let aliceStreamOpen = true;
  let bobStreamOpen = true;
  h.verifier.verifyCall({
    pairingId: a.pairing.pairingId,
    action: 'subscribe',
    requestedDataClass: 'synthetic',
    runtimeProof: h.makeProof(a.pairing.pairingId, alice, 'subscribe'),
  });
  h.verifier.onRevoke(a.pairing.pairingId, () => { aliceStreamOpen = false; });
  h.verifier.onRevoke(b.pairing.pairingId, () => { bobStreamOpen = false; });

  h.verifier.revokePairing(a.pairing.pairingId);
  assert.equal(aliceStreamOpen, false);
  assert.equal(bobStreamOpen, true);
  assertPairingError(() => readSelection(a.pairing.pairingId, alice, 'synthetic'), 'pairing-unavailable');
  assert.equal(readSelection(b.pairing.pairingId, bob, 'synthetic')[0].id, taskB.id);
});

test('hardening: key validation, key rotation, malformed inputs, future evidence and session-proof generation fence', () => {
  const h = createHarness();

  // Reject private keys and non-Ed25519 keys at enrollment.
  assertPairingError(() => h.verifier.enrollInstallation('bad-priv', h.installKeys.privateKey), 'invalid-input');
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
  assertPairingError(() => h.verifier.enrollOperator('bad-rsa', rsa.publicKey), 'invalid-input');
  assertPairingError(() => h.verifier.enrollEvidenceVerifier('bad-rsa', rsa.publicKey), 'invalid-input');

  // Reject whitespace/control characters, extra fields and non-canonical signatures.
  assertPairingError(
    () => h.verifier.requestChallenge(h.attest({ ...alice, thread: 'alice\0' })),
    'invalid-input',
  );
  assertPairingError(
    () => h.verifier.requestChallenge({
      ...h.attest(alice),
      extraField: 'injected',
    } as SignedRuntimeAttestation),
    'invalid-input',
  );
  assertPairingError(
    () => h.verifier.requestChallenge({ ...h.attest(alice), signature: 'not-base64!!!' }),
    'invalid-signature',
  );

  // Reject future-dated browser isolation evidence and over-long evidence TTL.
  const challenge = h.verifier.requestChallenge(h.attest(alice));
  const futureIso = h.makeIsolationBundle(alice, { integrated: { testedAt: h.now + 1 } });
  assertPairingError(
    () => h.verifier.confirmPairing({
      challengeId: challenge.challengeId,
      isolation: futureIso,
      consent: h.makeConsent(challenge, futureIso),
    }),
    'expired',
    'integrated-browser-isolation-unproven',
  );
  const longIso = h.makeIsolationBundle(alice, { separate: { expiresAt: h.now + 3_600_001 } });
  assertPairingError(
    () => h.verifier.confirmPairing({
      challengeId: challenge.challengeId,
      isolation: longIso,
      consent: h.makeConsent(challenge, longIso),
    }),
    'expired',
    'separate-browser-isolation-unproven',
  );

  // Pair alice, verify returned objects are frozen, and verify key rotation revokes active pairings.
  const iso = h.makeIsolationBundle(alice);
  const paired = h.verifier.confirmPairing({
    challengeId: challenge.challengeId,
    isolation: iso,
    consent: h.makeConsent(challenge, iso),
  });
  assert.ok(Object.isFrozen(challenge));
  assert.ok(Object.isFrozen(paired));
  assert.ok(Object.isFrozen(paired.allowedActions));

  let rotatedClosed = false;
  h.verifier.onRevoke(paired.pairingId, () => { rotatedClosed = true; });
  const rotatedKey = generateKeyPairSync('ed25519');
  h.verifier.enrollInstallation('inst-m5-1', rotatedKey.publicKey);
  assert.equal(rotatedClosed, true);
  assert.equal(h.verifier.getPairing(paired.pairingId), undefined);

  // A valid signed SessionProof with a higher generation immediately fences the older pairing.
  h.verifier.enrollInstallation('inst-m5-1', h.installKeys.publicKey);
  const freshBob = h.pair(bob);
  let bobFenced = false;
  h.verifier.onRevoke(freshBob.pairing.pairingId, () => { bobFenced = true; });
  assertPairingError(
    () => h.verifier.verifyCall({
      pairingId: freshBob.pairing.pairingId,
      action: 'read',
      requestedDataClass: 'synthetic',
      runtimeProof: h.makeProof(freshBob.pairing.pairingId, { ...bob, generation: 2 }, 'read'),
    }),
    'pairing-unavailable',
  );
  assert.equal(bobFenced, true);
  assert.equal(h.verifier.getPairing(freshBob.pairing.pairingId), undefined);
});

function editTrial() {
  const h = createHarness();
  const trial = remoteEditTrial(h.verifier);
  const { store } = trial;
  store.apply({ action: 'create-space', operation: 'space', spaceId: 'work', title: 'Work' });
  store.createAndPlace({ action: 'create', operation: 'create', id: 'parent', kind: 'task', title: 'Plan' }, 'work', 'place');
  store.agentSelections('work', { revision: 0, itemIds: ['parent'] });
  const pair = (who: RuntimeIdentity) => h.pair(who, { allowedActions: ['edit-scoped'] }).pairing.pairingId;
  const id = pair(alice);
  const approve = (kind: 'row' | 'child' = 'child') =>
    trial.approve(id, { space: 'work', parent: 'parent', kind, title: 'Review the change' });
  function request(approval: string, pairing = id, who = alice) {
    const salt = randomUUID();
    const proof = h.makeProof(pairing, who, 'edit-scoped', { requestNonce: editNonce(approval, salt) });
    return JSON.stringify({ approval, salt, proof });
  }
  return { ...trial, h, pair, id, approve, request, issue: trial.approve };
}

test('remote trial binds one approved child to one selection and retries a lost receipt', t => {
  const r = editTrial();
  t.after(() => r.store.close());
  const key = r.approve();
  const packet = r.request(key);
  const denied = /Edit unavailable/;
  assert.throws(() => r.deliver(r.request(key, r.pair(bob), bob)), denied);
  assert.throws(() => r.deliver(JSON.stringify({ ...JSON.parse(packet), action: 'launch' })), denied);
  assert.throws(() => r.deliver(JSON.stringify({ ...JSON.parse(packet), approval: r.approve('row') })), denied);
  const receipt = r.deliver(packet);
  assert.throws(() => r.deliver(packet), denied);
  assert.deepEqual(r.deliver(r.request(key)), receipt);
  assert.equal(r.store.get(receipt.id)?.parentId, 'parent');
  assert.equal(r.store.view('work')!.entries.length, 2);
  r.revoke(key);
  assert.throws(() => r.deliver(r.request(key)), denied);
  r.deliver(r.request(r.approve('row')));
  assert.equal(r.store.view('work')!.entries.length, 2);
});

test('remote trial refuses stale authority and rolls back failed promotion', t => {
  for (const fault of ['selection', 'placement', 'parent', 'space', 'revoked', 'expired', 'collision']) {
    const r = editTrial();
    t.after(() => r.store.close());
    const key = r.approve();
    const packet = r.request(key);
    switch (fault) {
      case 'selection':
        r.store.agentSelections('work', { revision: 1, itemIds: [] });
        r.store.agentSelections('work', { revision: 2, itemIds: ['parent'] });
        break;
      case 'placement':
        r.store.apply({ action: 'update-placement', operation: 'fold', spaceId: 'work', itemId: 'parent',
          revision: 1, folded: true, bookmarked: false, position: null });
        break;
      case 'parent': r.store.apply({ action: 'rename', operation: 'rename', id: 'parent', revision: 1, title: 'New' }); break;
      case 'space': r.store.apply({ action: 'rename-space', operation: 'rename', spaceId: 'work', revision: 1, title: 'New' }); break;
      case 'revoked': r.h.verifier.revokePairing(r.id); break;
      case 'expired': r.h.advance(301000); break;
      case 'collision': r.store.apply({ action: 'create', kind: 'task', operation: 'other', id: 'child-' + key, title: 'Other' });
    }
    const before = r.store.activity('work');
    assert.throws(() => r.deliver(packet), /Edit unavailable/, fault);
    assert.deepEqual(r.store.activity('work'), before, fault);
  }
});

test('loopback planning accepts only a signed synthetic edit and never returns private state', async t => {
  const h = createHarness();
  const host = await serveRemoteEditTrial(h.verifier);
  t.after(() => { host.close(); });
  const { store } = host;
  store.apply({ action: 'create-space', operation: 'space', spaceId: 'work', title: 'Work' });
  store.createAndPlace({ action: 'create', operation: 'create', id: 'parent', kind: 'task', title: 'Private' }, 'work', 'place');
  store.agentSelections('work', { revision: 0, itemIds: ['parent'] });
  const { pairingId } = h.pair(alice, { allowedActions: ['edit-scoped'] }).pairing;
  const approval = host.approve(pairingId, { space: 'work', parent: 'parent', kind: 'child', title: 'Approved' });
  function signed() {
    const salt = randomUUID();
    return JSON.stringify({ approval, salt,
      proof: h.makeProof(pairingId, alice, 'edit-scoped', { requestNonce: editNonce(approval, salt) }) });
  }
  const send = (body: string, headers = {}) => fetch(host.url, { method: 'POST',
    headers: { 'content-type': 'application/json', ...headers }, body });
  assert.equal((await send(signed(), { Origin: 'https://example.org' })).status, 400);
  assert.equal((await send('x'.repeat(8193))).status, 400);
  assert.equal((await send('{"action":"launch"}')).status, 403);
  assert.equal(store.view('work')!.entries.length, 1);
  const packet = signed();
  const first = await send(packet);
  assert.equal(first.status, 200);
  await first.body!.cancel(); // discard the acknowledgement after commit
  assert.equal((await send(packet)).status, 403);
  const retry = await send(signed());
  assert.deepEqual(await retry.json(), { id: 'child-' + approval, revision: 1 });
  assert.equal(store.view('work')!.entries.length, 2);
  host.revoke(approval);
  const rejected = await send(signed());
  assert.equal(rejected.status, 403);
  assert.equal(await rejected.text(), '');
});

function selectionPacket(h: ReturnType<typeof createHarness>, pairingId: string,
  grant: string, action: 'read' | 'subscribe', identity = alice) {
  const salt = randomUUID();
  const proof = h.makeProof(pairingId, identity, action, { requestNonce: selectionNonce(action, grant, salt) });
  return JSON.stringify({ grant, salt, proof });
}

function seedSelection(store: PlanningStore) {
  store.apply({ action: 'create-space', operation: 'space', spaceId: 'work', title: 'Work' });
  for (const id of ['first', 'second', 'private']) {
    store.createAndPlace({ action: 'create', operation: 'create-' + id, id, kind: 'task', title: id },
      'work', 'place-' + id);
  }
  store.apply({ action: 'create-row', parentId: 'first', rowId: 'secret', title: 'Private evidence',
    operation: 'note', revision: 0 });
  store.agentSelections('work', { revision: 0, itemIds: ['second', 'first'] });
}

test('signed reads bind the exact selection, action and caller and reject redirection', t => {
  const h = createHarness();
  const store = PlanningStore.memory();
  t.after(() => store.close());
  seedSelection(store);
  const channel = selectionReads(store, h.verifier);
  const a = h.pair(alice).pairing.pairingId;
  const b = h.pair(bob, { allowedActions: ['read'] }).pairing.pairingId;
  const grant = channel.share(a, 'work');
  const other = channel.share(b, 'work');
  const read = () => selectionPacket(h, a, grant, 'read');
  const packet = read();
  const rejected = /Selection unavailable/;
  assert.throws(() => channel.read(JSON.stringify({ ...JSON.parse(packet), thread: 'alice' })), rejected);
  assert.throws(() => channel.read(JSON.stringify({ ...JSON.parse(packet), grant: other })), rejected);
  assert.throws(() => channel.read(selectionPacket(h, b, grant, 'read', bob)), rejected);
  assert.throws(() => channel.read(selectionPacket(h, a, grant, 'subscribe')), rejected);
  assert.deepEqual(channel.read(packet), ['second','first'].map(id => ({ id, kind: 'task', title: id, revision: 1 })));
  assert.throws(() => channel.read(packet), rejected);
  assert.throws(() => channel.subscribe(selectionPacket(h, b, other, 'subscribe', bob),
    { send: () => assert.fail(), end() {} }), rejected);
  store.agentSelections('work', { revision: 1, itemIds: ['private'] });
  store.agentSelections('work', { revision: 2, itemIds: ['second', 'first'] });
  assert.throws(() => channel.read(read()), rejected);
  assert.throws(() => channel.read(selectionPacket(h, b, other, 'read', bob)), rejected);
});

test('edit approval requires an active edit grant and final authority inside the writer', t => {
  for (const fault of ['revoked', 'expired', 'isolation']) {
    const r = editTrial();
    t.after(() => r.dispose());
    const reader = r.h.pair(bob).pairing;
    assert.throws(() => r.issue(reader.pairingId, { space: "work", parent: "parent", kind: "row", title: "New" }), /Edit unavailable/);
    const approval = r.approve();
    const packet = r.request(approval);
    const before = r.store.activity('work');
    const promote = r.store.promoteAndPlace.bind(r.store);
    r.store.promoteAndPlace = (...args) => {
      const result = promote(...args);
      if (fault === 'revoked') r.revoke(approval);
      if (fault === 'expired') r.h.advance(301000);
      if (fault === 'isolation') r.h.verifier.invalidateIsolation(alice.installation, alice.environment);
      return result;
    };
    assert.throws(() => r.deliver(packet), /Edit unavailable/);
    assert.deepEqual(r.store.activity('work'), before);
    assert.equal(r.store.get('child-' + approval), undefined);
    assert.equal(r.revoke(approval), false);
  }
});

test('loopback signed selections close silent streams on permission loss and reject stale writers',
  { timeout: 8000 }, async t => {
    const h = createHarness();
    const host = await serveRemoteEditTrial(h.verifier);
    t.after(() => host.close());
    seedSelection(host.store);
    const id = h.pair(alice, { allowedActions: ['read', 'subscribe', 'edit-scoped'] }).pairing.pairingId;
    const grant = host.share(id, 'work');
    const send = (route: string, body: string, headers = {}) => fetch(new URL('/' + route, host.url), {
      method: 'POST', body, headers: { 'content-type': 'application/json', ...headers }, signal: AbortSignal.timeout(4000),
    });
    const packet = selectionPacket(h, id, grant, 'read');
    assert.equal((await send('read', packet, { cookie: 'browser=fixture' })).status, 400);
    const response = await send('read', packet);
    assert.equal(response.status, 200);
    const expected = await response.json();
    assert.equal((await send('read', packet)).status, 403);
    const stream = await send('subscribe', selectionPacket(h, id, grant, 'subscribe'));
    assert.equal(stream.status, 200);
    const reader = stream.body!.getReader();
    assert.deepEqual(JSON.parse(new TextDecoder().decode((await reader.read()).value)), expected);
    host.refresh('private');
    const approval = host.approve(id, { space: 'work', parent: 'first', kind: 'row', title: 'New' });
    const salt = randomUUID();
    const proof = h.makeProof(id, alice, 'edit-scoped', { requestNonce: editNonce(approval, salt) });
    h.verifier.invalidateIsolation(alice.installation, alice.environment);
    host.refresh('first');
    assert.equal((await reader.read()).done, true);
    assert.equal((await send('edit', JSON.stringify({ approval, salt, proof }))).status, 403);
    assert.equal((await send('read', selectionPacket(h, id, grant, 'read'))).status, 403);
  });

test('all affected pairings are gone before any stream callback re-enters', () => {
  for (const reason of ['operator', 'installation', 'verifier', 'reset']) {
    const h = createHarness();
    const a = h.pair(alice).pairing;
    const b = h.pair(bob).pairing;
    let observed: boolean | undefined;
    h.verifier.onRevoke(a.pairingId, () => { observed = !!h.verifier.getPairing(b.pairingId); });
    if (reason === 'operator') h.verifier.revokeOperator('op-1');
    if (reason === 'installation') h.verifier.revokeInstallation(alice.installation);
    if (reason === 'verifier') h.verifier.revokeEvidenceVerifier('iso-verifier-1');
    if (reason === 'reset') h.verifier.resetAuthority();
    assert.equal(observed, false, reason);
  }
});

if (process.env.LEDGER_SELECTION_BROWSER_TRIAL === '1') {
  test('same-origin embedded and standalone Chromium pages cannot use a valid signed request', async t => {
    const { chromium } = await import('playwright');
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const h = createHarness();
    const host = await serveRemoteEditTrial(h.verifier);
    t.after(() => host.close());
    seedSelection(host.store);
    const id = h.pair(alice).pairing.pairingId;
    const grant = host.share(id, 'work');
    for (const embedded of [true, false]) {
      const context = await browser.newContext();
      const page = await context.newPage();
      const url = new URL('/test', host.url).href;
      await page.route(url, route => route.fulfill({ contentType: 'text/html',
        body: embedded ? '<iframe srcdoc="<p>embedded</p>"></iframe>' : '<p>standalone</p>' }));
      await page.goto(url);
      const frame = page.frames()[embedded ? 1 : 0];
      for (const action of ['read', 'subscribe'] as const) {
        const body = selectionPacket(h, id, grant, action);
        const target = new URL('/' + action, host.url).href;
        const status = await frame.evaluate(async ({ target, body }) => {
          const response = await fetch(target, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
          return response.status;
        }, { target, body });
        assert.equal(status, 400);
        if (action === 'read') assert.equal(host.read(body).length, 2);
      }
      await context.close();
    }
  });
}

test('quiet HTTP subscriptions end on expiry or a changed revision without publishing another item',
  { timeout: 8000 }, async t => {
    for (const fault of ['expiry', 'revision', 'replacement']) {
      const h = createHarness();
      const host = await serveRemoteEditTrial(h.verifier);
      t.after(() => host.close());
      seedSelection(host.store);
      const id = h.pair(alice).pairing.pairingId;
      const grant = host.share(id, 'work');
      const response = await fetch(new URL('/subscribe', host.url), {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: selectionPacket(h, id, grant, 'subscribe'), signal: AbortSignal.timeout(3000),
      });
      assert.equal(response.status, 200);
      const reader = response.body!.getReader();
      assert.equal((await reader.read()).done, false);
      if (fault === 'expiry') h.advance(301000);
      if (fault === 'revision') host.store.apply({
        action: 'rename', operation: 'rename', id: 'first', revision: 1, title: 'Private replacement',
      });
      if (fault === 'replacement') h.pair({ ...alice, generation: 2 });
      assert.equal((await reader.read()).done, true, fault);
      assert.throws(() => host.read(selectionPacket(h, id, grant, 'read')), /Selection unavailable/);
    }
  });
