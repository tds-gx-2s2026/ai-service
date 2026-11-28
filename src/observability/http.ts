import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { context, createContextKey, propagation, ROOT_CONTEXT, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import type { AppLogger } from './logger.js';
import type { Instruments } from './metrics.js';

const REQUEST_ID = createContextKey('ai.request-id');
const tracer = () => trace.getTracer('ai-service.http');
const methods = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);

export function observeHttp(req: IncomingMessage, res: ServerResponse, metrics: Instruments, logger: AppLogger, work: () => void) {
  const path = req.url?.split('?')[0];
  if (path === '/health' || path === '/ready') return work();
  const route = path === '/ai/assistant' || path === '/ai/assistant/' ? '/ai/assistant' : path === '/ai/notes/draft' ? '/ai/notes/draft' : 'unmatched';
  const method = req.method && methods.has(req.method) ? req.method : '_OTHER';
  const received = req.headers['x-request-id'];
  const id = typeof received === 'string' && /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(received) ? received : randomUUID();
  res.setHeader('X-Request-Id', id);
  const parent = propagation.extract(ROOT_CONTEXT, req.headers).setValue(REQUEST_ID, id);
  tracer().startActiveSpan(method + ' ' + route, { kind: SpanKind.SERVER }, parent, span => {
    const active = context.active();
    const start = performance.now();
    const finish = () => {
      res.off('finish', finish); res.off('close', finish);
      const status = res.writableFinished ? res.statusCode : 499;
      const elapsed = performance.now() - start;
      const attrs = { 'http.request.method': method, 'http.route': route, 'http.response.status_code': status };
      span.setAttributes(attrs);
      if (status >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
      metrics.http.add(1, attrs, active);
      metrics.httpDuration.record(elapsed / 1000, attrs, active);
      logger.write('HTTP request completed', { method, route, status, request_id: id, duration_ms: Math.round(elapsed) },
        status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info', active);
      span.end();
    };
    res.once('finish', finish); res.once('close', finish);
    work();
  });
}

export async function clientCall<T>(name: string, work: () => Promise<T>, status: (result: T) => number | undefined) {
  return tracer().startActiveSpan(name, { kind: SpanKind.CLIENT }, async span => {
    try {
      const result = await work();
      const code = status(result);
      if (code !== undefined) {
        span.setAttribute('http.response.status_code', code);
        if (code >= 400) span.setStatus({ code: SpanStatusCode.ERROR });
      }
      return result;
    } catch (error) {
      span.setStatus({ code: SpanStatusCode.ERROR });
      throw error;
    } finally { span.end(); }
  });
}

export function observedFetch(fetcher: typeof fetch, peer: 'Identity' | 'Post' | 'Tavily', url: string,
  options: RequestInit & { headers: Record<string, string> }) {
  return clientCall(peer + ' ' + options.method, () => {
    if (peer !== 'Tavily') {
      propagation.inject(context.active(), options.headers);
      const id = context.active().getValue(REQUEST_ID);
      if (typeof id === 'string') options.headers['x-request-id'] = id;
    }
    return fetcher(url, options);
  }, response => response.status);
}
