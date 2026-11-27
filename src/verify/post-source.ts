import { observedFetch } from '../observability/http.js';
import { readJson, record } from '../explore/http.js';
import { ServiceError } from '../explore/types.js';

/**
 * Lee el post a verificar con el JWT del usuario (post-service vuelve a aplicar visibilidad)
 * y confirma que su autor NO es una cuenta protegida: el contenido de una cuenta protegida
 * nunca sale a la web (regla de dos, §3 de la propuesta).
 */

export interface SourcePost { id: string; content: string; createdAt: string }
export interface PostSource {
  read(postId: string, authorization: string, signal: AbortSignal): Promise<SourcePost>;
}

const ID = /^[a-f0-9]{24}$/i;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

export function createPostSource(postUrl: string, fetcher: typeof fetch = fetch): PostSource {
  async function get(path: string, authorization: string, signal: AbortSignal): Promise<unknown> {
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
    let response: Response;
    try {
      response = await observedFetch(fetcher, 'Post', postUrl + path, {
        method: 'GET', redirect: 'error', signal: timeout,
        headers: { authorization, accept: 'application/json' },
      });
    } catch {
      signal.throwIfAborted();
      throw new ServiceError(503, 'post_unavailable');
    }
    if (response.status !== 200) {
      await response.body?.cancel();
      if (response.status === 401) throw new ServiceError(401, 'invalid_token');
      if (response.status === 404 || response.status === 403) throw new ServiceError(404, 'post_not_found');
      throw new ServiceError(503, 'post_unavailable');
    }
    return readJson(response, timeout);
  }

  return {
    async read(postId, authorization, signal) {
      if (!ID.test(postId)) throw new ServiceError(400, 'invalid_post_id');
      const post = await get(`/posts/${postId}`, authorization, signal);
      if (!record(post) || post.id !== postId || typeof post.content !== 'string' ||
          typeof post.createdAt !== 'string' || !Number.isFinite(Date.parse(post.createdAt)) || !record(post.author)) {
        throw new ServiceError(503, 'invalid_post');
      }
      if (post.deleted === true) throw new ServiceError(404, 'post_not_found');
      // Sin id de autor (cuenta dada de baja) no se puede confirmar que sea pública: no se verifica.
      const authorId = post.author.id;
      if (typeof authorId !== 'string' || !UUID.test(authorId)) throw new ServiceError(403, 'protected_post');
      const profile = await get(`/profiles/${authorId}`, authorization, signal);
      if (!record(profile) || !record(profile.profile) || typeof profile.profile.isPrivate !== 'boolean') {
        throw new ServiceError(503, 'invalid_profile');
      }
      if (profile.profile.isPrivate) throw new ServiceError(403, 'protected_post');
      return { id: postId, content: post.content.slice(0, 4000), createdAt: post.createdAt };
    },
  };
}
