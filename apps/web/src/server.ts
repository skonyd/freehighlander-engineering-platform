import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { DASHBOARD_HTML } from './ui.js';
import { OPERATOR_AUTHORITY_PERMISSIONS_HTML } from './operator-authority-permissions-ui.js';
import { createOperatorAuthorityProfileV1 } from './operator-authority-profile.js';
import {
  createGithubExternalStatusProviderFromEnv,
  type ExternalStatusProvider,
} from './external-status.js';
import { buildManagementSnapshot } from './management.js';
import { buildOperationsConsoleSnapshot } from './operations-console.js';
import { DashboardReadModel, MissingDashboardDatabaseError } from './read-model.js';

export interface DashboardServerOptions {
  readonly databasePath?: string;
  readonly externalStatusProvider?: ExternalStatusProvider;
  /** Optional extension modules; core never depends on any specific module. */
  readonly modules?: readonly DashboardModule[];
}

export interface DashboardModuleContext {
  readonly request: IncomingMessage;
  readonly response: ServerResponse;
  readonly url: URL;
  readonly method: 'GET' | 'HEAD';
  readonly readModel: DashboardReadModel;
  readonly databasePath: string;
}

/** Return true when the request was handled; false lets core routing continue. */
export interface DashboardModule {
  readonly id: string;
  handle(context: DashboardModuleContext): Promise<boolean> | boolean;
}

export interface StartedDashboardServer {
  readonly url: string;
  close(): Promise<void>;
}

export function createDashboardServer(options: DashboardServerOptions = {}) {
  const databasePath =
    options.databasePath ??
    process.env.FREEHIGHLANDER_DB ??
    path.resolve(process.cwd(), '.freehighlander', 'runtime', 'freehighlander.sqlite');
  const readModel = new DashboardReadModel(databasePath);
  const externalStatusProvider =
    options.externalStatusProvider ?? createGithubExternalStatusProviderFromEnv();

  return createServer((request, response) => {
    void handleRequest(
      request,
      response,
      readModel,
      databasePath,
      externalStatusProvider,
      options.modules ?? [],
    );
  });
}

export async function startDashboardServer(
  options: DashboardServerOptions & { readonly host?: string; readonly port?: number } = {},
): Promise<StartedDashboardServer> {
  const host = options.host ?? process.env.FREEHIGHLANDER_HOST ?? '127.0.0.1';
  const port = options.port ?? Number(process.env.FREEHIGHLANDER_PORT ?? 4310);
  const server = createDashboardServer(options);

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('dashboard server address unavailable');

  return {
    url: `http://${host}:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

async function handleRequest(
  request: IncomingMessage,
  response: ServerResponse,
  readModel: DashboardReadModel,
  databasePath: string,
  externalStatusProvider: ExternalStatusProvider,
  modules: readonly DashboardModule[],
): Promise<void> {
  try {
    const method = request.method ?? 'GET';
    if (method !== 'GET' && method !== 'HEAD') {
      writeJson(response, 405, { error: 'read_only_dashboard', allowed: ['GET', 'HEAD'] });
      return;
    }

    const url = new URL(request.url ?? '/', 'http://localhost');

    for (const module of modules) {
      if (await module.handle({ request, response, url, method, readModel, databasePath })) return;
    }

    if (url.pathname === '/') {
      writeHtml(response, method === 'HEAD' ? '' : DASHBOARD_HTML);
      return;
    }

    if (url.pathname === '/settings/authority') {
      writeHtml(response, method === 'HEAD' ? '' : OPERATOR_AUTHORITY_PERMISSIONS_HTML);
      return;
    }

    if (url.pathname === '/api/authority-permissions/preview') {
      const toggleNames = [
        'gitWrite',
        'releaseDeploy',
        'infrastructureMutation',
        'automaticRemediation',
      ] as const;
      const invalidToggle = toggleNames.find((name) => {
        const value = url.searchParams.get(name);
        return value !== null && value !== 'true' && value !== 'false';
      });
      if (invalidToggle) {
        writeJson(response, 400, {
          error: 'invalid_authority_permission_toggle',
          field: invalidToggle,
          allowed: ['true', 'false'],
        });
        return;
      }

      const profile = createOperatorAuthorityProfileV1({
        gitWrite: url.searchParams.get('gitWrite') === 'true',
        releaseDeploy: url.searchParams.get('releaseDeploy') === 'true',
        infrastructureMutation: url.searchParams.get('infrastructureMutation') === 'true',
        automaticRemediation: url.searchParams.get('automaticRemediation') === 'true',
      });
      writeJson(response, 200, {
        profile,
        active: false,
        authority: 'NONE',
        activationRequirements: [
          'V3 authority enabled',
          'exact human approval verified',
          'SYSTEM_POLICY = ALLOW',
          'capability selected by human operator',
        ],
      });
      return;
    }

    if (url.pathname === '/api/health') {
      const health = readModel.health();
      writeJson(response, 200, {
        status: health.databaseExists ? 'ok' : 'waiting_for_database',
        mode: 'read-only',
        databasePath,
        ...health,
      });
      return;
    }

    if (url.pathname === '/api/home') {
      writeJson(response, 200, readModel.homeSnapshot());
      return;
    }

    if (url.pathname === '/api/external-status') {
      const health = readModel.health();
      const latestRun = health.databaseExists ? (readModel.listRuns(1)[0] ?? null) : null;
      writeJson(
        response,
        200,
        await externalStatusProvider.read({
          repository: latestRun?.repository ?? null,
          exactRevision: latestRun?.headSha ?? null,
          pullRequest: latestRun?.pullRequest ?? null,
        }),
      );
      return;
    }

    if (url.pathname === '/api/summary') {
      writeJson(response, 200, readModel.summary());
      return;
    }

    if (url.pathname === '/api/runs') {
      writeJson(response, 200, { runs: readModel.listRuns(readLimit(url, 100)) });
      return;
    }

    if (url.pathname === '/api/models') {
      writeJson(response, 200, { models: readModel.modelAggregates(readLimit(url, 100)) });
      return;
    }

    if (url.pathname === '/api/management') {
      writeJson(response, 200, buildManagementSnapshot(readModel, readLimit(url, 50)));
      return;
    }

    const route = parseRunRoute(url.pathname);
    if (route) {
      const limit = readLimit(url, 1_000);

      if (route.resource === 'detail') {
        const detail = readModel.runDetail(route.runId, limit);
        if (!detail) {
          writeJson(response, 404, { error: 'run_not_found', runId: route.runId });
          return;
        }
        writeJson(response, 200, detail);
        return;
      }

      if (!readModel.getRun(route.runId)) {
        writeJson(response, 404, { error: 'run_not_found', runId: route.runId });
        return;
      }

      if (route.resource === 'events') {
        writeJson(response, 200, { events: readModel.listEvents(route.runId, limit) });
        return;
      }
      if (route.resource === 'model-calls') {
        writeJson(response, 200, { modelCalls: readModel.listModelCalls(route.runId, limit) });
        return;
      }
      if (route.resource === 'artifacts') {
        writeJson(response, 200, { artifacts: readModel.listArtifacts(route.runId, limit) });
        return;
      }
    }

    writeJson(response, 404, { error: 'not_found' });
  } catch (error) {
    if (error instanceof MissingDashboardDatabaseError) {
      writeJson(response, 503, {
        error: 'database_not_ready',
        databasePath: error.filePath,
      });
      return;
    }

    const message = error instanceof Error ? error.message : 'unknown error';
    writeJson(response, 500, { error: 'dashboard_error', message });
  }
}

function parseRunRoute(pathname: string): {
  readonly runId: string;
  readonly resource: 'detail' | 'events' | 'model-calls' | 'artifacts';
} | null {
  const match = /^\/api\/runs\/([^/]+)(?:\/(events|model-calls|artifacts))?$/.exec(pathname);
  if (!match?.[1]) return null;

  return {
    runId: decodeURIComponent(match[1]),
    resource: (match[2] ?? 'detail') as 'detail' | 'events' | 'model-calls' | 'artifacts',
  };
}

export function readBoundedInteger(
  url: URL,
  name: string,
  defaultValue: number,
  minimum: number,
  maximum: number,
): number {
  const raw = url.searchParams.get(name);
  if (raw === null) return defaultValue;

  const value = Number(raw);
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  return value;
}

export function readLimit(url: URL, defaultValue: number): number {
  const raw = url.searchParams.get('limit');
  if (!raw) return defaultValue;

  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 10_000) {
    throw new Error('limit must be an integer between 1 and 10000');
  }
  return value;
}

export function writeJson(response: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
    'x-freehighlander-mode': 'read-only',
  });
  response.end(body);
}

export function writeHtml(response: ServerResponse, body: string): void {
  response.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
    'x-freehighlander-mode': 'read-only',
  });
  response.end(body);
}

const executedFile = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (executedFile === fileURLToPath(import.meta.url)) {
  const started = await startDashboardServer();
  console.log(`FreeHighlander read-only dashboard: ${started.url}`);
}
