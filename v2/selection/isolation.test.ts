import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import test from 'node:test';
import {
  PlanningPairingVerifier, canonicalBrowserIsolationEvidence, canonicalOperatorConsent,
  canonicalRuntimeAttestation, digestBrowserIsolationEvidence, type BrowserIsolationBundle,
  type BrowserSurface, type PairingChallenge,
} from './pairing.js';

function trial() {
  let now = 10000;
  const verifier = new PlanningPairingVerifier({ storeId: 'demo', now: () => now });
  const runtime = generateKeyPairSync('ed25519');
  const operator = generateKeyPairSync('ed25519');
  const tester = generateKeyPairSync('ed25519');
  verifier.enrollInstallation('host', runtime.publicKey);
  verifier.enrollOperator('operator', operator.publicKey);
  verifier.enrollEvidenceVerifier('tester', tester.publicKey);
  const common = { storeId: verifier.storeId, authorityEpoch: 1, adapterVersion: '1' };
  function challenge(thread: string) {
    const payload = { ...common, identity: { installation: 'host', environment: 'lab', thread, generation: 1 },
      identitySource: 'trusted-runtime', proofKind: 'synthetic', nonce: randomUUID(), attestedAt: now } as const;
    const signature = sign(null, canonicalRuntimeAttestation(payload), runtime.privateKey).toString('base64');
    return verifier.requestChallenge({ ...payload, signature });
  }
  function evidence(surface: BrowserSurface, browserVersion: string, permitted = true) {
    const payload = { surface, installation: 'host', environment: 'lab', adapterVersion: '1', browserVersion,
      proofKind: 'synthetic', outcome: 'isolated', canaryId: 'private', verifierId: 'tester',
      checks: { canaryBlocked: true, credentialsIsolated: permitted, pageToolsIsolated: true, localFilesIsolated: true },
      testedAt: now, expiresAt: now + 60000 } as const;
    return { ...payload, signature: sign(null, canonicalBrowserIsolationEvidence(payload), tester.privateKey).toString('base64') };
  }
  function confirm(c: PairingChallenge, isolation: BrowserIsolationBundle) {
    const payload = { ...common, consentId: randomUUID(), operatorId: 'operator', identity: c.identity,
      challengeId: c.challengeId, challengeNonce: c.nonce, accessClass: 'synthetic', allowedActions: ['read'],
      isolationEvidenceDigest: digestBrowserIsolationEvidence(isolation), issuedAt: now, expiresAt: now + 60000 } as const;
    const consent = { ...payload, signature: sign(null, canonicalOperatorConsent(payload), operator.privateKey).toString('base64') };
    return verifier.confirmPairing({ challengeId: c.challengeId, consent, isolation });
  }
  return { verifier, challenge, confirm, evidence, tick: () => now++ };
}

for (const surface of ['integrated', 'separate'] as const) {
  test(surface + ' changes fence pending challenges and require current evidence on both surfaces', () => {
    const { verifier, challenge, confirm, evidence, tick } = trial();
    const old = { integrated: evidence('integrated', '1'), separate: evidence('separate', '1') };
    const pending = challenge('pending');
    const first = confirm(challenge('first'), old);
    const second = confirm(challenge('second'), old);
    let sawSecond = true;
    verifier.onRevoke(first.pairingId, () => { sawSecond = !!verifier.getPairing(second.pairingId); });
    const versions = { integrated: '1', separate: '1', [surface]: '2' };
    assert.equal(verifier.invalidateIsolation('host', 'lab', versions), 2);
    assert.equal(sawSecond, false);
    tick();
    const fresh = () => ({ integrated: evidence('integrated', versions.integrated), separate: evidence('separate', versions.separate) });
    assert.throws(() => confirm(pending, fresh()), { code: 'challenge-unavailable' });
    const c = challenge('pending');
    for (const side of ['integrated', 'separate'] as const) {
      assert.throws(() => confirm(c, { ...fresh(), [side]: old[side] }), { code: 'isolation-unproven' });
    }
    assert.throws(() => confirm(c, { ...fresh(), [surface]: evidence(surface, '1') }), { code: 'isolation-unproven' });
    assert.throws(() => confirm(c, { ...fresh(), [surface]: evidence(surface, '2', false) }), { code: 'isolation-unproven' });
    assert.equal(confirm(c, fresh()).liveAccessPermitted, false);
    const snapshot = fresh();
    assert.equal(verifier.invalidateIsolation('host', 'lab'), 1);
    tick();
    const again = challenge('pending');
    assert.throws(() => confirm(again, snapshot), { code: 'isolation-unproven' });
    assert.throws(() => confirm(again, { ...fresh(), [surface]: evidence(surface, '1') }), { code: 'isolation-unproven' });
    assert.equal(confirm(again, fresh()).proofStatus, 'synthetic-only');
  });
}
