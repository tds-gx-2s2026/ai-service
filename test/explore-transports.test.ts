import { describe, expect, it, vi } from 'vitest';
import { createAuthenticator } from '../src/explore/auth.js';
import { createPostTools, parsePosts, toolPath } from '../src/explore/post-tools.js';
import { readJson } from '../src/explore/http.js';
import { loadConfig } from '../src/config.js';
const signal = () => new AbortController().signal;
const context = { sub: '11111111-1111-4111-8111-111111111111', sid: '22222222-2222-4222-8222-222222222222', role: 'USER' };
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const post = { id: 'a'.repeat(24), content: 'Hola', createdAt: '2026-11-23' };
describe('Identity delegated validation', () => {
  it('validates every request, returns trusted identity and never follows redirects', async () => {
    const fetcher = vi.fn().mockImplementation(() => Promise.resolve(json(context)));
    const authenticate = createAuthenticator('http://identity:8080', fetcher);
    expect(await authenticate('Bearer token', signal())).toBe(context.sub);
    await authenticate('Bearer token', signal());
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls[0]![1]).toMatchObject({ method: 'POST', redirect: 'error', headers: { authorization: 'Bearer token' } });
  });
  it.each([undefined, 'Basic aaa', 'Bearer one two', 'Bearer '+ 'a'.repeat(8192)])('rejects malformed bearer before network', async (header) => {
    const fetcher = vi.fn();
    await expect(createAuthenticator('http://identity', fetcher)(header, signal())).rejects.toMatchObject({ status: 401 });
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('distinguishes invalid sessions from unavailable/malformed Identity', async () => {
    const invalid = vi.fn().mockResolvedValue(json({}, 401));
    await expect(createAuthenticator('http://identity', invalid)('Bearer bad', signal())).rejects.toMatchObject({ status: 401 });
    for (const response of [json({}, 500), json({ ...context, role: 'FAKE' }), json({ ...context, sub: 'fake' }), new Response('bad json'), json({ ...context, sid: 'fake' })]) {
      await expect(createAuthenticator('http://identity', vi.fn().mockResolvedValue(response))('Bearer token', signal())).rejects.toMatchObject({ status: 503 });
    }
    await expect(createAuthenticator('http://identity', vi.fn().mockRejectedValue(new Error('network')))('Bearer token', signal())).rejects.toMatchObject({ status: 503 });
  });
});
describe('Post read-only transport', () => {
  it('constructs fixed paths and encodes untrusted query text', () => {
    expect(toolPath({ id: '1', name: 'buscar_posts_texto', input: { q: 'a&user=other' } })).toBe('/posts/search?q=a%26user%3Dother');
    expect(toolPath({ id: '1', name: 'obtener_respuestas', input: { post_id: post.id } })).toBe(`/posts/${post.id}/replies`);
    expect(toolPath({ id: '1', name: 'buscar_posts_semanticos', input: { q: 'hola', days: 2, limit: 5 } })).toContain('days=2&limit=5');
  });
  it.each([
    ['unknown', {}], ['buscar_posts_texto', null], ['buscar_posts_texto', { q: 'x' }],
    ['buscar_posts_texto', { q: 'hola', url: 'https://evil.test' }],
    ['buscar_posts_semanticos', { q: 'hola', days: 0 }], ['buscar_posts_semanticos', { q: 'hola', limit: 21 }],
    ['obtener_respuestas', { post_id: '../admin' }], ['obtener_respuestas', { post_id: post.id, method: 'POST' }],
  ])('rejects invalid tool %s before fetch', async (name, input) => {
    const fetcher = vi.fn();
    await expect(createPostTools('http://post', fetcher).execute({ id: 'x', name, input }, 'Bearer token', signal())).rejects.toBeDefined();
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('strips all metadata from returned evidence and carries JWT to Post', async () => {
    const fetcher = vi.fn().mockResolvedValue(json({ items: [{ ...post, authorId: 'sensitive', embedding: [1,2] }] }));
    const posts = await createPostTools('http://post', fetcher).execute({ id: 'x', name: 'buscar_posts_texto', input: { q: 'hola' } }, 'Bearer actor', signal());
    expect(posts).toEqual([post]);
    expect(fetcher.mock.calls[0]![1]).toMatchObject({ method: 'GET', redirect: 'error', headers: { authorization: 'Bearer actor' } });
  });
  it('fails closed for authorization failures and unavailable Post', async () => {
    for (const status of [401, 403, 404, 500]) {
      await expect(createPostTools('http://post', vi.fn().mockResolvedValue(json({}, status))).execute({ id: 'x', name: 'buscar_posts_texto', input: { q: 'hola' } }, 'Bearer a', signal())).rejects.toMatchObject({ status: status === 401 ? 401 : 503 });
    }
    await expect(createPostTools('http://post', vi.fn().mockRejectedValue(new Error())).execute({ id: 'x', name: 'buscar_posts_texto', input: { q: 'hola' } }, 'Bearer a', signal())).rejects.toMatchObject({ status: 503 });
  });
  it.each([null, {}, { items: [null] }, { items: [{ ...post, id: 'bad' }] }, { items: [{ ...post, createdAt: 'bad' }] }, { items: [{ ...post, content: 'a'.repeat(20_001) }] }])('rejects malformed Post evidence', (value) => expect(() => parsePosts(value)).toThrow());
});
describe('bounded upstream JSON parsing', () => {
  it('bounds response bytes, invalid JSON, missing bodies and cancellation', async () => {
    for (const response of [new Response('x'.repeat(20)), new Response('bad json'), new Response(null)]) {
      await expect(readJson(response, signal(), 10)).rejects.toBeDefined();
    }
    const controller = new AbortController();
    const pending = readJson(new Response(new ReadableStream({ start() {} })), controller.signal);
    controller.abort();
    await expect(pending).rejects.toBeDefined();
  });
});
describe('explicit feature configuration', () => {
  const env = { EXPLORE_ENABLED: 'true', BEDROCK_REGION: 'us-east-2', BEDROCK_CHAT_MODEL_ID: 'arn:aws:bedrock:us-east-2:123456789012:application-inference-profile/abc123', IDENTITY_SERVICE_URL: 'http://identity:8080', POST_SERVICE_URL: 'http://post:3000' };
  it('requires an application profile and trusted service origins', () => {
    expect(loadConfig(env).explore?.postUrl).toBe('http://post:3000');
    expect(() => loadConfig({ EXPLORE_ENABLED: 'yes' })).toThrow();
    expect(() => loadConfig({ ...env, BEDROCK_CHAT_MODEL_ID: 'haiku' })).toThrow();
    for (const url of ['http://user:pass@host', 'http://host/path', 'file:///tmp/a', 'http://host?q=1', 'http://host#x']) {
      expect(() => loadConfig({ ...env, POST_SERVICE_URL: url })).toThrow();
    }
  });
});
describe('Identity validation under cancellation', () => {
  it('keeps the drain reason instead of reporting identity_unavailable', async () => {
    const controller = new AbortController();
    const fetcher = vi.fn().mockImplementation((_url: string, init: RequestInit) => new Promise((_, reject) => {
      init.signal!.addEventListener('abort', () => reject(init.signal!.reason));
    }));
    const pending = createAuthenticator('http://identity', fetcher)('Bearer token', controller.signal);
    controller.abort(Object.assign(new Error('draining'), { status: 503, code: 'draining' }));
    await expect(pending).rejects.toMatchObject({ code: 'draining' });
  });
  // Real timer. Node 20 does not reliably fire AbortSignal.timeout through AbortSignal.any;
  // the runtime image is Node 24, so this is asserted where it matters.
  it.skipIf(Number(process.versions.node.split('.')[0]) < 22)('still maps its own 2s timeout to identity_unavailable', async () => {
    const fetcher = vi.fn().mockImplementation((_url: string, init: RequestInit) => new Promise((_, reject) => {
      init.signal!.addEventListener('abort', () => reject(init.signal!.reason));
    }));
    await expect(createAuthenticator('http://identity', fetcher)('Bearer token', signal()))
      .rejects.toMatchObject({ status: 503, code: 'identity_unavailable' });
  }, 4000);
});
