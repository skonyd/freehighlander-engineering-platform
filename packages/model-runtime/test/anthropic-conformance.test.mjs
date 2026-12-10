import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';

import { AnthropicProviderAdapter, AnthropicProviderInvocationError } from '../dist/index.js';
import { runProviderAdapterConformance } from './provider-conformance.mjs';

async function createHarness(mode, adapterOverrides = {}) {
  const timers = new Set();
  const seen = [];
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      seen.push({ url: request.url, method: request.method, headers: request.headers, body });
      if (mode === 'transport-failure') return request.socket.destroy();

      if (request.url.startsWith('/v1/models')) {
        if (mode === 'unhealthy') {
          response.writeHead(503, { 'content-type': 'application/json' });
          return response.end('{"error":{"message":"down"}}');
        }
        response.writeHead(200, { 'content-type': 'application/json' });
        return response.end(
          JSON.stringify({
            data: [
              { id: 'claude-b', display_name: 'Claude B' },
              { id: 'claude-a' },
              { id: 'claude-b' },
            ],
          }),
        );
      }

      if (mode === 'timeout') {
        const timer = setTimeout(() => {
          timers.delete(timer);
          if (!response.destroyed) response.end('{}');
        }, 1_000);
        timers.add(timer);
        return undefined;
      }
      const fail = (status, text, headers = {}) => {
        response.writeHead(status, { 'content-type': 'application/json', ...headers });
        response.end(JSON.stringify({ type: 'error', error: { message: text } }));
      };
      if (mode === 'auth-failure') return fail(401, 'invalid x-api-key');
      if (mode === 'quota-failure') return fail(429, 'quota exhausted', { 'retry-after': '2' });
      if (mode === 'rate-limit-failure') return fail(429, 'rate limit reached');
      if (mode === 'provider-failure') return fail(529, 'overloaded');
      if (mode === 'credit-failure') return fail(400, 'Your credit balance is too low');
      if (mode === 'bad-request') return fail(400, 'max_tokens: must be positive');
      if (mode === 'malformed-failure') {
        response.writeHead(200, { 'content-type': 'application/json' });
        return response.end('{not-json');
      }
      if (mode === 'no-text') {
        response.writeHead(200, { 'content-type': 'application/json' });
        return response.end(JSON.stringify({ content: [{ type: 'tool_use' }] }));
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      return response.end(
        JSON.stringify({
          model: 'conformance-model-returned',
          content: [
            { type: 'text', text: 'conformance ' },
            { type: 'thinking', text: 'ignored' },
            { type: 'text', text: 'output' },
          ],
          usage: { input_tokens: 100, output_tokens: 25, cache_read_input_tokens: 40 },
        }),
      );
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const adapter = new AnthropicProviderAdapter('conformance-anthropic', {
    apiKey: 'test-key',
    baseUrl: `http://127.0.0.1:${address.port}/`,
    healthTimeoutMs: 250,
    ...adapterOverrides,
  });
  return {
    adapter,
    seen,
    close: async () => {
      for (const timer of timers) clearTimeout(timer);
      server.closeAllConnections?.();
      await new Promise((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}

test('Anthropic adapter satisfies shared provider conformance', async (t) => {
  await runProviderAdapterConformance(t, {
    expectedCapabilities: ['usage_token_breakdown'],
    expectMonotonicLatency: true,
    healthy: () => createHarness('healthy'),
    unhealthy: () => createHarness('unhealthy'),
    success: () => createHarness('success'),
    timeout: () => createHarness('timeout'),
    authFailure: () => createHarness('auth-failure'),
    quotaFailure: () => createHarness('quota-failure'),
    rateLimitFailure: () => createHarness('rate-limit-failure'),
    providerFailure: () => createHarness('provider-failure'),
    transportFailure: () => createHarness('transport-failure'),
    malformedFailure: () => createHarness('malformed-failure'),
    expectedSuccess: {
      output: 'conformance output',
      model: 'conformance-model-returned',
      usage: { inputTokens: 100, cachedInputTokens: 40, outputTokens: 25, totalTokens: 125 },
    },
  });
});

const probe = { logicalRole: 'r', input: 'hello', model: 'claude-x', timeoutMs: 2_000 };

test('Anthropic requests use the Messages API with key, version header and bounded output', async () => {
  const harness = await createHarness('success', {
    maxOutputTokens: 1234,
    anthropicVersion: '2023-06-01',
    headers: { 'x-extra': 'y' },
  });
  try {
    await harness.adapter.invoke(probe);
    const call = harness.seen.at(-1);
    assert.equal(call.url, '/v1/messages');
    assert.equal(call.headers['x-api-key'], 'test-key');
    assert.equal(call.headers['anthropic-version'], '2023-06-01');
    assert.equal(call.headers['x-extra'], 'y');
    assert.equal(call.headers.authorization, undefined, 'no bearer token');
    assert.deepEqual(JSON.parse(call.body), {
      model: 'claude-x',
      max_tokens: 1234,
      messages: [{ role: 'user', content: 'hello' }],
    });
  } finally {
    await harness.close();
  }
});

test('Anthropic failure classification keeps request errors out of the fallback chain', async () => {
  for (const [mode, kind] of [
    ['credit-failure', 'quota_exhausted'],
    ['bad-request', 'malformed_output'],
    ['no-text', 'malformed_output'],
  ]) {
    const harness = await createHarness(mode);
    try {
      await assert.rejects(
        harness.adapter.invoke(probe),
        (error) => error instanceof AnthropicProviderInvocationError && error.kind === kind,
      );
    } finally {
      await harness.close();
    }
  }
  const quota = await createHarness('quota-failure');
  try {
    await assert.rejects(
      quota.adapter.invoke(probe),
      (error) => error.retryAfterMs === 2000 && error.status === 429,
    );
  } finally {
    await quota.close();
  }
});

test('Anthropic model discovery is sorted, de-duplicated and labelled remote', async () => {
  const harness = await createHarness('healthy');
  try {
    assert.deepEqual(await harness.adapter.listModels(), [
      { modelId: 'claude-a', locality: 'REMOTE' },
      { modelId: 'claude-b', displayName: 'Claude B', locality: 'REMOTE' },
    ]);
  } finally {
    await harness.close();
  }
  const unhealthy = await createHarness('unhealthy');
  try {
    await assert.rejects(
      unhealthy.adapter.listModels(),
      (error) => error.kind === 'provider_unavailable',
    );
  } finally {
    await unhealthy.close();
  }
  const down = await createHarness('transport-failure');
  try {
    await assert.rejects(down.adapter.listModels(), (error) => error.kind === 'transport_failure');
  } finally {
    await down.close();
  }
});

test('Anthropic input validation and configuration fail closed', async () => {
  const adapter = new AnthropicProviderAdapter('anthropic-test', { apiKey: 'k' });
  await assert.rejects(adapter.invoke({ ...probe, input: '' }), /input is required/);
  await assert.rejects(adapter.invoke({ ...probe, model: '' }), /model is required/);
  await assert.rejects(adapter.invoke({ ...probe, timeoutMs: 0 }), /timeoutMs/);
  await assert.rejects(
    adapter.invoke({ ...probe, effort: 'high' }),
    /does not map reasoning effort/,
  );
  assert.throws(() => new AnthropicProviderAdapter('', { apiKey: 'k' }), /provider id/);
  assert.throws(() => new AnthropicProviderAdapter('x', { apiKey: ' ' }), /apiKey/);
  assert.throws(
    () => new AnthropicProviderAdapter('x', { apiKey: 'k', maxOutputTokens: 0 }),
    /maxOutputTokens/,
  );
  const effortOk = await createHarness('success');
  try {
    await effortOk.adapter.invoke({ ...probe, effort: 'default' });
    await effortOk.adapter.invoke({ ...probe, effort: 'none' });
  } finally {
    await effortOk.close();
  }
});
