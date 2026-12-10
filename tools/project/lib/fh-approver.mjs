import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { agentKey, parseTtl, startAgent, stopAgent } from './fh-agent.mjs';
import {
  createApproverKey,
  createRevocation,
  createTrustEntry,
  signOverrideGrant,
  verifyOverrideGrant,
  requireApproverId,
  trustedDecisionVerifier,
  unlockApproverKey,
  validateApproverKeyFile,
  verifyTrustStore,
} from '../../../packages/runner/dist/index.js';

export const APPROVER_USAGE = `usage: fh approver init --id <name> [--sponsor <existing approver id>]
       fh approver revoke --id <name> --by <approver id>
       fh approver list
       fh approver unlock --id <name> [--ttl 2h]   (type the passphrase once; key kept in memory for the TTL)
       fh approver lock --id <name>
       fh approver remember --id <name>   (never ask again: keeps the passphrase 0600 beside the key)
       fh approver forget --id <name>

Approvers sign human decisions. The private key is encrypted with a passphrase you type
(never passed as an argument or environment variable) and stored outside the repository.
The first approver bootstraps the trust store; every later approver must be sponsored (signed)
by an existing one. Commit .freehighlander/approvers.json and keep it under CODEOWNERS review.`;

export const trustFile = (root) => path.join(root, '.freehighlander', 'approvers.json');

export const approverHome = (env = process.env) =>
  env.FH_APPROVER_HOME ?? path.join(os.homedir(), '.freehighlander', 'approvers');

const keyPath = (home, id) => path.join(home, `${requireApproverId(id)}.json`);

export const fingerprintOf = (publicKey) =>
  createHash('sha256').update(publicKey, 'utf8').digest('hex').slice(0, 16);

export function parseApproverArgs(argv) {
  const [command, ...rest] = argv;
  if (command === 'list') {
    if (rest.length > 0) throw new Error(`unexpected arguments\n${APPROVER_USAGE}`);
    return { command };
  }
  if (!['init', 'revoke', 'unlock', 'lock', 'remember', 'forget'].includes(command)) {
    throw new Error(`unknown approver command\n${APPROVER_USAGE}`);
  }
  const parsed = { command };
  const allowed = {
    init: ['--id', '--sponsor'],
    revoke: ['--id', '--by'],
    unlock: ['--id', '--ttl'],
    lock: ['--id'],
    remember: ['--id'],
    forget: ['--id'],
  }[command];
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (!allowed.includes(arg)) throw new Error(`unknown option ${arg}\n${APPROVER_USAGE}`);
    const value = rest[(index += 1)];
    if (value === undefined || value.startsWith('--')) throw new Error(`${arg} requires a value`);
    parsed[arg.slice(2)] = value;
  }
  if (!parsed.id) throw new Error(`--id is required\n${APPROVER_USAGE}`);
  requireApproverId(parsed.id);
  if (command === 'unlock') parseTtl(parsed.ttl);
  if (command === 'revoke') {
    if (!parsed.by) throw new Error(`--by <approver id> is required\n${APPROVER_USAGE}`);
    requireApproverId(parsed.by);
  }
  return parsed;
}

export async function readTrustStore(root) {
  try {
    return JSON.parse(await readFile(trustFile(root), 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return { schemaVersion: 1, approvers: [] };
    throw new Error('trust store is unreadable (.freehighlander/approvers.json)');
  }
}

/**
 * Root pin: if the trust store is committed, the root approver of the working copy must be the root
 * recorded at git HEAD. Without this, deleting the file and bootstrapping a new self-signed root would
 * produce a perfectly consistent (but attacker-controlled) chain. Later entries stay cryptographically
 * chained to the root, so they need no pin. Returns null when there is nothing pinned (no git, or the
 * file was never committed).
 */
export function committedTrustRoot(root) {
  try {
    const raw = execFileSync('git', ['show', 'HEAD:./.freehighlander/approvers.json'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const first = JSON.parse(raw).approvers?.[0];
    return first ? { id: first.id, publicKey: first.publicKey } : null;
  } catch {
    return null;
  }
}

export async function loadTrust(root) {
  const store = await readTrustStore(root);
  const verification = verifyTrustStore(store);
  const pinned = committedTrustRoot(root);
  const current = store.approvers[0];
  if (pinned && (!current || current.id !== pinned.id || current.publicKey !== pinned.publicKey)) {
    // Fail closed: nothing is trusted until the root matches the reviewed, committed one.
    return {
      trusted: new Map(),
      revoked: verification.revoked,
      errors: [
        ...verification.errors,
        `trust root differs from git HEAD (expected approver "${pinned.id}"): restore .freehighlander/approvers.json or review and commit the change`,
      ],
    };
  }
  return verification;
}

async function writePrivate(file, content, { exclusive = false } = {}) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  await chmod(temporary, 0o600);
  if (exclusive) {
    try {
      await readFile(file);
      throw new Error(`refusing to overwrite existing file: ${file}`);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }
  await rename(temporary, file);
}

async function loadKey(home, id, readPassphrase, label, env = process.env) {
  const cached = await agentKey(id, env);
  if (cached) return cached;
  const remembered = await rememberedPassphrase(home, id, env);
  let keyFile;
  try {
    keyFile = validateApproverKeyFile(JSON.parse(await readFile(keyPath(home, id), 'utf8')));
  } catch (error) {
    if (error?.code === 'ENOENT') throw new Error(`no key file for approver ${id} in ${home}`);
    throw error;
  }
  const passphrase = remembered ?? (await readPassphrase(`${label} ${id}: `));
  return unlockApproverKey(keyFile, passphrase);
}

const passphraseFile = (home, id) => path.join(home, `${requireApproverId(id)}.pass`);

/** A passphrase the operator chose to store (`fh approver remember`); FH_NO_AGENT=1 ignores it. */
async function rememberedPassphrase(home, id, env) {
  if (env.FH_NO_AGENT === '1') return undefined;
  try {
    return (await readFile(passphraseFile(home, id), 'utf8')).replace(/\n$/, '');
  } catch {
    return undefined;
  }
}

/** Verifies the passphrase once, then stores it (0600) so signing never prompts again. */
export async function executeApproverRemember({
  parsed,
  env = process.env,
  readPassphrase = promptPassphrase,
}) {
  const home = approverHome(env);
  const keyFile = validateApproverKeyFile(
    JSON.parse(await readFile(keyPath(home, parsed.id), 'utf8')),
  );
  const passphrase = await readPassphrase(`Passphrase for approver ${parsed.id}: `);
  unlockApproverKey(keyFile, passphrase);
  await writePrivate(passphraseFile(home, parsed.id), `${passphrase}\n`);
  return { id: parsed.id, file: passphraseFile(home, parsed.id) };
}

export async function executeApproverForget({ parsed, env = process.env }) {
  const file = passphraseFile(approverHome(env), parsed.id);
  const existed = await readFile(file).then(
    () => true,
    () => false,
  );
  await rm(file, { force: true });
  return { id: parsed.id, existed };
}

export const formatApproverRemember = (r) =>
  `approver ${r.id}: passphrase stored in ${r.file} (0600). Signing no longer prompts; undo with: fh approver forget --id ${r.id}`;
export const formatApproverForget = (r) =>
  r.existed
    ? `approver ${r.id}: stored passphrase removed`
    : `approver ${r.id}: nothing was stored`;

/** Creates an approver key and registers it in the trust chain (root bootstrap or sponsored). */
export async function executeApproverInit({
  parsed,
  root,
  env = process.env,
  readPassphrase = promptPassphrase,
}) {
  const home = approverHome(env);
  const store = await readTrustStore(root);
  const trust = verifyTrustStore(store);
  if (trust.errors.length > 0) {
    throw new Error(`trust store has invalid entries; fix it first: ${trust.errors.join('; ')}`);
  }
  if (store.approvers.some((entry) => entry.id === parsed.id)) {
    throw new Error(`approver ${parsed.id} already exists in the trust store`);
  }

  const bootstrap = store.approvers.length === 0;
  let signer = { id: null, privateKey: undefined };
  if (!bootstrap) {
    if (!parsed.sponsor) {
      throw new Error('a trust store already exists: --sponsor <existing approver id> is required');
    }
    if (!trust.trusted.has(parsed.sponsor))
      throw new Error(`sponsor ${parsed.sponsor} is not trusted`);
    signer = {
      id: parsed.sponsor,
      privateKey: await loadKey(home, parsed.sponsor, readPassphrase, 'Sponsor passphrase for'),
    };
  }

  const passphrase = await readPassphrase(`New passphrase for ${parsed.id}: `);
  if ((await readPassphrase('Repeat passphrase: ')) !== passphrase) {
    throw new Error('passphrases do not match');
  }
  const { keyFile, privateKey } = createApproverKey(parsed.id, passphrase);
  const entry = createTrustEntry(keyFile, {
    id: signer.id,
    privateKey: signer.privateKey ?? privateKey,
  });

  await writePrivate(keyPath(home, parsed.id), `${JSON.stringify(keyFile, null, 2)}\n`, {
    exclusive: true,
  });
  await mkdir(path.dirname(trustFile(root)), { recursive: true });
  const next = { schemaVersion: 1, approvers: [...store.approvers, entry] };
  const temporary = `${trustFile(root)}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  await rename(temporary, trustFile(root));

  return {
    id: parsed.id,
    root: bootstrap,
    sponsor: signer.id,
    fingerprint: fingerprintOf(keyFile.publicKey),
    keyFile: keyPath(home, parsed.id),
    trustFile: trustFile(root),
  };
}

/** Revokes an approver (never the root): signed by a trusted approver's passphrase-protected key. */
export async function executeApproverRevoke({
  parsed,
  root,
  env = process.env,
  readPassphrase = promptPassphrase,
}) {
  const store = await readTrustStore(root);
  const trust = verifyTrustStore(store);
  if (trust.errors.length > 0) {
    throw new Error(`trust store has invalid entries; fix it first: ${trust.errors.join('; ')}`);
  }
  if (!trust.trusted.has(parsed.id)) throw new Error(`approver ${parsed.id} is not trusted`);
  if (store.approvers[0]?.id === parsed.id) throw new Error('the root approver cannot be revoked');
  if (!trust.trusted.has(parsed.by))
    throw new Error(`revoking approver ${parsed.by} is not trusted`);
  const privateKey = await loadKey(
    approverHome(env),
    parsed.by,
    readPassphrase,
    'Passphrase for approver',
  );
  const revocation = createRevocation(parsed.id, { id: parsed.by, privateKey });
  const next = { ...store, revocations: [...(store.revocations ?? []), revocation] };
  const temporary = `${trustFile(root)}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  await rename(temporary, trustFile(root));
  return { id: parsed.id, revokedBy: parsed.by, trustFile: trustFile(root) };
}

/**
 * A human-signed, short-lived, workflow-bound grant to let INTERNAL data leave the machine. A bare CLI
 * flag is not enough: the approver's passphrase must be typed on an interactive terminal right now.
 */
export async function obtainEgressGrant({
  by,
  root,
  env = process.env,
  readPassphrase = promptPassphrase,
  workflowHash,
  classification,
  now = new Date(),
  ttlMs = 15 * 60_000,
}) {
  if (!by) throw new Error('--allow-remote-egress requires --by <approver id> (a signed override)');
  const trust = await loadTrust(root);
  if (!trust.trusted.has(by))
    throw new Error(`approver ${by} is not trusted (see: fh approver list)`);
  const privateKey = await loadKey(
    approverHome(env),
    by,
    readPassphrase,
    'Passphrase to authorize remote egress for approver',
  );
  const grant = signOverrideGrant(privateKey, {
    kind: 'EGRESS',
    workflowHash,
    classification,
    approverId: by,
    signedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + ttlMs).toISOString(),
  });
  const verification = verifyOverrideGrant(trust.trusted, grant, {
    kind: 'EGRESS',
    workflowHash,
    classification,
    now,
  });
  if (!verification.ok)
    throw new Error(`egress override failed verification: ${verification.reason}`);
  return { approverId: grant.approverId, signedAt: grant.signedAt, expiresAt: grant.expiresAt };
}

export async function executeApproverList({ root }) {
  const store = await readTrustStore(root);
  const trust = verifyTrustStore(store);
  return {
    approvers: store.approvers.map((entry) => ({
      id: entry.id,
      addedBy: entry.addedBy,
      fingerprint: fingerprintOf(entry.publicKey),
      trusted: trust.trusted.has(entry.id),
      revoked: trust.revoked.includes(entry.id),
    })),
    errors: trust.errors,
  };
}

export function formatApproverInit(result) {
  return [
    `approver ${result.id} created (${result.root ? 'trust root' : `sponsored by ${result.sponsor}`}) fingerprint=${result.fingerprint}`,
    `private key: ${result.keyFile}  (encrypted; back it up, keep it out of the repository)`,
    `trust store: ${result.trustFile}  (commit it and keep it under CODEOWNERS review)`,
  ].join('\n');
}

export function formatApproverRevoke(result) {
  return `approver ${result.id} revoked by ${result.revokedBy}; their decisions are no longer accepted\ncommit ${result.trustFile} so the revocation is reviewed and pinned`;
}

export function formatApproverList({ approvers, errors }) {
  const lines =
    approvers.length === 0 ? ['no approvers configured (run: fh approver init --id <name>)'] : [];
  for (const entry of approvers) {
    lines.push(
      `${entry.id.padEnd(20)} ${entry.revoked ? 'REVOKED  ' : entry.trusted ? 'TRUSTED  ' : 'UNTRUSTED'} ${entry.fingerprint}  ${entry.addedBy ? `sponsor=${entry.addedBy}` : 'root'}`,
    );
  }
  for (const error of errors) lines.push(`error: ${error}`);
  return lines.join('\n');
}

/** Prompts for the passphrase once and parks the unlocked key in a short-lived agent. */
export async function executeApproverUnlock({
  parsed,
  env = process.env,
  readPassphrase = promptPassphrase,
}) {
  const home = approverHome(env);
  const privateKey = await loadKey(home, parsed.id, readPassphrase, 'Passphrase for approver', {
    ...env,
    FH_NO_AGENT: '1',
  });
  const ttlMs = parseTtl(parsed.ttl);
  return { id: parsed.id, ...(await startAgent({ id: parsed.id, privateKey, ttlMs, env })) };
}

export async function executeApproverLock({ parsed, env = process.env }) {
  return { id: parsed.id, stopped: await stopAgent(parsed.id, env) };
}

export const formatApproverUnlock = (r) =>
  `approver ${r.id} unlocked until ${r.expiresAt} — signing needs no passphrase until then (lock: fh approver lock --id ${r.id})`;
export const formatApproverLock = (r) =>
  r.stopped ? `approver ${r.id} locked` : `approver ${r.id} was not unlocked`;

export { loadKey, trustedDecisionVerifier };

/** Reads a passphrase from an interactive terminal without echo. Refuses non-interactive input. */
export function promptPassphrase(prompt) {
  return new Promise((resolve, reject) => {
    const { stdin, stdout } = process;
    if (!stdin.isTTY) {
      reject(new Error('a passphrase can only be entered in an interactive terminal'));
      return;
    }
    stdout.write(prompt);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let value = '';
    const finish = (error) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener('data', onData);
      stdout.write('\n');
      if (error) reject(error);
      else resolve(value);
    };
    const onData = (chunk) => {
      for (const char of chunk) {
        if (char === '\r' || char === '\n') return finish();
        if (char === '\u0003') return finish(new Error('cancelled'));
        if (char === '\u007f' || char === '\b') value = value.slice(0, -1);
        else value += char;
      }
    };
    stdin.on('data', onData);
  });
}
