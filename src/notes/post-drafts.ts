import { observedFetch } from '../observability/http.js';
import { readJson, record } from '../explore/http.js';
import { ServiceError } from '../explore/types.js';

/**
 * Único cliente de escritura de ai-service: crea borradores. La publicación la hace sólo la app (JWT);
 * no agregar acá ninguna otra ruta.
 */

export interface DraftSource { url: string; title: string }
export interface DraftRequest { text: string; sources: DraftSource[]; promptVersion: string }
export interface CreatedDraft { id: string; postId: string; text: string; sources: DraftSource[]; expiresAt: string }
export interface PostDrafts {
  create(postId: string, authorization: string, body: DraftRequest, signal: AbortSignal): Promise<CreatedDraft>;
}

const ID = /^[a-f0-9]{24}$/i;

export function createPostDrafts(postUrl: string, apiKey: string, fetcher: typeof fetch = fetch,
  audit: (e: { event: 'post_drafts'; status: 'unauthorized' }) => void = () => {}): PostDrafts {
  const unavailable = () => new ServiceError(503, 'post_unavailable');

  async function failure(response: Response, timeout: AbortSignal): Promise<ServiceError> {
    let code: unknown;
    try {
      const payload = await readJson(response, timeout, 4096);
      code = record(payload) ? payload.code : undefined;
    } catch { /* unreadable error body: treated as no code */ }
    const { status } = response;
    if (status === 400 && code === 'invalid_draft') return new ServiceError(502, 'draft_failed');
    if (status === 403 && code === 'private_account') return new ServiceError(403, 'private_account');
    if (status === 404 && code === 'post_not_found') return new ServiceError(404, 'verification_not_found');
    if (status === 404 && code === 'context_notes_disabled') return new ServiceError(404, 'notes_disabled');
    // A bare 401 means a bad CONTEXT_NOTES_API_KEY (Identity validated the JWT moments ago); never log the key.
    if (status === 401 && code === undefined) audit({ event: 'post_drafts', status: 'unauthorized' });
    return unavailable();
  }

  return {
    async create(postId, authorization, body, signal) {
      if (!ID.test(postId)) throw new ServiceError(400, 'invalid_request');
      const timeout = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
      let response: Response;
      try {
        response = await observedFetch(fetcher, 'Post', `${postUrl}/internal/posts/${postId}/context-notes/drafts`, {
          method: 'POST', redirect: 'error', signal: timeout, body: JSON.stringify(body),
          headers: { 'x-internal-api-key': apiKey, authorization, 'content-type': 'application/json', accept: 'application/json' },
        });
      } catch {
        signal.throwIfAborted();
        throw unavailable();
      }
      if (response.status !== 201) throw await failure(response, timeout);
      let created: unknown;
      try { created = await readJson(response, timeout); } catch { signal.throwIfAborted(); throw unavailable(); }
      if (!record(created) || typeof created.id !== 'string' || !ID.test(created.id) ||
          typeof created.postId !== 'string' || !ID.test(created.postId) || typeof created.text !== 'string' ||
          typeof created.expiresAt !== 'string' || !Number.isFinite(Date.parse(created.expiresAt)) ||
          !Array.isArray(created.sources) ||
          !created.sources.every((s) => record(s) && typeof s.url === 'string' && typeof s.title === 'string')) {
        throw unavailable();
      }
      return {
        id: created.id, postId: created.postId, text: created.text, expiresAt: created.expiresAt,
        sources: created.sources.map((s) => ({ url: s.url as string, title: s.title as string })),
      };
    },
  };
}
