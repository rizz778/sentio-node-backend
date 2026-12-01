import { observabilityConfig } from './config/observability.js';

let sdkInstance = null;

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
      { NodeSDK },
      { getNodeAutoInstrumentations },
      { OTLPTraceExporter },
      { OTLPMetricExporter },
      { PeriodicExportingMetricReader },
      resourcesMod,
      logsMod,
      otlpLogsMod,
    ] = await Promise.all([
      import('@opentelemetry/sdk-node'),
      import('@opentelemetry/auto-instrumentations-node'),
      import('@opentelemetry/exporter-trace-otlp-http'),
      import('@opentelemetry/exporter-metrics-otlp-http'),
      import('@opentelemetry/sdk-metrics'),
      import('@opentelemetry/resources'),
      import('@opentelemetry/sdk-logs').catch(() => null),
      import('@opentelemetry/exporter-logs-otlp-http').catch(() => null),
    ]);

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
    console.log(
      `[OTel] Global OTLP export active (service=${observabilityConfig.serviceName}, env=${observabilityConfig.env})`
    );
    return true;
  } catch (err) {
    console.warn('[OTel] Initialization skipped:', err.message);
    return false;
  }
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
