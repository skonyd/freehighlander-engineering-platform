import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { parse as parseYaml } from 'yaml';

import { OpenAiCompatibleProviderAdapter } from '../../../packages/model-runtime/dist/index.js';
import { parseDataPolicyYaml } from '../../../packages/governance/dist/index.js';
import { SqliteTelemetryStore } from '../../../packages/persistence/dist/index.js';
import {
  MockProviderAdapter,
  parseRunnableWorkflow,
  runWorkflow,
} from '../../../packages/runner/dist/index.js';
import { JsonlFileEventSink } from '../../../packages/telemetry/dist/index.js';

const USAGE = `usage: fh run <workflow.yaml|json> --task "<text>" [options]

options:
  --provider mock|openai-compatible   default: mock (offline, deterministic)
  --base-url <url>                    required for openai-compatible
  --db <path>                         default: .freehighlander/runtime/freehighlander.sqlite
  --allow-remote-egress               operator approval for INTERNAL data leaving this machine
  --json                              print the full result as JSON

env:
  FH_PROVIDER_API_KEY                 API key for openai-compatible (never passed as an argument)
  FH_PROVIDER_API_KEY_<PROVIDER_ID>   per-provider key for providers declared in the workflow file`;

export function parseFhRunArgs(argv) {
  const options = { provider: 'mock', json: false };
  const positional = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--json') {
      options.json = true;
    } else if (arg === '--allow-remote-egress') {
      options.allowRemoteEgress = true;
    } else if (['--task', '--provider', '--base-url', '--db'].includes(arg)) {
      const value = argv[(index += 1)];
      if (value === undefined || value.startsWith('--')) throw new Error(`${arg} requires a value`);
      options[arg.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = value;
    } else if (arg.startsWith('--')) {
      throw new Error(`unknown option ${arg}\n${USAGE}`);
    } else {
      positional.push(arg);
    }
  }
  if (positional.length !== 1) throw new Error(`workflow file is required\n${USAGE}`);
  if (!options.task?.trim()) throw new Error(`--task is required\n${USAGE}`);
  if (!['mock', 'openai-compatible'].includes(options.provider)) {
    throw new Error('--provider must be mock or openai-compatible');
  }
  if (options.provider === 'openai-compatible' && !options.baseUrl) {
    throw new Error('--base-url is required for the openai-compatible provider');
  }
  return { ...options, file: positional[0] };
}

export function isLocalEndpoint(baseUrl) {
  const host = new URL(baseUrl).hostname;
  return host === 'localhost' || host === '::1' || host === '[::1]' || host.startsWith('127.');
}

export async function loadWorkflowFile(file) {
  const text = await readFile(file, 'utf8');
  return parseRunnableWorkflow(file.endsWith('.json') ? JSON.parse(text) : parseYaml(text));
}

export async function executeFhRun({ parsed, root, env = process.env, now }) {
  const spec = await loadWorkflowFile(path.resolve(root, parsed.file));
  const dataPolicy = parseDataPolicyYaml(
    await readFile(path.join(root, '.freehighlander', 'data-policy.yaml'), 'utf8'),
  );
  const runtimeDir = path.join(root, '.freehighlander', 'runtime');

  let provider;
  let remote = false;
  if (parsed.provider === 'mock') {
    provider = new MockProviderAdapter();
  } else {
    remote = !isLocalEndpoint(parsed.baseUrl);
    provider = new OpenAiCompatibleProviderAdapter('openai-compatible', {
      baseUrl: parsed.baseUrl,
      modelLocality: remote ? 'REMOTE' : 'LOCAL',
      ...(env.FH_PROVIDER_API_KEY ? { apiKey: env.FH_PROVIDER_API_KEY } : {}),
    });
  }

  const providers = buildNamedProviders(spec.providers, env);

  const eventsFile = path.join(runtimeDir, 'events.jsonl');
  const result = await runWorkflow({
    spec,
    task: parsed.task,
    provider,
    providers,
    sink: new JsonlFileEventSink(eventsFile),
    dataPolicy,
    remote,
    policyApproved: parsed.allowRemoteEgress === true,
    artifactDir: path.join(runtimeDir, 'artifacts'),
    ...(now ? { now } : {}),
  });

  const databasePath =
    parsed.db ?? env.FREEHIGHLANDER_DB ?? path.join(runtimeDir, 'freehighlander.sqlite');
  const store = new SqliteTelemetryStore(databasePath);
  try {
    store.importJsonl(eventsFile);
  } finally {
    store.close();
  }
  return { result, databasePath, eventsFile };
}

export function buildNamedProviders(specs, env = process.env) {
  const providers = {};
  for (const [id, definition] of Object.entries(specs)) {
    if (definition.type === 'mock') {
      providers[id] = { adapter: new MockProviderAdapter(id, definition.failWith), remote: false };
    } else {
      const remote = !isLocalEndpoint(definition.baseUrl);
      const apiKey =
        env[`FH_PROVIDER_API_KEY_${id.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`] ??
        env.FH_PROVIDER_API_KEY;
      providers[id] = {
        adapter: new OpenAiCompatibleProviderAdapter(id, {
          baseUrl: definition.baseUrl,
          modelLocality: remote ? 'REMOTE' : 'LOCAL',
          ...(apiKey ? { apiKey } : {}),
        }),
        remote,
      };
    }
  }
  return providers;
}

export function formatRunSummary({ result, databasePath }) {
  const lines = [
    `run ${result.runId}  status=${result.status}  workflow=${result.workflowHash.slice(0, 12)}`,
  ];
  for (const node of result.nodes) {
    const note = node.detail ? `  (${node.detail})` : '';
    const artifact = node.artifactPath ? `  -> ${node.artifactPath}` : '';
    lines.push(`  ${node.state.padEnd(14)} ${node.nodeId}${note}${artifact}`);
  }
  lines.push(`inspect: npm run inspect:run -- --run ${result.runId} --db ${databasePath}`);
  lines.push('dashboard: npm run dashboard:start');
  return lines.join('\n');
}

export function runExitCode(status) {
  if (status === 'COMPLETED') return 0;
  return status === 'FAILED' ? 1 : 2;
}
