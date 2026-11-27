import { context, metrics, propagation, trace, type Attributes } from '@opentelemetry/api';
import { logs } from '@opentelemetry/api-logs';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-proto';
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-proto';
import { BatchLogRecordProcessor, type LogRecordExporter } from '@opentelemetry/sdk-logs';
import { PeriodicExportingMetricReader, type PushMetricExporter } from '@opentelemetry/sdk-metrics';
import { NodeSDK } from '@opentelemetry/sdk-node';
import { BatchSpanProcessor, ParentBasedSampler, TraceIdRatioBasedSampler,
  type ReadableSpan, type SpanExporter, type SpanProcessor } from '@opentelemetry/sdk-trace-node';
import type { TelemetryConfig } from '../config.js';
import { ASSISTANT_SCOPE } from './assistant.js';
import { instruments } from './metrics.js';
import type { AppLogger } from './logger.js';

interface Exporters { grafana: SpanExporter; langfuse: SpanExporter; logs: LogRecordExporter; metrics: PushMetricExporter }
const queue = { maxQueueSize: 512, maxExportBatchSize: 64, scheduledDelayMillis: 1000, exportTimeoutMillis: 3000 };

function grafanaAttributes(span: ReadableSpan): Attributes {
  const attributes: Attributes = {};
  for (const key of ['gen_ai.operation.name', 'gen_ai.request.model', 'http.request.method', 'http.route', 'http.response.status_code']) {
    if (span.attributes[key] !== undefined) attributes[key] = span.attributes[key];
  }
  return attributes;
}

// tracestate se propaga entre servicios pero no se persiste en los destinos.
function exportSpan(span: ReadableSpan, attributes: Attributes): ReadableSpan {
  const { traceId, spanId, traceFlags } = span.spanContext();
  const parent = span.parentSpanContext;
  return {
    name: span.name, attributes, kind: span.kind, resource: span.resource, instrumentationScope: span.instrumentationScope,
    spanContext: () => ({ traceId, spanId, traceFlags }),
    parentSpanContext: parent && { traceId: parent.traceId, spanId: parent.spanId, traceFlags: parent.traceFlags, isRemote: parent.isRemote },
    startTime: span.startTime,
    endTime: span.endTime, duration: span.duration, ended: span.ended, status: { code: span.status.code },
    events: [], links: [], droppedAttributesCount: 0, droppedEventsCount: 0, droppedLinksCount: 0,
  };
}

export function createTelemetry(config: TelemetryConfig, version: string, logger: AppLogger, exporters?: Exporters) {
  const options = (url: string, authorization: string) => ({ url, headers: { Authorization: authorization }, timeoutMillis: 3000, concurrencyLimit: 1 });
  const grafana = (signal: string) => options(config.endpoint + '/v1/' + signal, config.authorization);
  const batch = new BatchSpanProcessor(exporters?.grafana ?? new OTLPTraceExporter(grafana('traces')), queue);
  const processors: SpanProcessor[] = [{
    onStart() {}, onEnd(span) { batch.onEnd(exportSpan(span, grafanaAttributes(span))); },
    forceFlush: () => batch.forceFlush(), shutdown: () => batch.shutdown(),
  }];
  if (config.langfuse) {
    const lf = options(config.langfuse.baseUrl + '/api/public/otel/v1/traces', config.langfuse.authorization);
    const assistant = new BatchSpanProcessor(exporters?.langfuse ?? new OTLPTraceExporter({
      ...lf, headers: { ...lf.headers, 'x-langfuse-ingestion-version': '4' },
    }), queue);
    processors.push({
      onStart(span) {
        if (span.instrumentationScope.name === ASSISTANT_SCOPE) span.setAttributes({ 'langfuse.environment': config.environment, 'langfuse.release': version });
      },
      onEnd(span) { if (span.instrumentationScope.name === ASSISTANT_SCOPE) assistant.onEnd(exportSpan(span, span.attributes)); },
      forceFlush: () => assistant.forceFlush(), shutdown: () => assistant.shutdown(),
    });
  }
  const reader = new PeriodicExportingMetricReader({ exporter: exporters?.metrics ?? new OTLPMetricExporter(grafana('metrics')),
    exportIntervalMillis: 60_000, exportTimeoutMillis: 3000 });
  const logProcessor = new BatchLogRecordProcessor({ exporter: exporters?.logs ?? new OTLPLogExporter(grafana('logs')), ...queue });
  const sdk = new NodeSDK({
    resource: resourceFromAttributes({ 'service.name': 'ai-service', 'service.version': version, 'deployment.environment.name': config.environment }),
    autoDetectResources: false, textMapPropagator: new W3CTraceContextPropagator(),
    sampler: new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(config.ratio) }),
    spanProcessors: processors, metricReaders: [reader], logRecordProcessors: [logProcessor],
  });
  sdk.start();
  return {
    logger, assistant: { model: config.model, capture: !!config.langfuse, metrics: instruments() },
    flush: () => Promise.all([...processors, reader, logProcessor].map(p => p.forceFlush())),
    async shutdown() {
      try { await sdk.shutdown(); }
      finally { trace.disable(); context.disable(); propagation.disable(); metrics.disable(); logs.disable(); }
    },
  };
}
export type Telemetry = ReturnType<typeof createTelemetry>;
