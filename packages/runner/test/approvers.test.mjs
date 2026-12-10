import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import test from 'node:test';

import {
  MIN_PASSPHRASE_LENGTH,
  buildNodeApprovalRequest,
  createApproverKey,
  createRevocation,
  createTrustEntry,
  recordOperatorDecision,
  requireApproverId,
  signDecision,
  signOverrideGrant,
  trustedDecisionVerifier,
  unlockApproverKey,
  validateApproverKeyFile,
  verifyOverrideGrant,
  verifySignedDecision,
  verifyTrustStore,
} from '../dist/index.js';

const PASS = 'correct horse battery';

const request = (nodeId = 'h') =>
  buildNodeApprovalRequest({
    runId: 'run-00000001',
    workflowHash: 'a'.repeat(64),
    bindingPlanHashes: {},
    riskTier: 'HIGH',
    nodeId,
    upstream: [{ id: 'a', text: 'reviewed output' }],
  });

const root = () => {
  const { keyFile, privateKey } = createApproverKey('alice', PASS);
  return { keyFile, privateKey, entry: createTrustEntry(keyFile, { id: null, privateKey }) };
};

test('approver keys are passphrase-protected and bound to their id and public key', () => {
  const { keyFile } = createApproverKey('alice', PASS);
  assert.ok(unlockApproverKey(keyFile, PASS));
  assert.throws(() => unlockApproverKey(keyFile, 'wrong passphrase!!'), /incorrect passphrase/);
  assert.throws(
    () => unlockApproverKey({ ...keyFile, id: 'mallory' }, PASS),
    /incorrect passphrase/,
    'id is authenticated',
  );
  const other = createApproverKey('alice', PASS).keyFile;
  assert.throws(
    () => unlockApproverKey({ ...keyFile, publicKey: other.publicKey }, PASS),
    /incorrect passphrase/,
  );
  assert.throws(
    () =>
      unlockApproverKey({ ...keyFile, cipher: { ...keyFile.cipher, ciphertext: 'AAAA' } }, PASS),
    /damaged/,
  );
  assert.throws(() => createApproverKey('alice', 'short'), new RegExp(`${MIN_PASSPHRASE_LENGTH}`));
  assert.throws(() => createApproverKey('../x', PASS), /approver id/);
  assert.equal(requireApproverId('ab'), 'ab');
  assert.throws(() => validateApproverKeyFile(null), /invalid/);
  assert.throws(() => validateApproverKeyFile({ ...keyFile, schemaVersion: 2 }), /invalid/);
  assert.throws(() => validateApproverKeyFile({ ...keyFile, id: 'x' }), /approver id/);
  assert.doesNotMatch(JSON.stringify(keyFile), /PRIVATE KEY/, 'no plaintext private key');
});

test('trust store is a chain: self-signed root, then sponsored entries only', () => {
  const alice = root();
  const bob = createApproverKey('bob', 'bobs long passphrase');
  const bobEntry = createTrustEntry(bob.keyFile, { id: 'alice', privateKey: alice.privateKey });
  const store = { schemaVersion: 1, approvers: [alice.entry, bobEntry] };
  const ok = verifyTrustStore(store);
  assert.deepEqual([...ok.trusted.keys()], ['alice', 'bob']);
  assert.deepEqual(ok.errors, []);

  // an attacker cannot add themselves: self-signed non-first entry, unknown sponsor, tampered key
  const mallory = createApproverKey('mallory', 'mallory long passphrase');
  const selfSigned = createTrustEntry(mallory.keyFile, {
    id: null,
    privateKey: mallory.privateKey,
  });
  assert.match(
    verifyTrustStore({ ...store, approvers: [alice.entry, selfSigned] }).errors[0],
    /only the first entry may be a root/,
  );
  const unknownSponsor = createTrustEntry(mallory.keyFile, {
    id: 'ghost',
    privateKey: mallory.privateKey,
  });
  assert.match(
    verifyTrustStore({ ...store, approvers: [alice.entry, unknownSponsor] }).errors[0],
    /sponsor is not trusted/,
  );
  const forged = createTrustEntry(mallory.keyFile, { id: 'alice', privateKey: mallory.privateKey });
  const forgedResult = verifyTrustStore({ ...store, approvers: [alice.entry, forged] });
  assert.match(forgedResult.errors[0], /signature does not verify/);
  assert.equal(forgedResult.trusted.has('mallory'), false);
  assert.match(
    verifyTrustStore({
      ...store,
      approvers: [alice.entry, { ...bobEntry, publicKey: mallory.keyFile.publicKey }],
    }).errors[0],
    /signature does not verify/,
  );
  assert.match(
    verifyTrustStore({ ...store, approvers: [alice.entry, alice.entry] }).errors[0],
    /duplicate/,
  );
  assert.match(
    verifyTrustStore({ schemaVersion: 1, approvers: [{ ...alice.entry, signature: 'AAAA' }] })
      .errors[0],
    /does not verify/,
  );
  assert.match(verifyTrustStore(null).errors[0], /malformed/);
  assert.match(verifyTrustStore({ schemaVersion: 2, approvers: [] }).errors[0], /malformed/);
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const rsaEntry = {
    id: 'rsa-user',
    publicKey: rsa.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    addedBy: null,
    signature: 'AAAA',
  };
  assert.match(verifyTrustStore({ schemaVersion: 1, approvers: [rsaEntry] }).errors[0], /ed25519/);
  assert.match(
    verifyTrustStore({ schemaVersion: 1, approvers: [{ id: '../x' }] }).errors[0],
    /approver id/,
  );
  assert.equal(verifyTrustStore({ schemaVersion: 1, approvers: [] }).trusted.size, 0);
});

test('decisions verify only with a trusted approver signature bound to the exact request', () => {
  const alice = root();
  const trust = verifyTrustStore({ schemaVersion: 1, approvers: [alice.entry] });
  const req = request();
  const signed = signDecision(
    alice.privateKey,
    recordOperatorDecision(req, 'alice', 'APPROVE'),
    '2026-12-10T10:00:00.000Z',
  );
  assert.deepEqual(verifySignedDecision(trust.trusted, req, signed), { ok: true });
  assert.equal(signed.signature.signedAt, '2026-12-10T10:00:00.000Z');
  assert.ok(
    signDecision(alice.privateKey, recordOperatorDecision(req, 'alice', 'DENY')).signature.signedAt,
    'default timestamp',
  );

  const reason = (decision, request2 = req, map = trust.trusted) =>
    verifySignedDecision(map, request2, decision).reason;
  assert.match(
    reason({ ...signed, decision: 'DENY' }),
    /does not verify/,
    'flipping approve to deny breaks the signature',
  );
  assert.match(
    reason({ ...signed, signature: { ...signed.signature, signedAt: '2030-01-01T00:00:00.000Z' } }),
    /does not verify/,
  );
  assert.match(reason(signed, request('other-node')), /different request/);
  assert.match(reason({ ...signed, signature: undefined }), /not signed/);
  assert.match(
    reason({ ...signed, signature: { ...signed.signature, algorithm: 'rsa' } }),
    /not signed/,
  );
  assert.match(
    reason({ ...signed, signature: { ...signed.signature, approverId: 'bob' } }),
    /does not match/,
  );
  assert.match(reason(signed, req, new Map()), /not trusted/);

  const mallory = createApproverKey('mallory', 'mallory long passphrase');
  const impostor = signDecision(
    mallory.privateKey,
    recordOperatorDecision(req, 'alice', 'APPROVE'),
  );
  assert.match(reason(impostor), /does not verify/, 'signing as alice with another key fails');

  const verifier = trustedDecisionVerifier(trust);
  assert.equal(verifier(req, signed).ok, true);
  assert.match(
    trustedDecisionVerifier({ trusted: new Map(), errors: [], revoked: [] })(req, signed).reason,
    /no trusted approvers/,
  );
});

function chain() {
  const alice = root();
  const bob = createApproverKey('bob', 'bobs long passphrase');
  const carol = createApproverKey('carol', 'carols long passphrase');
  const entries = [
    alice.entry,
    createTrustEntry(bob.keyFile, { id: 'alice', privateKey: alice.privateKey }),
    createTrustEntry(carol.keyFile, { id: 'bob', privateKey: bob.privateKey }),
  ];
  return { alice, bob, carol, entries };
}

test('revocation removes an approver and their past signatures; descendants keep their own keys', () => {
  const { alice, bob, carol, entries } = chain();
  const req = request();
  const signedByBob = signDecision(bob.privateKey, recordOperatorDecision(req, 'bob', 'APPROVE'));
  const before = verifyTrustStore({ schemaVersion: 1, approvers: entries });
  assert.equal(verifySignedDecision(before.trusted, req, signedByBob).ok, true);

  const store = {
    schemaVersion: 1,
    approvers: entries,
    revocations: [createRevocation('bob', { id: 'alice', privateKey: alice.privateKey })],
  };
  const after = verifyTrustStore(store);
  assert.deepEqual(after.errors, []);
  assert.deepEqual(after.revoked, ['bob']);
  assert.deepEqual([...after.trusted.keys()], ['alice', 'carol']);
  assert.match(verifySignedDecision(after.trusted, req, signedByBob).reason, /not trusted/);
  const signedByCarol = signDecision(
    carol.privateKey,
    recordOperatorDecision(req, 'carol', 'APPROVE'),
  );
  assert.equal(verifySignedDecision(after.trusted, req, signedByCarol).ok, true);

  // a compromised approver may retire their own key
  const self = verifyTrustStore({
    ...store,
    revocations: [createRevocation('bob', { id: 'bob', privateKey: bob.privateKey })],
  });
  assert.deepEqual(self.revoked, ['bob']);
});

test('invalid revocations are rejected and never remove anyone', () => {
  const { alice, bob, carol, entries } = chain();
  const mallory = createApproverKey('mallory', 'mallory long passphrase');
  const run = (revocations) =>
    verifyTrustStore({ schemaVersion: 1, approvers: entries, revocations });

  const rootRevoked = run([createRevocation('alice', { id: 'bob', privateKey: bob.privateKey })]);
  assert.match(rootRevoked.errors[0], /root approver cannot be revoked/);
  assert.ok(rootRevoked.trusted.has('alice'));
  assert.match(
    run([createRevocation('ghost', { id: 'alice', privateKey: alice.privateKey })]).errors[0],
    /not trusted/,
  );
  assert.match(
    run([createRevocation('bob', { id: 'mallory', privateKey: mallory.privateKey })]).errors[0],
    /revoking approver is not trusted/,
  );
  assert.match(
    run([createRevocation('bob', { id: 'alice', privateKey: mallory.privateKey })]).errors[0],
    /signature does not verify/,
  );
  const forged = {
    ...createRevocation('bob', { id: 'alice', privateKey: alice.privateKey }),
    id: 'carol',
  };
  const forgedResult = run([forged]);
  assert.match(forgedResult.errors[0], /signature does not verify/);
  assert.ok(forgedResult.trusted.has('carol'));

  // order matters: an approver revoked earlier can no longer revoke others
  const ordered = run([
    createRevocation('bob', { id: 'alice', privateKey: alice.privateKey }),
    createRevocation('carol', { id: 'bob', privateKey: bob.privateKey }),
  ]);
  assert.deepEqual(ordered.revoked, ['bob']);
  assert.match(ordered.errors[0], /revoking approver is not trusted/);
  assert.ok(ordered.trusted.has('carol'));
  assert.throws(
    () => createRevocation('../x', { id: 'alice', privateKey: carol.privateKey }),
    /approver id/,
  );
});

test('signed override grants are workflow-bound, classification-bound, fresh and from a trusted approver', () => {
  const alice = root();
  const trust = verifyTrustStore({ schemaVersion: 1, approvers: [alice.entry] });
  const now = new Date('2026-12-10T10:00:00.000Z');
  const base = {
    kind: 'EGRESS',
    workflowHash: 'a'.repeat(64),
    classification: 'INTERNAL',
    approverId: 'alice',
    signedAt: '2026-12-10T09:59:00.000Z',
    expiresAt: '2026-12-10T10:14:00.000Z',
  };
  const grant = signOverrideGrant(alice.privateKey, base);
  const expected = {
    kind: 'EGRESS',
    workflowHash: base.workflowHash,
    classification: 'INTERNAL',
    now,
  };
  assert.deepEqual(verifyOverrideGrant(trust.trusted, grant, expected), { ok: true });

  const reason = (g, e = expected, map = trust.trusted) => verifyOverrideGrant(map, g, e).reason;
  assert.match(reason({ ...grant, kind: 'BUDGET' }), /kind mismatch/);
  assert.match(reason(grant, { ...expected, workflowHash: 'b'.repeat(64) }), /different workflow/);
  assert.match(
    reason(grant, { ...expected, classification: 'CONFIDENTIAL' }),
    /different data classification/,
  );
  assert.match(reason(grant, expected, new Map()), /not trusted/);
  assert.match(
    reason(grant, { ...expected, now: new Date('2026-12-10T10:30:00.000Z') }),
    /expired/,
  );
  assert.match(
    reason(
      signOverrideGrant(alice.privateKey, {
        ...base,
        signedAt: '2026-12-10T10:30:00.000Z',
        expiresAt: '2026-12-10T10:45:00.000Z',
      }),
    ),
    /future/,
  );
  assert.match(
    reason(signOverrideGrant(alice.privateKey, { ...base, expiresAt: base.signedAt })),
    /validity window/,
  );
  assert.match(
    reason(signOverrideGrant(alice.privateKey, { ...base, signedAt: 'nope' })),
    /validity window/,
  );
  assert.match(
    reason({ ...grant, expiresAt: '2026-12-11T10:00:00.000Z' }),
    /does not verify/,
    'extending the validity breaks the signature',
  );
  const mallory = createApproverKey('mallory', 'mallory long passphrase');
  assert.match(reason(signOverrideGrant(mallory.privateKey, base)), /does not verify/);
});
