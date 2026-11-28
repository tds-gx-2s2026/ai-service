import { describe, expect, it, vi } from 'vitest';
import { createPostDrafts } from '../src/notes/post-drafts.js';
import { ServiceError } from '../src/explore/types.js';

const POST = 'a'.repeat(24);
const KEY = 'k'.repeat(32);
const body = { text: 'El campus queda en Vito Dumas 284.', sources: [{ url: 'https://www.udesa.edu.ar/x', title: 'X' }], promptVersion: 'notas-redactor-v1' };
const signal = new AbortController().signal;
const good = { id: 'b'.repeat(24), postId: POST, ...body, expiresAt: '2026-11-28T12:00:00.000Z' };

describe('cliente de borradores de post-service', () => {
  it('POSTs only to the internal drafts route with the key and the user JWT', async () => {
    const fetcher = vi.fn().mockResolvedValue(Response.json(good, { status: 201 }));
    const created = await createPostDrafts('http://post:3000', KEY, fetcher).create(POST, 'Bearer user', body, signal);
    expect(created).toEqual({ id: 'b'.repeat(24), postId: POST, text: body.text, sources: body.sources, expiresAt: '2026-11-28T12:00:00.000Z' });
    const [url, init] = fetcher.mock.calls[0]!;
    expect(url).toBe(`http://post:3000/internal/posts/${POST}/context-notes/drafts`);
    expect(init).toMatchObject({ method: 'POST', redirect: 'error', headers: { 'x-internal-api-key': KEY, authorization: 'Bearer user', 'content-type': 'application/json' } });
    expect(JSON.parse(init.body)).toEqual(body);
  });

  it.each([
    [400, { code: 'invalid_draft' }, 502, 'draft_failed'],
    [401, {}, 503, 'post_unavailable'],
    [403, { code: 'private_account' }, 403, 'private_account'],
    [403, {}, 503, 'post_unavailable'],
    [404, { code: 'post_not_found' }, 404, 'verification_not_found'],
    [404, { code: 'context_notes_disabled' }, 404, 'notes_disabled'],
    [404, {}, 503, 'post_unavailable'],
    [429, {}, 503, 'post_unavailable'],
    [500, {}, 503, 'post_unavailable'],
    [503, {}, 503, 'post_unavailable'],
    [200, {}, 503, 'post_unavailable'],
  ])('maps post-service %i %j to %i %s', async (status, payload, want, code) => {
    const fetcher = vi.fn().mockResolvedValue(Response.json({ statusCode: status, message: 'm', ...payload }, { status }));
    const err = await createPostDrafts('http://post:3000', KEY, fetcher).create(POST, 'Bearer user', body, signal).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ServiceError);
    expect(err).toMatchObject({ status: want, code });
  });

  it('tolerates an unreadable error body', async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response('not json', { status: 403 }));
    await expect(createPostDrafts('http://post:3000', KEY, fetcher).create(POST, 'Bearer user', body, signal)).rejects.toMatchObject({ status: 503, code: 'post_unavailable' });
  });

  it('maps network errors, timeouts and malformed 201 bodies to 503 post_unavailable', async () => {
    const bad: unknown[] = [
      { ...good, id: 'xyz' }, { ...good, postId: 'xyz' }, { ...good, expiresAt: 'nope' }, { ...good, expiresAt: 5 },
      { ...good, sources: 'x' }, { ...good, sources: [{ url: 1, title: 'x' }] }, { ...good, sources: [null] }, { ...good, text: 5 }, [], null,
    ];
    const cases: Array<() => Promise<Response>> = [
      () => Promise.reject(new TypeError('fetch failed')),
      () => Promise.reject(new DOMException('timeout', 'TimeoutError')),
      ...bad.map((b) => () => Promise.resolve(Response.json(b, { status: 201 }))),
    ];
    for (const run of cases) {
      const drafts = createPostDrafts('http://post:3000', KEY, vi.fn(run));
      await expect(drafts.create(POST, 'Bearer user', body, signal)).rejects.toMatchObject({ status: 503, code: 'post_unavailable' });
    }
  });

  it('rethrows the abort reason when the caller aborted', async () => {
    const controller = new AbortController();
    const fetcher = vi.fn().mockImplementation(() => { controller.abort(new Error('deadline')); return Promise.reject(new Error('aborted')); });
    await expect(createPostDrafts('http://post:3000', KEY, fetcher).create(POST, 'Bearer user', body, controller.signal)).rejects.toThrow('deadline');
  });

  it('accepts a 201 whose postId differs from the requested id (a repost resolves to the original)', async () => {
    const fetcher = vi.fn().mockResolvedValue(Response.json({ ...good, postId: 'c'.repeat(24) }, { status: 201 }));
    const created = await createPostDrafts('http://post:3000', KEY, fetcher).create(POST, 'Bearer user', body, signal);
    expect(created.postId).toBe('c'.repeat(24));
  });

  it('logs a bare 401 as a configuration problem without the key', async () => {
    const audit = vi.fn();
    const fetcher = vi.fn().mockResolvedValue(Response.json({ statusCode: 401, message: 'Unauthorized' }, { status: 401 }));
    await expect(createPostDrafts('http://post:3000', KEY, fetcher, audit).create(POST, 'Bearer user', body, signal)).rejects.toMatchObject({ status: 503 });
    expect(audit).toHaveBeenCalledWith({ event: 'post_drafts', status: 'unauthorized' });
    const logged = JSON.stringify(audit.mock.calls);
    expect(logged).not.toContain(KEY);
    expect(logged).not.toContain('Bearer');
  });

  it('rejects an invalid post id before any request', async () => {
    const fetcher = vi.fn();
    await expect(createPostDrafts('http://post:3000', KEY, fetcher).create('xyz', 'Bearer user', body, signal)).rejects.toMatchObject({ status: 400, code: 'invalid_request' });
    expect(fetcher).not.toHaveBeenCalled();
  });
});
