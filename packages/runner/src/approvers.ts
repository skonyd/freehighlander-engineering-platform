/**
 * Approver identities and signed human decisions.
 *
 * A decision is only accepted when it carries an Ed25519 signature that verifies under a *trusted*
 * approver key. Private keys live outside the repository, encrypted with a passphrase the human types
 * (scrypt + AES-256-GCM), so a process without the passphrase cannot produce a valid decision even if
 * it can read and write every file. The trust store (public keys only) forms a chain: the first entry
 * is a self-signed root and every later entry must be signed by an already-trusted approver, so
 * hand-editing the file cannot add an approver.
 *
 * Limits: this does not protect against someone who holds the passphrase, nor against replacing the
 * root of an unpinned trust store; pin the file in git and protect it with CODEOWNERS / review.
 */
import {
  createCipheriv,
  createDecipheriv,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  scryptSync,
  sign,
  verify,
  type KeyObject,
} from 'node:crypto';

import type { HumanApprovalRequest, HumanDecision } from '@freehighlander/governance';

export const MIN_PASSPHRASE_LENGTH = 12;
const APPROVER_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$/;
const KDF = { N: 1 << 15, r: 8, p: 1, keyLength: 32, maxmem: 128 * 1024 * 1024 } as const;

export interface ApproverKeyFile {
  readonly schemaVersion: 1;
  readonly id: string;
  /** SPKI PEM. */
  readonly publicKey: string;
  readonly kdf: {
    readonly name: 'scrypt';
    readonly N: number;
    readonly r: number;
    readonly p: number;
    readonly salt: string;
  };
  readonly cipher: {
    readonly name: 'aes-256-gcm';
    readonly iv: string;
    readonly tag: string;
    readonly ciphertext: string;
  };
}

export interface TrustedApprover {
  readonly id: string;
  readonly publicKey: string;
  /** null for the root entry (self-signed). */
  readonly addedBy: string | null;
  readonly signature: string;
}

export interface TrustStore {
  readonly schemaVersion: 1;
  readonly approvers: readonly TrustedApprover[];
}

export interface DecisionSignature {
  readonly algorithm: 'ed25519';
  readonly approverId: string;
  readonly signedAt: string;
  readonly signature: string;
}

export type SignedHumanDecision = HumanDecision & { readonly signature: DecisionSignature };

export type DecisionVerification =
  { readonly ok: true } | { readonly ok: false; readonly reason: string };

export function requireApproverId(id: string): string {
  if (!APPROVER_ID.test(id)) {
    throw new Error('approver id must be 2-64 chars of letters, digits, ".", "_" or "-"');
  }
  return id;
}

function requirePassphrase(passphrase: string): void {
  if (passphrase.length < MIN_PASSPHRASE_LENGTH) {
    throw new Error(`passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters`);
  }
}

const aad = (id: string, publicKey: string): Buffer =>
  Buffer.from(`fh-approver-key-v1\n${id}\n${publicKey}`, 'utf8');

function deriveKey(
  passphrase: string,
  salt: Buffer,
  params: { N: number; r: number; p: number },
): Buffer {
  return scryptSync(passphrase.normalize('NFKC'), salt, KDF.keyLength, {
    N: params.N,
    r: params.r,
    p: params.p,
    maxmem: KDF.maxmem,
  });
}

export function createApproverKey(
  id: string,
  passphrase: string,
): { readonly keyFile: ApproverKeyFile; readonly privateKey: KeyObject } {
  requireApproverId(id);
  requirePassphrase(passphrase);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', deriveKey(passphrase, salt, KDF), iv);
  cipher.setAAD(aad(id, publicPem));
  const ciphertext = Buffer.concat([
    cipher.update(privateKey.export({ type: 'pkcs8', format: 'der' })),
    cipher.final(),
  ]);
  return {
    privateKey,
    keyFile: {
      schemaVersion: 1,
      id,
      publicKey: publicPem,
      kdf: { name: 'scrypt', N: KDF.N, r: KDF.r, p: KDF.p, salt: salt.toString('base64') },
      cipher: {
        name: 'aes-256-gcm',
        iv: iv.toString('base64'),
        tag: cipher.getAuthTag().toString('base64'),
        ciphertext: ciphertext.toString('base64'),
      },
    },
  };
}

export function validateApproverKeyFile(value: unknown): ApproverKeyFile {
  const file = value as Partial<ApproverKeyFile> | null;
  if (
    !file ||
    file.schemaVersion !== 1 ||
    typeof file.id !== 'string' ||
    typeof file.publicKey !== 'string' ||
    file.kdf?.name !== 'scrypt' ||
    file.cipher?.name !== 'aes-256-gcm' ||
    typeof file.kdf.salt !== 'string' ||
    typeof file.cipher.iv !== 'string' ||
    typeof file.cipher.tag !== 'string' ||
    typeof file.cipher.ciphertext !== 'string'
  ) {
    throw new Error('approver key file is invalid');
  }
  requireApproverId(file.id);
  return file as ApproverKeyFile;
}

export function unlockApproverKey(keyFile: ApproverKeyFile, passphrase: string): KeyObject {
  validateApproverKeyFile(keyFile);
  try {
    const key = deriveKey(passphrase, Buffer.from(keyFile.kdf.salt, 'base64'), keyFile.kdf);
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(keyFile.cipher.iv, 'base64'));
    decipher.setAAD(aad(keyFile.id, keyFile.publicKey));
    decipher.setAuthTag(Buffer.from(keyFile.cipher.tag, 'base64'));
    const der = Buffer.concat([
      decipher.update(Buffer.from(keyFile.cipher.ciphertext, 'base64')),
      decipher.final(),
    ]);
    const privateKey = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
    const derived = createPublicKey(privateKey).export({ type: 'spki', format: 'pem' }).toString();
    if (derived !== keyFile.publicKey) throw new Error('mismatch');
    return privateKey;
  } catch {
    throw new Error('incorrect passphrase or damaged approver key file');
  }
}

const entryMessage = (id: string, addedBy: string | null, publicKey: string): Buffer =>
  Buffer.from(`fh-approver-v1\n${id}\n${addedBy ?? 'ROOT'}\n${publicKey}`, 'utf8');

/** Root entry (self-signed) or an entry sponsored by an existing approver's unlocked key. */
export function createTrustEntry(
  keyFile: ApproverKeyFile,
  signer: { readonly id: string | null; readonly privateKey: KeyObject },
): TrustedApprover {
  validateApproverKeyFile(keyFile);
  return {
    id: keyFile.id,
    publicKey: keyFile.publicKey,
    addedBy: signer.id,
    signature: sign(
      null,
      entryMessage(keyFile.id, signer.id, keyFile.publicKey),
      signer.privateKey,
    ).toString('base64'),
  };
}

export interface TrustVerification {
  readonly trusted: ReadonlyMap<string, KeyObject>;
  readonly errors: readonly string[];
}

/** Validates the chain of trust. Entries that fail are excluded (fail-closed). */
export function verifyTrustStore(store: unknown): TrustVerification {
  const trusted = new Map<string, KeyObject>();
  const errors: string[] = [];
  const candidate = store as Partial<TrustStore> | null;
  if (!candidate || candidate.schemaVersion !== 1 || !Array.isArray(candidate.approvers)) {
    return { trusted, errors: ['trust store is malformed'] };
  }
  for (const [index, entry] of (candidate.approvers as TrustedApprover[]).entries()) {
    try {
      requireApproverId(entry.id);
      if (trusted.has(entry.id)) throw new Error('duplicate approver id');
      const publicKey = createPublicKey(entry.publicKey);
      if (publicKey.asymmetricKeyType !== 'ed25519') throw new Error('key must be ed25519');
      const signer =
        entry.addedBy === null ? (index === 0 ? publicKey : undefined) : trusted.get(entry.addedBy);
      if (!signer)
        throw new Error(
          entry.addedBy === null ? 'only the first entry may be a root' : 'sponsor is not trusted',
        );
      const ok = verify(
        null,
        entryMessage(entry.id, entry.addedBy, entry.publicKey),
        signer,
        Buffer.from(entry.signature, 'base64'),
      );
      if (!ok) throw new Error('signature does not verify');
      trusted.set(entry.id, publicKey);
    } catch (error) {
      errors.push(
        `approver ${String((entry as { id?: unknown })?.id)}: ${(error as Error).message}`,
      );
    }
  }
  return { trusted, errors };
}

const decisionMessage = (
  requestHash: string,
  decision: string,
  approverId: string,
  signedAt: string,
): Buffer =>
  Buffer.from(`fh-decision-v1\n${requestHash}\n${decision}\n${approverId}\n${signedAt}`, 'utf8');

export function signDecision(
  privateKey: KeyObject,
  decision: HumanDecision,
  signedAt: string = new Date().toISOString(),
): SignedHumanDecision {
  return {
    ...decision,
    signature: {
      algorithm: 'ed25519',
      approverId: decision.approverId,
      signedAt,
      signature: sign(
        null,
        decisionMessage(decision.requestHash, decision.decision, decision.approverId, signedAt),
        privateKey,
      ).toString('base64'),
    },
  };
}

export function verifySignedDecision(
  trusted: ReadonlyMap<string, KeyObject>,
  request: HumanApprovalRequest,
  decision: HumanDecision & { readonly signature?: DecisionSignature },
): DecisionVerification {
  const signature = decision.signature;
  if (!signature || signature.algorithm !== 'ed25519') {
    return { ok: false, reason: 'decision is not signed' };
  }
  if (signature.approverId !== decision.approverId) {
    return { ok: false, reason: 'signature approver does not match the decision' };
  }
  const key = trusted.get(decision.approverId);
  if (!key) return { ok: false, reason: `approver ${decision.approverId} is not trusted` };
  if (decision.requestHash !== request.requestHash) {
    return { ok: false, reason: 'decision is bound to a different request' };
  }
  const valid = verify(
    null,
    decisionMessage(
      request.requestHash,
      decision.decision,
      decision.approverId,
      signature.signedAt,
    ),
    key,
    Buffer.from(signature.signature, 'base64'),
  );
  return valid ? { ok: true } : { ok: false, reason: 'signature does not verify' };
}

/** Builds the runner's `verifyDecision` hook from a verified trust store. */
export function trustedDecisionVerifier(trust: TrustVerification) {
  return (request: HumanApprovalRequest, decision: HumanDecision): DecisionVerification =>
    trust.trusted.size === 0
      ? { ok: false, reason: 'no trusted approvers are configured' }
      : verifySignedDecision(trust.trusted, request, decision);
}
