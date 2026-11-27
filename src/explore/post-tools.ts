import { observedFetch } from '../observability/http.js';
import { readJson, record } from './http.js';
import { ServiceError, type PostEvidence, type PostTools, type ToolCall } from './types.js';

export const TOOL_NAMES = ['buscar_posts_semanticos', 'buscar_posts_texto', 'obtener_respuestas'] as const;
const ID = /^[a-f0-9]{24}$/i;
export function parsePosts(value: unknown): PostEvidence[] {
  if (!record(value) || !Array.isArray(value.items)) throw new ServiceError(503, 'invalid_posts');
  const posts: PostEvidence[] = [];
  for (const item of value.items.slice(0, 20)) {
    if (!record(item) || typeof item.id !== 'string' || !ID.test(item.id) ||
        typeof item.content !== 'string' || item.content.length > 20_000 ||
        typeof item.createdAt !== 'string' || !Number.isFinite(Date.parse(item.createdAt))) {
      throw new ServiceError(503, 'invalid_posts');
    }
    // Only minimum evidence is sent to the model; never raw upstream JSON/metadata.
    posts.push({ id: item.id, content: item.content.slice(0, 4000), createdAt: item.createdAt });
  }
  return posts;
}

export function toolPath(call: ToolCall): string {
  if (!record(call.input)) throw new ServiceError(400, 'invalid_tool_arguments');
  const input = call.input;
  if (call.name === 'obtener_respuestas') {
    if (Object.keys(input).some((k) => k !== 'post_id') || typeof input.post_id !== 'string' || !ID.test(input.post_id)) {
      throw new ServiceError(400, 'invalid_tool_arguments');
    }
    return `/posts/${input.post_id}/replies`;
  }
  if (call.name !== 'buscar_posts_semanticos' && call.name !== 'buscar_posts_texto') {
    throw new ServiceError(400, 'unknown_tool');
  }
  const keys = call.name === 'buscar_posts_semanticos' ? ['q', 'days', 'limit'] : ['q'];
  if (Object.keys(input).some((key) => !keys.includes(key)) ||
      typeof input.q !== 'string' || input.q.trim().length < 2 || input.q.length > 200) {
    throw new ServiceError(400, 'invalid_tool_arguments');
  }
  const params = new URLSearchParams({ q: input.q.trim() });
  if (call.name === 'buscar_posts_semanticos') {
    const days = input.days ?? 14;
    const limit = input.limit ?? 10;
    if (!Number.isInteger(days) || Number(days) < 1 || Number(days) > 30 ||
        !Number.isInteger(limit) || Number(limit) < 1 || Number(limit) > 20) {
      throw new ServiceError(400, 'invalid_tool_arguments');
    }
    params.set('days', String(days)); params.set('limit', String(limit));
    return `/posts/semantic-search?${params}`;
  }
  return `/posts/search?${params}`;
}
export function createPostTools(postUrl: string, fetcher = fetch): PostTools {
  return {
    async execute(call, authorization, signal) {
      const path = toolPath(call); // No model-provided URL, method, headers, cursor or user ID.
      const timeout = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
      let response: Response;
      try {
        response = await observedFetch(fetcher, 'Post', postUrl + path, {
          method: 'GET', redirect: 'error', signal: timeout,
          headers: { authorization, accept: 'application/json' },
        });
      } catch { throw new ServiceError(503, 'post_unavailable'); }
      if (response.status === 401) {
        await response.body?.cancel();
        throw new ServiceError(401, 'invalid_token');
      }
      if (response.status !== 200) {
        await response.body?.cancel();
        throw new ServiceError(503, 'post_unavailable');
      }
      return parsePosts(await readJson(response, timeout));
    },
  };
}
