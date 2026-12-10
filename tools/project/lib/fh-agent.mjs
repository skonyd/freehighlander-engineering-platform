import { spawn } from 'node:child_process';
import { createPrivateKey } from 'node:crypto';
import { chmod, mkdir, readFile, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { requireApproverId } from '../../../packages/runner/dist/index.js';

export const MAX_TTL_MS = 8 * 60 * 60 * 1000;
export const DEFAULT_TTL_MS = 2 * 60 * 60 * 1000;

export const agentDir = (env = process.env) =>
  env.FH_AGENT_DIR ?? path.join(os.homedir(), '.freehighlander', 'agent');
export const socketPath = (env, id) => path.join(agentDir(env), `${requireApproverId(id)}.sock`);

/** `90m`, `2h` or plain minutes → milliseconds, bounded to (0, 8h]. */
export function parseTtl(value) {
  if (value === undefined) return DEFAULT_TTL_MS;
  const match = /^(\d{1,4})([mh]?)$/.exec(value);
  if (!match) throw new Error('--ttl must look like 90m or 2h');
  const ms = Number(match[1]) * (match[2] === 'h' ? 3_600_000 : 60_000);
  if (ms < 60_000 || ms > MAX_TTL_MS) throw new Error('--ttl must be between 1m and 8h');
  return ms;
}

/**
 * Starts a detached holder for an already-unlocked approver key. The key is handed over on stdin, lives
 * only in that process's memory, is served over a 0600 unix socket to the same OS user, and is dropped at
 * the TTL. The passphrase itself is never stored anywhere.
 */
export async function startAgent({ id, privateKey, ttlMs, env = process.env }) {
  const dir = agentDir(env);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  const socket = socketPath(env, id);
  await rm(socket, { force: true });
  const daemon = fileURLToPath(new URL('./fh-agent-daemon.mjs', import.meta.url));
  const child = spawn(process.execPath, [daemon, socket, String(ttlMs)], {
    detached: true,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const der = privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
  child.stdin.end(der);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('agent did not start')), 5000);
    child.stdout.once('data', () => {
      clearTimeout(timer);
      resolve();
    });
    child.once('error', reject);
  });
  child.stdout.destroy();
  child.unref();
  return { socket, expiresAt: new Date(Date.now() + ttlMs).toISOString() };
}

/** The unlocked key if an agent holds it for this approver, otherwise undefined. */
export function agentKey(id, env = process.env) {
  if (env.FH_NO_AGENT === '1') return Promise.resolve(undefined);
  return new Promise((resolve) => {
    let data = '';
    const connection = net.connect(socketPath(env, id));
    const done = (value) => {
      connection.destroy();
      resolve(value);
    };
    connection.setEncoding('utf8');
    connection.setTimeout(2000, () => done(undefined));
    connection.on('data', (chunk) => {
      data += chunk;
    });
    connection.on('error', () => done(undefined));
    connection.on('end', () => {
      try {
        done(createPrivateKey({ key: Buffer.from(data, 'base64'), format: 'der', type: 'pkcs8' }));
      } catch {
        done(undefined);
      }
    });
  });
}

/** Stops the agent for this approver (it removes its own socket). Returns whether one was running. */
export async function stopAgent(id, env = process.env) {
  const socket = socketPath(env, id);
  let pid;
  try {
    pid = Number((await readFile(`${socket}.pid`, 'utf8')).trim());
  } catch {
    return false;
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    await rm(socket, { force: true });
    await rm(`${socket}.pid`, { force: true });
    return false;
  }
  return true;
}
