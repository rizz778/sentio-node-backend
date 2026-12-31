import { observabilityConfig } from './config/observability.js';

let sdkInstance = null;
let apiMod = null;
let readinessStateGauge = null;
let dependencyUpGauge = null;
let dependencyLatencyHist = null;
let redisFallbackGauge = null;
let readinessChecksCounter = null;

function parseOtlpHeaders(rawHeaders) {
  const headers = {};
  if (!rawHeaders) return headers;
  for (const pair of rawHeaders.split(',')) {
    const trimmed = pair.trim();
    const idx = trimmed.indexOf('=');
    if (idx <= 0) continue;
    const key = trimmed.slice(0, idx).trim();
    const val = decodeURIComponent(trimmed.slice(idx + 1).trim());
    headers[key] = val;
  }
  return headers;
}

function normalizeEndpoint(baseUrl, signalPath) {
  const clean = baseUrl.trim().replace(/\/+$/, '');
  if (clean.endsWith(signalPath)) return clean;
  return `${clean}${signalPath}`;
}

export async function initTracing() {
  if (sdkInstance) return true;

  if (!observabilityConfig.otelEnabled || !observabilityConfig.otlpEndpoint) {
    console.log('[OTel] Export disabled (OTEL_ENABLED=false or no OTLP endpoint configured).');
    return false;
  }

  try {
    const [
      apiLoaded,
      { NodeSDK },
      { getNodeAutoInstrumentations },
      { OTLPTraceExporter },
      { OTLPMetricExporter },
      { PeriodicExportingMetricReader },
      resourcesMod,
      logsMod,
      otlpLogsMod,
    ] = await Promise.all([
      import('@opentelemetry/api').catch(() => null),
      import('@opentelemetry/sdk-node'),
      import('@opentelemetry/auto-instrumentations-node'),
      import('@opentelemetry/exporter-trace-otlp-http'),
      import('@opentelemetry/exporter-metrics-otlp-http'),
      import('@opentelemetry/sdk-metrics'),
      import('@opentelemetry/resources'),
      import('@opentelemetry/sdk-logs').catch(() => null),
      import('@opentelemetry/exporter-logs-otlp-http').catch(() => null),
    ]);
    apiMod = apiLoaded;

    const resourceAttrs = {
      'service.name': observabilityConfig.serviceName,
      'deployment.environment': observabilityConfig.env,
    };
    const resource =
      typeof resourcesMod.resourceFromAttributes === 'function'
        ? resourcesMod.resourceFromAttributes(resourceAttrs)
        : new resourcesMod.Resource(resourceAttrs);

    const headers = parseOtlpHeaders(observabilityConfig.otlpHeaders);
    const traceExporter = new OTLPTraceExporter({
      url: normalizeEndpoint(observabilityConfig.otlpEndpoint, '/v1/traces'),
      headers,
    });
    const metricReader = new PeriodicExportingMetricReader({
      exporter: new OTLPMetricExporter({
        url: normalizeEndpoint(observabilityConfig.otlpEndpoint, '/v1/metrics'),
        headers,
      }),
      exportIntervalMillis: Math.max(5000, observabilityConfig.metricExportIntervalMs),
    });

    const sdkConfig = {
      resource,
      traceExporter,
      metricReader,
      instrumentations: [
        getNodeAutoInstrumentations({
          '@opentelemetry/instrumentation-fs': { enabled: false },
        }),
      ],
    };

    if (logsMod?.BatchLogRecordProcessor && otlpLogsMod?.OTLPLogExporter) {
      sdkConfig.logRecordProcessor = new logsMod.BatchLogRecordProcessor(
        new otlpLogsMod.OTLPLogExporter({
          url: normalizeEndpoint(observabilityConfig.otlpEndpoint, '/v1/logs'),
          headers,
        })
      );
    }

    sdkInstance = new NodeSDK(sdkConfig);
    sdkInstance.start();

    if (apiMod?.metrics) {
      const meter = apiMod.metrics.getMeter('sentio.node_backend');
      readinessStateGauge = meter.createGauge('sentio.readiness.state', {
        description: 'Service readiness state (2=ready, 1=degraded, 0=not_ready/draining)',
      });
      dependencyUpGauge = meter.createGauge('sentio.dependency.up', {
        description: 'Dependency availability (1=ok, 0=degraded or failed)',
      });
      dependencyLatencyHist = meter.createHistogram('sentio.dependency.latency_ms', {
        unit: 'ms',
        description: 'Dependency readiness check latency in ms',
      });
      redisFallbackGauge = meter.createGauge('sentio.redis.fallback_active', {
        description: '1 when service fell back to in-memory cache because Redis is unavailable',
      });
      readinessChecksCounter = meter.createCounter('sentio.readiness.checks.total', {
        description: 'Total readiness probe evaluations by outcome status',
      });
    }

    console.log(
      `[OTel] Global OTLP export active (service=${observabilityConfig.serviceName}, env=${observabilityConfig.env})`
    );
    return true;
  } catch (err) {
    console.warn('[OTel] Initialization skipped:', err.message);
    return false;
  }
}

export function recordReadinessTelemetry(snapshot) {
  if (!snapshot) return;
  try {
    const svc = snapshot.service || observabilityConfig.serviceName;
    const statusMap = { ready: 2, degraded: 1, not_ready: 0, draining: 0 };
    const stateVal = statusMap[snapshot.status] ?? 0;

    if (readinessStateGauge) {
      readinessStateGauge.record(stateVal, { service: svc });
    }
    if (readinessChecksCounter) {
      readinessChecksCounter.add(1, { service: svc, status: snapshot.status || 'unknown' });
    }

    const checks = snapshot.checks || {};
    for (const [dep, info] of Object.entries(checks)) {
      if (!info || typeof info !== 'object') continue;
      if (dependencyUpGauge) {
        dependencyUpGauge.record(info.status === 'ok' ? 1 : 0, {
          service: svc,
          dependency: dep,
        });
      }
      if (dependencyLatencyHist && typeof info.latencyMs === 'number' && Number.isFinite(info.latencyMs)) {
        dependencyLatencyHist.record(info.latencyMs, {
          service: svc,
          dependency: dep,
        });
      }
    }

    if (redisFallbackGauge && checks.redis) {
      redisFallbackGauge.record(checks.redis.mode === 'in_memory_fallback' ? 1 : 0, {
        service: svc,
      });
    }
  } catch (_) {}
}

export async function shutdownTracing() {
  if (!sdkInstance) return;
  try {
    await sdkInstance.shutdown();
  } catch (err) {
    console.warn('[OTel] Shutdown error:', err.message);
  } finally {
    sdkInstance = null;
  }
}
