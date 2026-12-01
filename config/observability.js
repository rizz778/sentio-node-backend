import dotenv from "dotenv";

dotenv.config();

/**
 * Global OpenTelemetry observability configuration for sentio-node-backend.
 * Kept strictly at the service/global level (no ephemeral instance IDs).
 */
export const observabilityConfig = {
  env: process.env.NODE_ENV || "development",
  otelEnabled: String(process.env.OTEL_ENABLED || "false").toLowerCase() === "true",
  serviceName: process.env.OTEL_SERVICE_NAME || "sentio-node-backend",
  otlpEndpoint: process.env.OTEL_EXPORTER_OTLP_ENDPOINT || "",
  otlpHeaders: process.env.OTEL_EXPORTER_OTLP_HEADERS || "",
  metricExportIntervalMs: parseInt(process.env.OTEL_METRIC_EXPORT_INTERVAL_MS || "15000", 10),
};

export default observabilityConfig;
