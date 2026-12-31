import { initTracing, shutdownTracing, recordReadinessTelemetry } from './tracing.js';
import { observabilityConfig } from './config/observability.js';
import express from 'express';
import dotenv from 'dotenv';
import mongoose from 'mongoose';
import cors from 'cors';
import connectDB from './config/db.js';
import './config/redis.js';
import errorHandler from './middlewares/errorHandler.js';
import requestLogger from './middlewares/logger.js';
import authRouter from './routes/authRouter.js';
import chatRouter from './routes/chatRouter.js';
import profileRouter from './routes/profileRouter.js';
import episodeRouter from './routes/episodeRouter.js';
import { createHealthRouter, createReadinessEvaluator } from './routes/healthRouter.js';

// Load environment variables and initialize global OpenTelemetry before app wiring
dotenv.config();
await initTracing();

// Initialize server
const app = express();

// Connect MongoDB
connectDB();

// Enable CORS
app.use(cors());

// Global structured HTTP request logger
app.use(requestLogger);

// Middlewares
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

let isDraining = false;

const evaluateReadiness = createReadinessEvaluator({
  isDraining: () => isDraining,
  onEvaluated: recordReadinessTelemetry,
});

// Liveness (/health) & Deep Dependency Readiness (/ready)
app.use('/', createHealthRouter({ evaluateReadiness }));

app.get('/', (req, res) => {
  res.status(200).json({
    message: 'Sentio Node.js Backend (Downstream Storage Engine) is active',
  });
});

// Downstream Business Routes
app.use('/internal/users', authRouter); // For Gateway internal user creation/sync
app.use('/api/auth', authRouter);       // For proxied auth sync requests
app.use('/api/chat', chatRouter);
app.use('/api/profile', profileRouter);
app.use('/api/episodes', episodeRouter);

// Global Error Handler
app.use(errorHandler);

// Start HTTP server immediately so /health is live and /ready reports 503 until MongoDB is ready
const PORT = process.env.PORT || 5000;
const server = app.listen(PORT, () => {
  console.log(`🚀 Node Backend running on PORT ${PORT}`);
});

mongoose.connection.once('open', () => {
  console.log('[MongoDB] Connected successfully');
});

// Periodically publish Node dependency & readiness gauges to OpenTelemetry / Grafana
const readinessIntervalMs = Math.max(5000, observabilityConfig.metricExportIntervalMs || 15000);
evaluateReadiness({ fresh: true }).catch(() => {});
const readinessMonitorTimer = setInterval(() => {
  evaluateReadiness({ fresh: true }).catch(() => {});
}, readinessIntervalMs);
if (readinessMonitorTimer.unref) {
  readinessMonitorTimer.unref();
}

const gracefulShutdown = async () => {
  isDraining = true;
  clearInterval(readinessMonitorTimer);
  recordReadinessTelemetry({
    service: observabilityConfig.serviceName,
    status: 'draining',
    checks: {},
  });
  server.close(async () => {
    await shutdownTracing();
    process.exit(0);
  });
};
process.on('SIGTERM', gracefulShutdown);
process.on('SIGINT', gracefulShutdown);

export default app;
