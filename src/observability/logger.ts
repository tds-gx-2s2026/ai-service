import { context, isSpanContextValid, trace } from '@opentelemetry/api';
import { logs, SeverityNumber } from '@opentelemetry/api-logs';
import pino, { type DestinationStream } from 'pino';

export function createLogger(destination?: DestinationStream) {
  const output = destination ?? pino.destination({ dest: 1, sync: false, maxLength: 65_536 });
  if ('on' in output && typeof output.on === 'function') output.on('error', () => {});
  const logger = pino({ base: null, timestamp: false, formatters: { level: level => ({ level }) } }, output);
  return {
    write(msg: string, fields: Record<string, string | boolean | number> = {}, level: 'info' | 'warn' | 'error' = 'info', active = context.active()) {
      const sc = trace.getSpanContext(active);
      const record = { timestamp: new Date().toISOString(), service: 'ai-service', msg, ...fields,
        ...(sc && isSpanContextValid(sc) && { trace_id: sc.traceId, span_id: sc.spanId, trace_sampled: !!(sc.traceFlags & 1) }) };
      logger[level](record);
      logs.getLogger('ai-service').emit({ context: active, body: JSON.stringify({ level, ...record }), attributes: { level, ...record },
        severityNumber: { info: SeverityNumber.INFO, warn: SeverityNumber.WARN, error: SeverityNumber.ERROR }[level] });
    },
    flush: () => new Promise<void>(resolve => logger.flush(() => resolve())),
  };
}
export type AppLogger = ReturnType<typeof createLogger>;
