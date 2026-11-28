import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { bounded } from './agent.js';
import { record } from './http.js';
import { ServiceError } from './types.js';

/** Feedback 👍/👎 del asistente (udesa-x#323): el voto llega a Langfuse como score `feedback` del trace de la consulta. */
export type FeedbackMode = 'explorar' | 'verificar';
export type FeedbackValue = 'positivo' | 'negativo';

const ID = /^([a-f0-9]{32})\.(explorar|verificar)\.([A-Za-z0-9_-]{32})$/;
const NO_TRACE = '0'.repeat(32);
const MAX_BODY = 1024;

/**
 * Firma el `consulta_id` con una clave que sólo existe en la memoria del proceso: un reinicio invalida los ids
 * viejos y nadie puede votar por una consulta ajena, porque la firma incluye al usuario que la hizo.
 */
export function createFeedbackSigner(key: Buffer = randomBytes(32)) {
  const signature = (traceId: string, mode: FeedbackMode, userId: string) =>
    createHmac('sha256', key).update(`${traceId}.${mode}.${userId}`).digest('base64url').slice(0, 32);
  return {
    /** Sin trace real (OTEL apagado o sin muestrear) no hay a qué asociar el voto: no se emite id. */
    sign(traceId: string, mode: FeedbackMode, userId: string): string | undefined {
      if (!/^[a-f0-9]{32}$/.test(traceId) || traceId === NO_TRACE) return undefined;
      return `${traceId}.${mode}.${signature(traceId, mode, userId)}`;
    },
    verify(id: string, userId: string): { traceId: string; mode: FeedbackMode } | undefined {
      const match = ID.exec(id);
      if (!match || match[1] === NO_TRACE) return undefined;
      const [, traceId, mode, given] = match as unknown as [string, string, FeedbackMode, string];
      const expected = Buffer.from(signature(traceId, mode, userId));
      const actual = Buffer.from(given);
      return expected.length === actual.length && timingSafeEqual(expected, actual) ? { traceId, mode } : undefined;
    },
  };
}
export type FeedbackSigner = ReturnType<typeof createFeedbackSigner>;

export interface FeedbackEndpoint {
  signer: FeedbackSigner;
  /** Manda el score a Langfuse. Sin Langfuse configurado no existe y el voto se acepta sin enviarse. */
  submit?: (traceId: string, value: FeedbackValue) => void;
  /** Métrica `ai.assistant.feedback`: sólo modo y valor, nunca usuario ni id. */
  count?: (mode: FeedbackMode, value: FeedbackValue) => void;
}

export function parseFeedback(value: unknown): { consultaId: string; valor: FeedbackValue } {
  if (!record(value) || Object.keys(value).length !== 2 ||
      typeof value.consulta_id !== 'string' || value.consulta_id.length > 200 ||
      (value.valor !== 'positivo' && value.valor !== 'negativo')) {
    throw new ServiceError(400, 'invalid_feedback');
  }
  return { consultaId: value.consulta_id, valor: value.valor };
}

function readBody(req: IncomingMessage, signal: AbortSignal): Promise<unknown> {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) return Promise.reject(new ServiceError(400, 'invalid_feedback'));
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    const cleanup = () => { req.off('data', data); req.off('end', end); req.off('error', error); signal.removeEventListener('abort', abort); };
    const fail = (e: unknown) => { cleanup(); req.resume(); reject(e); };
    const abort = () => fail(signal.reason);
    const data = (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) fail(new ServiceError(400, 'invalid_feedback'));
      else chunks.push(chunk);
    };
    const end = () => {
      cleanup();
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new ServiceError(400, 'invalid_feedback')); }
    };
    const error = () => fail(new ServiceError(400, 'invalid_feedback'));
    req.on('data', data); req.once('end', end); req.once('error', error);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
}

export async function handleFeedback(req: IncomingMessage, res: ServerResponse,
  authenticate: (authorization: string | undefined, signal: AbortSignal) => Promise<string>, feedback: FeedbackEndpoint): Promise<void> {
  const signal = AbortSignal.timeout(10_000);
  try {
    if (req.rawHeaders.filter((_, i) => i % 2 === 0 && req.rawHeaders[i]!.toLowerCase() === 'authorization').length > 1) {
      throw new ServiceError(401, 'invalid_token');
    }
    // Misma validación que /ai/assistant: Identity verifica el JWT antes de leer el body.
    const subject = await bounded(authenticate(req.headers.authorization, signal), signal);
    const { consultaId, valor } = parseFeedback(await readBody(req, signal));
    const consulta = feedback.signer.verify(consultaId, subject);
    if (!consulta) throw new ServiceError(404, 'Consulta no encontrada');
    feedback.count?.(consulta.mode, valor);
    feedback.submit?.(consulta.traceId, valor);
    res.writeHead(204);
    res.end();
  } catch (error) {
    const status = error instanceof ServiceError ? error.status : 503;
    const code = error instanceof ServiceError ? error.code : 'feedback_unavailable';
    if (!res.headersSent) {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', Connection: 'close' });
      res.end(JSON.stringify({ error: code }));
    }
    req.resume();
  }
}
