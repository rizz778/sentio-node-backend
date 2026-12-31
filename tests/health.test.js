import test from 'node:test';
import assert from 'node:assert/strict';
import { createReadinessHandler } from '../routes/healthRouter.js';
import { recordReadinessTelemetry } from '../tracing.js';

function createMockRes() {
  const res = {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
  return res;
}

test('returns 200 ready when all dependencies are healthy', async () => {
  const handler = createReadinessHandler({
    checkMongo: async () => ({ status: 'ok', readyState: 1, latencyMs: 1.5 }),
    checkRedis: async () => ({ status: 'ok', mode: 'redis', latencyMs: 0.8 }),
    checkVectorIndex: async () => ({ status: 'ok', engine: 'atlas_vector_search', latencyMs: 2.1 }),
    checkEncryption: () => ({ status: 'ok', customKeyConfigured: true }),
    cacheTtlMs: 0,
  });

  const res = createMockRes();
  await handler({ query: {} }, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.status, 'ready');
  assert.equal(res.body.checks.mongodb.status, 'ok');
  assert.equal(res.body.checks.redis.status, 'ok');
  assert.equal(res.body.checks.vector_index.status, 'ok');
});

test('returns 503 not_ready when MongoDB fails', async () => {
  const handler = createReadinessHandler({
    checkMongo: async () => ({ status: 'fail', readyState: 0, error: 'MongoDB not connected' }),
    checkRedis: async () => ({ status: 'ok', mode: 'redis', latencyMs: 0.5 }),
    checkVectorIndex: async () => ({ status: 'ok', engine: 'atlas_vector_search', latencyMs: 1.0 }),
    checkEncryption: () => ({ status: 'ok', customKeyConfigured: true }),
    cacheTtlMs: 0,
  });

  const res = createMockRes();
  await handler({ query: {} }, res);

  assert.equal(res.statusCode, 503);
  assert.equal(res.body.status, 'not_ready');
});

test('returns 200 degraded when Redis and vector_index are in fallback mode', async () => {
  const handler = createReadinessHandler({
    checkMongo: async () => ({ status: 'ok', readyState: 1, latencyMs: 1.2 }),
    checkRedis: async () => ({ status: 'degraded', mode: 'in_memory_fallback', error: 'offline' }),
    checkVectorIndex: async () => ({ status: 'degraded', engine: 'in_memory_fallback' }),
    checkEncryption: () => ({ status: 'ok', customKeyConfigured: true }),
    cacheTtlMs: 0,
  });

  const res = createMockRes();
  await handler({ query: {} }, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.status, 'degraded');
  assert.equal(res.body.checks.redis.mode, 'in_memory_fallback');
  assert.equal(res.body.checks.vector_index.engine, 'in_memory_fallback');
});

test('returns 503 draining when graceful shutdown is in progress', async () => {
  const handler = createReadinessHandler({
    isDraining: () => true,
    checkMongo: async () => ({ status: 'ok' }),
    checkRedis: async () => ({ status: 'ok' }),
    checkVectorIndex: async () => ({ status: 'ok' }),
    checkEncryption: () => ({ status: 'ok' }),
  });

  const res = createMockRes();
  await handler({ query: {} }, res);

  assert.equal(res.statusCode, 503);
  assert.equal(res.body.status, 'draining');
});

test('caches readiness probe results within cacheTtlMs and bypasses with ?fresh=true', async () => {
  let mongoCalls = 0;
  const handler = createReadinessHandler({
    checkMongo: async () => {
      mongoCalls += 1;
      return { status: 'ok', readyState: 1, latencyMs: 1.0 };
    },
    checkRedis: async () => ({ status: 'ok', mode: 'redis' }),
    checkVectorIndex: async () => ({ status: 'ok', engine: 'atlas_vector_search' }),
    checkEncryption: () => ({ status: 'ok', customKeyConfigured: true }),
    cacheTtlMs: 5000,
  });

  const res1 = createMockRes();
  await handler({ query: {} }, res1);
  const res2 = createMockRes();
  await handler({ query: {} }, res2);
  assert.equal(mongoCalls, 1);

  const res3 = createMockRes();
  await handler({ query: { fresh: 'true' } }, res3);
  assert.equal(mongoCalls, 2);
});

test('invokes telemetry callback safely even when OTel export is disabled', async () => {
  const snapshots = [];
  const handler = createReadinessHandler({
    checkMongo: async () => ({ status: 'ok', readyState: 1, latencyMs: 2.2 }),
    checkRedis: async () => ({ status: 'degraded', mode: 'in_memory_fallback', latencyMs: 0.5 }),
    checkVectorIndex: async () => ({ status: 'ok', engine: 'atlas_vector_search', latencyMs: 3.1 }),
    checkEncryption: () => ({ status: 'ok', customKeyConfigured: true }),
    onEvaluated: (snapshot) => {
      snapshots.push(snapshot);
      recordReadinessTelemetry(snapshot);
    },
    cacheTtlMs: 0,
  });

  const res = createMockRes();
  await handler({ query: {} }, res);
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0].status, 'degraded');
});
