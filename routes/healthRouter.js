import express from 'express';
import mongoose from 'mongoose';
import { pingRedis } from '../config/redis.js';
import { isAtlasVectorIndexReady } from '../controllers/episodeController.js';
import { getEncryptionStatus } from '../config/encrypt.js';

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timeout (${ms}ms)`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Builds the Node.js readiness probe handler with injectable dependencies for unit testing.
 * Hard dependencies (503 on failure): draining flag, mongodb ping, encryption key buffer.
 * Soft dependencies (200 degraded on failure): redis, episode_vector_index.
 */
export function createReadinessHandler({
  checkMongo,
  checkRedis,
  checkVectorIndex,
  checkEncryption,
  isDraining = () => false,
  cacheTtlMs = 3000,
} = {}) {
  let cachedResult = null;
  let cachedAt = 0;

  return async (req, res) => {
    if (isDraining()) {
      return res.status(503).json({
        status: 'draining',
        service: 'sentio-node-backend',
        timestamp: new Date().toISOString(),
        checks: { draining: { status: 'fail', reason: 'Graceful shutdown in progress' } },
      });
    }

    const skipCache = req.query?.fresh === 'true';
    const now = Date.now();
    if (!skipCache && cachedResult && now - cachedAt < cacheTtlMs) {
      return res.status(cachedResult.httpStatus).json(cachedResult.body);
    }

    const mongoFn =
      checkMongo ||
      (async () => {
        const start = performance.now();
        if (mongoose.connection.readyState !== 1 || !mongoose.connection.db) {
          return {
            status: 'fail',
            readyState: mongoose.connection.readyState,
            latencyMs: Number((performance.now() - start).toFixed(2)),
            error: 'MongoDB not connected',
          };
        }
        try {
          await withTimeout(mongoose.connection.db.admin().ping(), 1000, 'MongoDB ping');
          return {
            status: 'ok',
            readyState: mongoose.connection.readyState,
            latencyMs: Number((performance.now() - start).toFixed(2)),
          };
        } catch (err) {
          return {
            status: 'fail',
            readyState: mongoose.connection.readyState,
            latencyMs: Number((performance.now() - start).toFixed(2)),
            error: err.message,
          };
        }
      });

    const redisFn = checkRedis || (() => pingRedis(500));

    const vectorFn =
      checkVectorIndex ||
      (async () => {
        const start = performance.now();
        try {
          const ready = await withTimeout(isAtlasVectorIndexReady(), 1000, 'Vector index check');
          return {
            status: ready ? 'ok' : 'degraded',
            engine: ready ? 'atlas_vector_search' : 'in_memory_fallback',
            latencyMs: Number((performance.now() - start).toFixed(2)),
          };
        } catch (err) {
          return {
            status: 'degraded',
            engine: 'in_memory_fallback',
            latencyMs: Number((performance.now() - start).toFixed(2)),
            error: err.message,
          };
        }
      });

    const encryptionFn = checkEncryption || getEncryptionStatus;

    const [mongoCheck, redisCheck, vectorCheck, encryptionCheck] = await Promise.all([
      mongoFn(),
      redisFn(),
      vectorFn(),
      Promise.resolve(encryptionFn()),
    ]);

    const checks = {
      mongodb: mongoCheck,
      encryption: encryptionCheck,
      redis: redisCheck,
      vector_index: vectorCheck,
    };

    const hardFailed = mongoCheck.status !== 'ok' || encryptionCheck.status === 'error';
    const anyDegraded =
      !hardFailed &&
      (redisCheck.status !== 'ok' || vectorCheck.status !== 'ok' || encryptionCheck.status === 'degraded');

    const status = hardFailed ? 'not_ready' : anyDegraded ? 'degraded' : 'ready';
    const httpStatus = hardFailed ? 503 : 200;

    const body = {
      status,
      service: 'sentio-node-backend',
      timestamp: new Date().toISOString(),
      checks,
    };

    cachedResult = { httpStatus, body };
    cachedAt = Date.now();

    return res.status(httpStatus).json(body);
  };
}

export function createHealthRouter({ isDraining = () => false } = {}) {
  const router = express.Router();

  // Lightweight liveness probe: confirms the Express process is alive
  router.get('/health', (req, res) => {
    res.status(200).json({
      status: 'healthy',
      service: 'sentio-node-backend',
      uptimeSeconds: Math.floor(process.uptime()),
      mongodb: mongoose.connection.readyState === 1 ? 'connected' : 'disconnected',
    });
  });

  // Deep readiness probe: gates on MongoDB + encryption, flags Redis/vector fallback as degraded
  router.get('/ready', createReadinessHandler({ isDraining }));

  return router;
}

