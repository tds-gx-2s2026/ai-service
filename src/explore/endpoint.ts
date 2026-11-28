import { observeAssistant, type Completed, type AssistantOptions, type Result } from '../observability/assistant.js';
import { trace } from '@opentelemetry/api';
import type { FeedbackEndpoint } from './feedback.js';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { VerificationStore } from '../notes/verification-store.js';
import type { createVerifier } from '../verify/orchestrator.js';
import { bounded, type createExplorer } from './agent.js';
import { record } from './http.js';
import { ServiceError } from './types.js';

export interface ExploreEndpoint {
  completed?: Completed;
  authenticate: (authorization: string | undefined, signal: AbortSignal) => Promise<string>;
  explore: ReturnType<typeof createExplorer>;
  /** Modo Verificar (#285). Sin él, `modo: "verificar"` responde 404 antes de abrir el stream. */
  verify?: ReturnType<typeof createVerifier>;
  /** Notas de contexto (#285): recuerda las afirmaciones falsas de un post verificado. */
  notes?: Pick<VerificationStore, 'remember'>;
  /** Feedback 👍/👎 (udesa-x#323). Con Langfuse configurado, `fin` lleva el `consulta_id` para votar. */
  feedback?: FeedbackEndpoint;
}
export type Mode = 'explorar' | 'verificar';
export async function readBody(req: IncomingMessage, signal: AbortSignal, maxBytes = 16_384): Promise<unknown> {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) throw new ServiceError(415, 'json_required');
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    const cleanup = () => { req.off('data', data); req.off('end', end); req.off('error', error); signal.removeEventListener('abort', abort); };
    const fail = (e: unknown) => { cleanup(); req.resume(); reject(e); };
    const abort = () => fail(signal.reason);
    const data = (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) fail(new ServiceError(413, 'body_too_large'));
      else chunks.push(chunk);
    };
    const end = () => {
      cleanup();
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new ServiceError(400, 'invalid_json')); }
    };
    const error = () => fail(new ServiceError(400, 'invalid_body'));
    req.on('data', data); req.once('end', end); req.once('error', error);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
}
export const duplicatedAuthorization = (req: IncomingMessage) =>
  req.rawHeaders.filter((_, i) => i % 2 === 0 && req.rawHeaders[i]!.toLowerCase() === 'authorization').length > 1;
export function parseQuestion(value: unknown): { pregunta: string; postId?: string; modo: Mode } {
  if (!record(value) || Object.keys(value).some((key) => !['pregunta', 'post_id', 'modo'].includes(key)) ||
      typeof value.pregunta !== 'string' || value.pregunta.trim().length < 2 || value.pregunta.length > 2000 ||
      (value.post_id !== undefined && (typeof value.post_id !== 'string' || !/^[a-f0-9]{24}$/i.test(value.post_id))) ||
      (value.modo !== undefined && value.modo !== 'explorar' && value.modo !== 'verificar')) {
    throw new ServiceError(400, 'invalid_question');
  }
  return {
    pregunta: value.pregunta.trim(),
    ...(typeof value.post_id === 'string' ? { postId: value.post_id } : {}),
    modo: value.modo === 'verificar' ? 'verificar' : 'explorar',
  };
}
export async function handleExplore(req: IncomingMessage, res: ServerResponse, endpoint: ExploreEndpoint, draining?: AbortSignal, observer?: AssistantOptions): Promise<void> {
  const disconnected = new AbortController();
  const signal = AbortSignal.any([disconnected.signal, ...(draining ? [draining] : []), AbortSignal.timeout(45_000)]);
  // Reserve 2.5s of the total 45s deadline for final Identity validation.
  const generationSignal = AbortSignal.any([signal, AbortSignal.timeout(42_500)]);
  const close = () => disconnected.abort();
  res.once('close', close);
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  const emit = (event: string, data: unknown) => {
    if (!res.destroyed && !res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  try {
    if (duplicatedAuthorization(req)) throw new ServiceError(401, 'invalid_token');
    // Validate JWT via Identity before body processing, model access or SSE headers.
    const subject = await bounded(endpoint.authenticate(req.headers.authorization, signal), signal);
    const input = parseQuestion(await readBody(req, signal));
    await observeAssistant(observer, input.modo, input.pregunta, signal, async () => {
      const verify = endpoint.verify;
      if (input.modo === 'verificar' && !verify) throw new ServiceError(404, 'verify_disabled');
      const requestId = String(res.getHeader('X-Request-Id') ?? randomUUID());
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
      res.flushHeaders();
      heartbeat = setInterval(() => { if (!res.destroyed) res.write(': keepalive\n\n'); }, 10_000);
      heartbeat.unref();
      emit('progreso', { fase: 'buscando', request_id: requestId });
      const onProgress = (progress: unknown) => emit('progreso', progress);
      const work: Promise<Result> = input.modo === 'verificar'
        ? verify!(input.pregunta, input.postId, req.headers.authorization!, generationSignal, onProgress, requestId)
        : endpoint.explore(input.pregunta, input.postId, req.headers.authorization!, generationSignal, onProgress, requestId);
      const result = await bounded(work, signal);
      signal.throwIfAborted();
      const currentSubject = await bounded(endpoint.authenticate(req.headers.authorization, signal), signal);
      signal.throwIfAborted();
      if (currentSubject !== subject) throw new ServiceError(401, 'invalid_token');
      let verificacionId: string | undefined;
      if (result.tipo === 'verificar' && input.postId && endpoint.notes && result.posts.some((p) => p.id === input.postId)) {
        const id = endpoint.notes.remember(subject, input.postId, result.afirmaciones);
        if (id) verificacionId = id;
      }
      // The id travels only in the emitted event: observability and completed see the original result.
      emit('resultado', verificacionId ? { ...result, verificacion_id: verificacionId } : result);
      // Sólo con trace real y Langfuse: si no, el voto no tendría a qué asociarse y la app no muestra los botones.
      const consultaId = endpoint.feedback?.submit
        ? endpoint.feedback.signer.sign(trace.getActiveSpan()?.spanContext().traceId ?? '', input.modo, subject)
        : undefined;
      emit('fin', consultaId ? { consulta_id: consultaId } : {});
      res.end();
      return result;
    }, endpoint.completed);
  } catch (error) {
    if (disconnected.signal.aborted) return;
    const status = error instanceof ServiceError ? error.status : 503;
    const code = error instanceof ServiceError ? error.code : 'explore_unavailable';
    if (res.headersSent) { emit('error', { code }); res.end(); }
    else {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', Connection: 'close' });
      res.end(JSON.stringify({ error: code }));
      req.resume();
    }
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    res.off('close', close);
  }
}
