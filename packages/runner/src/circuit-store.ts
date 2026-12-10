import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { ProviderCircuitSnapshot } from '@freehighlander/model-runtime';

export interface CircuitStore {
  load(providerId: string): ProviderCircuitSnapshot | undefined;
  save(providerId: string, snapshot: ProviderCircuitSnapshot): Promise<void>;
}

export class InMemoryCircuitStore implements CircuitStore {
  readonly #snapshots = new Map<string, ProviderCircuitSnapshot>();

  load(providerId: string): ProviderCircuitSnapshot | undefined {
    return this.#snapshots.get(providerId);
  }

  async save(providerId: string, snapshot: ProviderCircuitSnapshot): Promise<void> {
    this.#snapshots.set(providerId, snapshot);
  }
}

export interface FileCircuitStore extends CircuitStore {
  all(): Readonly<Record<string, ProviderCircuitSnapshot>>;
  /** Operator action: forget one provider's circuit (or all with `undefined`). */
  reset(providerId?: string): Promise<void>;
}

const PROVIDER_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** Circuit state shared across CLI processes. Corrupt files fail closed (error), never silently reset. */
export async function openFileCircuitStore(file: string): Promise<FileCircuitStore> {
  let snapshots: Record<string, ProviderCircuitSnapshot> = {};
  try {
    const parsed: unknown = JSON.parse(await readFile(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('shape');
    for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
      const snapshot = value as Partial<ProviderCircuitSnapshot> | null;
      if (!PROVIDER_ID.test(id) || !snapshot || typeof snapshot.state !== 'string') {
        throw new Error('shape');
      }
    }
    snapshots = parsed as Record<string, ProviderCircuitSnapshot>;
  } catch (error) {
    if ((error as { code?: string }).code !== 'ENOENT') {
      throw new Error(
        `circuit state file is unreadable or invalid: ${file} (inspect or delete it)`,
      );
    }
  }

  // Writes are serialized: parallel branches and debate participants save concurrently, and two writers
  // sharing one temporary path would delete each other's file mid-rename.
  let queue: Promise<void> = Promise.resolve();
  let counter = 0;
  const write = async (): Promise<void> => {
    await mkdir(path.dirname(file), { recursive: true });
    counter += 1;
    const temporary = `${file}.${process.pid}.${counter}.tmp`;
    await writeFile(temporary, `${JSON.stringify(snapshots, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    await chmod(temporary, 0o600);
    await rename(temporary, file);
  };
  const flush = (): Promise<void> => {
    const operation = queue.then(write);
    queue = operation.catch(() => undefined);
    return operation;
  };

  return {
    load: (providerId) => snapshots[providerId],
    all: () => ({ ...snapshots }),
    async save(providerId, snapshot) {
      snapshots = { ...snapshots, [providerId]: snapshot };
      await flush();
    },
    async reset(providerId) {
      if (providerId === undefined) {
        snapshots = {};
      } else {
        const { [providerId]: _removed, ...rest } = snapshots;
        snapshots = rest;
      }
      await flush();
    },
  };
}
