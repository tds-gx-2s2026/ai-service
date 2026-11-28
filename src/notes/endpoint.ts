import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { bounded } from '../explore/agent.js';
import { duplicatedAuthorization, readBody, type ExploreEndpoint } from '../explore/endpoint.js';
import { record } from '../explore/http.js';
import { ServiceError } from '../explore/types.js';
import type { NoteService } from './service.js';

/** `POST /ai/notes/draft`: JSON (no SSE). Sólo crea borradores; publicar es de la app. */

export interface NotesEndpoint { authenticate: ExploreEndpoint['authenticate']; draft: NoteService }

/** The only codes the app ever sees; anything else becomes 503 post_unavailable (or 401 invalid_token). */
export const NOTE_ERRORS: ReadonlySet<string> = new Set(['invalid_request', 'invalid_token', 'private_account',
  'verification_not_found', 'notes_disabled', 'draft_already_created', 'draft_failed', 'post_unavailable']);
export const NOTE_REQUEST_LIMITS = { timeoutMs: 28_000, bodyBytes: 1024 } as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BODY_ERRORS: ReadonlySet<string> = new Set(['json_required', 'body_too_large', 'invalid_json', 'invalid_body']);

export function parseDraftRequest(value: unknown): string {
  if (!record(value) || Object.keys(value).length !== 1 || typeof value.verificacion_id !== 'string' || !UUID.test(value.verificacion_id)) {
    throw new ServiceError(400, 'invalid_request');
  }
  return value.verificacion_id.toLowerCase();
}

function contractError(error: unknown): ServiceError {
  if (error instanceof ServiceError && NOTE_ERRORS.has(error.code)) return error;
  if (error instanceof ServiceError && error.status === 401) return new ServiceError(401, 'invalid_token');
  return new ServiceError(503, 'post_unavailable');
}

export async function handleNoteDraft(req: IncomingMessage, res: ServerResponse, endpoint: NotesEndpoint, draining?: AbortSignal): Promise<void> {
  const disconnected = new AbortController();
  const signal = AbortSignal.any([disconnected.signal, ...(draining ? [draining] : []), AbortSignal.timeout(NOTE_REQUEST_LIMITS.timeoutMs)]);
  const close = () => disconnected.abort();
  res.once('close', close);
  try {
    if (duplicatedAuthorization(req)) throw new ServiceError(401, 'invalid_token');
    // Identity first: an unauthenticated caller never gets its body read.
    const sub = await bounded(endpoint.authenticate(req.headers.authorization, signal), signal);
    let body: unknown;
    try { body = await readBody(req, signal, NOTE_REQUEST_LIMITS.bodyBytes); }
    catch (error) {
      if (error instanceof ServiceError && BODY_ERRORS.has(error.code)) throw new ServiceError(400, 'invalid_request');
      throw error;
    }
    const id = parseDraftRequest(body);
    const requestId = String(res.getHeader('X-Request-Id') ?? randomUUID());
    const draft = await bounded(endpoint.draft(id, sub, req.headers.authorization!, signal, requestId), signal);
    res.writeHead(201, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(draft));
  } catch (error) {
    if (disconnected.signal.aborted) return;
    const { status, code } = contractError(error);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', Connection: 'close' });
    res.end(JSON.stringify({ error: code }));
    req.resume();
  } finally {
    res.off('close', close);
  }
}
