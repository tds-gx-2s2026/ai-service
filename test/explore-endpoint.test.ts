import { afterEach, describe, expect, it, vi } from 'vitest';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { createApp, shutdown } from '../src/server.js';
import { parseQuestion, type ExploreEndpoint } from '../src/explore/endpoint.js';
import { createExplorer } from '../src/explore/agent.js';
import { createAuthenticator } from '../src/explore/auth.js';
import { createPostTools } from '../src/explore/post-tools.js';
import { ServiceError } from '../src/explore/types.js';
import { createVerificationStore } from '../src/notes/verification-store.js';
const active: ReturnType<typeof createApp>[] = [];
async function start(endpoint: ExploreEndpoint) {
  const app = createApp({ port: 3000, version: 'test' }, endpoint); active.push(app);
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  return { ...app, url: `http://127.0.0.1:${(app.server.address() as AddressInfo).port}` };
}
afterEach(async () => {
  vi.useRealTimers();
  for (const app of active.splice(0)) { app.server.closeAllConnections(); if (app.server.listening) await shutdown(app.server, app.drain); }
});
const result = { tipo: 'explorar' as const, resumen: null, posts: [], afirmaciones: [] as [] };
const endpoint = () => ({ authenticate: vi.fn().mockResolvedValue('trusted-user'), explore: vi.fn().mockResolvedValue(result) });
function send(url: string, value: string, headers: Record<string, string> = {}) {
  return fetch(url + '/ai/assistant', { method: 'POST', headers: { authorization: 'Bearer user', 'content-type': 'application/json', ...headers }, body: value });
}
describe('private assistant SSE endpoint', () => {
  it('emits progress, result and completion after authentication', async () => {
    const api = endpoint(); const { url } = await start(api);
    const response = await send(url, JSON.stringify({ pregunta: '¿Hay clases?' }));
    expect(response.status).toBe(200); expect(response.headers.get('content-type')).toContain('text/event-stream');
    expect(response.headers.get('x-accel-buffering')).toBe('no');
    const stream = await response.text();
    expect(stream).toContain('event: progreso'); expect(stream).toContain('event: resultado'); expect(stream).toContain('event: fin');
    expect(stream).not.toContain('Bearer');
    expect(api.authenticate).toHaveBeenCalledTimes(2);
    expect(api.explore.mock.calls[0]!.slice(0,3)).toEqual(['¿Hay clases?', undefined, 'Bearer user']);
    expect((await (await fetch(url + '/health')).json()).capabilities).toEqual(['explorar']);
  });
  it('withholds results when Identity revokes the session during generation', async () => {
    const api = endpoint();
    api.authenticate.mockResolvedValueOnce('trusted-user').mockRejectedValueOnce(new ServiceError(401, 'invalid_token'));
    const { url } = await start(api);
    const stream = await (await send(url, '{"pregunta":"hola"}')).text();
    expect(stream).toContain('invalid_token');
    expect(stream).not.toContain('event: resultado');
    expect(stream).not.toContain('event: fin');
  });
  it('lets in-flight streams finish during drain and aborts remaining ones only after grace expires', async () => {
    const api = endpoint();
    let started!: () => void;
    let finish!: (value: typeof result) => void;
    const running = new Promise<void>((resolve) => { started = resolve; });
    api.explore.mockImplementation((_q, _p, _a, signal: AbortSignal) => new Promise((resolve, reject) => {
      finish = resolve;
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      started();
    }));
    const { url, server, drain } = await start(api);
    const response = await send(url, '{"pregunta":"hola"}');
    await running;
    const shuttingDown = shutdown(server, drain, 500);
    // drain() alone only sets ready = false without aborting the active stream.
    expect(api.explore.mock.calls[0]![3].aborted).toBe(false);
    finish({ ...result, resumen: 'Completado en gracia' });
    const stream = await response.text();
    await shuttingDown;
    expect(stream).toContain('event: resultado');
    expect(stream).toContain('Completado en gracia');
    expect(stream).toContain('event: fin');
  });
  it('cancels still-running streams with a terminal draining event once grace expires', async () => {
    const api = endpoint();
    let started!: () => void;
    let exploreSignal!: AbortSignal;
    const running = new Promise<void>((resolve) => { started = resolve; });
    api.explore.mockImplementation((_q, _p, _a, signal: AbortSignal) => new Promise((_, reject) => {
      exploreSignal = signal;
      signal.addEventListener('abort', () => reject(signal.reason), { once: true }); started();
    }));
    const { url, server, drain } = await start(api);
    const response = await send(url, '{"pregunta":"hola"}');
    await running;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const shuttingDown = shutdown(server, drain, 1_000);
    await vi.advanceTimersByTimeAsync(999);
    expect(exploreSignal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(exploreSignal.aborted).toBe(true);
    vi.useRealTimers();
    const stream = await response.text();
    await shuttingDown;
    expect(stream).toContain('draining'); expect(stream).toContain('event: error');
    expect(stream).not.toContain('event: resultado');
  });
  it('emits draining error through real createExplorer when grace expires during model call', async () => {
    let modelStarted!: () => void;
    let modelSignal!: AbortSignal;
    const waiting = new Promise<void>((resolve) => { modelStarted = resolve; });
    const explore = createExplorer(
      { converse: (_m, signal) => new Promise((_, reject) => {
        modelSignal = signal;
        modelStarted();
        signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
      }) },
      { execute: vi.fn().mockResolvedValue([]) },
    );
    const api = { authenticate: vi.fn().mockResolvedValue('trusted-user'), explore };
    const { url, server, drain } = await start(api);
    const response = await send(url, '{"pregunta":"hola"}');
    await waiting;
    const shuttingDown = shutdown(server, drain, 50);
    expect(modelSignal.aborted).toBe(false);
    const stream = await response.text();
    await shuttingDown;
    expect(stream).toContain('event: error');
    expect(stream).toContain('draining');
    expect(stream).not.toContain('event: resultado');
  });
  it('emits draining error and closes even if explore ignores abort after grace expires', async () => {
    const api = endpoint();
    let started!: () => void;
    const running = new Promise<void>((resolve) => { started = resolve; });
    api.explore.mockImplementation(() => new Promise(() => { started(); }));
    const { url, server, drain } = await start(api);
    const response = await send(url, '{"pregunta":"hola"}');
    await running;
    const shuttingDown = shutdown(server, drain, 20);
    const stream = await response.text();
    await shuttingDown;
    expect(stream).toContain('event: error');
    expect(stream).toContain('draining');
    expect(stream).not.toContain('event: resultado');
  });
  it('rejects unauthenticated/Identity unavailable before SSE/model access', async () => {
    for (const status of [401, 503]) {
      const api = endpoint(); api.authenticate.mockRejectedValue(new ServiceError(status, 'identity_failure'));
      const { url } = await start(api); const response = await send(url, '{}');
      expect(response.status).toBe(status); expect(response.headers.get('content-type')).toContain('application/json');
      expect(api.explore).not.toHaveBeenCalled();
    }
  });
  it('rejects invalid and oversized input before model access', async () => {
    const api = endpoint(); const { url } = await start(api);
    expect((await send(url, '{')).status).toBe(400);
    expect((await send(url, '{}')).status).toBe(400);
    expect((await send(url, '{}', { 'content-type': 'text/plain' })).status).toBe(415);
    expect((await send(url, JSON.stringify({ pregunta: 'a'.repeat(20_000) }))).status).toBe(413);
    expect(api.explore).not.toHaveBeenCalled();
  });
  it('does not accept traffic when draining', async () => {
    const api = endpoint(); const { url, drain } = await start(api); drain();
    expect((await send(url, '{"pregunta":"hola"}')).status).toBe(503);
    expect(api.authenticate).not.toHaveBeenCalled();
  });
  it('emits a safe SSE error if the session is revoked during tools', async () => {
    const api = endpoint(); api.explore.mockRejectedValue(new ServiceError(401, 'invalid_token'));
    const { url } = await start(api); const text = await (await send(url, '{"pregunta":"hola"}')).text();
    expect(text).toContain('event: error'); expect(text).toContain('invalid_token'); expect(text).not.toContain('event: resultado');
  });
  it('does not leak unexpected internal errors', async () => {
    const api = endpoint(); api.explore.mockRejectedValue(new Error('secret credentials'));
    const { url } = await start(api); const text = await (await send(url, '{"pregunta":"hola"}')).text();
    expect(text).toContain('explore_unavailable'); expect(text).not.toContain('secret');
  });
  it('cancels ongoing model work when the client disconnects', async () => {
    const api = endpoint(); let aborted = false;
    api.explore.mockImplementation((_q, _p, _a, signal: AbortSignal) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => { aborted = true; reject(signal.reason); });
    }));
    const { url } = await start(api);
    const cancel = new AbortController();
    const response = await fetch(url + '/ai/assistant', { method: 'POST', signal: cancel.signal, headers: { 'content-type': 'application/json', authorization: 'Bearer user' }, body: '{"pregunta":"hola"}' });
    cancel.abort(); await response.body?.cancel().catch(() => {});
    await vi.waitFor(() => expect(aborted).toBe(true));
  });
  it('isolates concurrent users end-to-end through Identity/Post adapters and SSE', async () => {
    const idA = 'a'.repeat(24), idB = 'b'.repeat(24);
    const identity = createAuthenticator('http://identity', vi.fn().mockImplementation((_url, options) => Promise.resolve(new Response(JSON.stringify({
      sub: options.headers.authorization === 'Bearer A' ? '11111111-1111-4111-8111-111111111111' : '22222222-2222-4222-8222-222222222222', sid: '33333333-3333-4333-8333-333333333333', role: 'USER',
    })))));
    const postFetch = vi.fn().mockImplementation((_url, options) => {
      const id = options.headers.authorization === 'Bearer A' ? idA : idB;
      return Promise.resolve(new Response(JSON.stringify({ items: [{ id, content: `Sólo para ${id}`, createdAt: '2026-11-23' }] })));
    });
    const model = { converse: vi.fn().mockImplementation((messages) => {
      const id = messages[2].content[0].result.posts[0].id;
      return Promise.resolve({ content: [{ text: JSON.stringify({ resumen: `Resumen [post:${id}]`, citas: [id] }) }] });
    }) };
    const { url } = await start({ authenticate: identity, explore: createExplorer(model, createPostTools('http://post', postFetch)) });
    const [a, b] = await Promise.all(['A', 'B'].map(async (actor) => (await send(url, '{"pregunta":"clases"}', { authorization: `Bearer ${actor}` })).text()));
    expect(a).toContain(idA); expect(a).not.toContain(idB); expect(b).toContain(idB); expect(b).not.toContain(idA);
  });
});
describe('request schema', () => {
  it.each([null, [], { pregunta: '' }, { pregunta: 'hola', admin: true }, { pregunta: 'hola', post_id: '../evil' }, { pregunta: 'hola', modo: 'publicar' }, { pregunta: 'hola', modo: 1 }])('rejects invalid input', (value) => expect(() => parseQuestion(value)).toThrow());
  it('accepts optional post context without accepting a user identifier', () => {
    expect(parseQuestion({ pregunta: ' hola ', post_id: 'a'.repeat(24) })).toEqual({ pregunta: 'hola', postId: 'a'.repeat(24), modo: 'explorar' });
  });
  it('accepts an explicit mode, defaulting to explorar', () => {
    expect(parseQuestion({ pregunta: 'hola', modo: 'verificar' })).toEqual({ pregunta: 'hola', modo: 'verificar' });
    expect(parseQuestion({ pregunta: 'hola', modo: 'explorar' })).toEqual({ pregunta: 'hola', modo: 'explorar' });
  });
});
describe('verify mode routing', () => {
  const verified = { tipo: 'verificar' as const, resumen: null, posts: [], afirmaciones: [] };
  it('routes modo verificar to the verifier and advertises the capability', async () => {
    const api = { ...endpoint(), verify: vi.fn().mockResolvedValue(verified) };
    const { url } = await start(api);
    const stream = await (await send(url, JSON.stringify({ pregunta: '¿Es verdad?', post_id: 'a'.repeat(24), modo: 'verificar' }))).text();
    expect(stream).toContain('"tipo":"verificar"');
    expect(stream).toContain('event: fin');
    expect(api.explore).not.toHaveBeenCalled();
    expect(api.verify.mock.calls[0]!.slice(0, 3)).toEqual(['¿Es verdad?', 'a'.repeat(24), 'Bearer user']);
    expect((await (await fetch(url + '/health')).json()).capabilities).toEqual(['explorar', 'verificar']);
  });
  const POST = 'a'.repeat(24);
  const verdict = (veredicto: string) => ({ afirmacion: 'x', veredicto, explicacion: 'e', fuentes: [{ url: 'https://www.argentina.gob.ar/a', titulo: 't', cita: 'c'.repeat(30) }] });
  const makeFalso = () => ({ tipo: 'verificar' as const, resumen: null, posts: [{ id: POST, content: 'x', createdAt: '2026-11-27T00:00:00Z' }], afirmaciones: [verdict('falso')] });
  const falsoResult = makeFalso();
  const ask = async (api: ExploreEndpoint, body: object) => {
    const { url } = await start(api);
    return (await send(url, JSON.stringify({ pregunta: '¿Es verdad?', modo: 'verificar', ...body }))).text();
  };
  it('adds verificacion_id when notes remember a post verification, bound to the authenticated subject', async () => {
    const remember = vi.fn().mockReturnValue('11111111-2222-4333-8444-555555555555');
    const api = { ...endpoint(), verify: vi.fn().mockImplementation(async () => makeFalso()), notes: { remember } };
    const stream = await ask(api, { post_id: POST });
    expect(stream).toContain('"verificacion_id":"11111111-2222-4333-8444-555555555555"');
    expect(remember).toHaveBeenCalledWith('trusted-user', POST, falsoResult.afirmaciones);
    expect(remember.mock.invocationCallOrder[0]).toBeGreaterThan(api.authenticate.mock.invocationCallOrder[1]!);
  });
  it('keeps verificacion_id out of the result handed to observability and completed', async () => {
    const remember = vi.fn().mockReturnValue('11111111-2222-4333-8444-555555555555');
    const completed = vi.fn();
    const api = { ...endpoint(), verify: vi.fn().mockImplementation(async () => makeFalso()), notes: { remember }, completed };
    const counter = { add: vi.fn() };
    const histogram = { record: vi.fn() };
    const metrics = { verdicts: counter, invalid: counter, requests: counter, http: counter, duration: histogram, httpDuration: histogram, toolsPerRequest: histogram };
    const telemetry = { assistant: { model: 'm', capture: false, metrics }, logger: { write: vi.fn() } };
    const app = createApp({ port: 3000, version: 'test' }, api, telemetry as never); active.push(app);
    app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
    const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    const stream = await (await send(url, JSON.stringify({ pregunta: '¿Es verdad?', modo: 'verificar', post_id: POST }))).text();
    expect(stream).toContain('"verificacion_id":"11111111-2222-4333-8444-555555555555"');
    expect(completed).toHaveBeenCalledTimes(1);
    expect(completed.mock.calls[0]![1]).not.toHaveProperty('verificacion_id');
  });
  it('omits verificacion_id without post_id, when remember declines, when the post was not read, and when notes are off', async () => {
    const remember = vi.fn().mockReturnValue(undefined);
    let api: ExploreEndpoint & { verify: ReturnType<typeof vi.fn> } = { ...endpoint(), verify: vi.fn().mockImplementation(async () => makeFalso()), notes: { remember } };
    expect(await ask(api, {})).not.toContain('verificacion_id');
    expect(remember).not.toHaveBeenCalled();
    expect(await ask(api, { post_id: POST })).not.toContain('verificacion_id');
    expect(remember).toHaveBeenCalledTimes(1);
    remember.mockClear();
    api = { ...endpoint(), verify: vi.fn().mockImplementation(async () => ({ ...makeFalso(), posts: [] })), notes: { remember: remember.mockReturnValue('id') } };
    expect(await ask(api, { post_id: POST })).not.toContain('verificacion_id');
    expect(remember).not.toHaveBeenCalled();
    api = { ...endpoint(), verify: vi.fn().mockImplementation(async () => makeFalso()) };
    expect(await ask(api, { post_id: POST })).not.toContain('verificacion_id');
  });
  it('never remembers an explorar result', async () => {
    const remember = vi.fn().mockReturnValue('id');
    const api = { ...endpoint(), verify: vi.fn(), notes: { remember } };
    const { url } = await start(api);
    const stream = await (await send(url, JSON.stringify({ pregunta: 'hola', post_id: POST }))).text();
    expect(stream).toContain('event: resultado');
    expect(remember).not.toHaveBeenCalled();
    expect(stream).not.toContain('verificacion_id');
  });
  it('a false claim only in the pregunta yields no verificacion_id', async () => {
    const result = { ...makeFalso(), afirmaciones: [verdict('verdadero')] };
    const api = { ...endpoint(), verify: vi.fn().mockResolvedValue(result), notes: createVerificationStore() };
    expect(await ask(api, { post_id: POST })).not.toContain('verificacion_id');
  });
  it('keeps explorar as the default even when verify is available', async () => {
    const api = { ...endpoint(), verify: vi.fn() };
    const { url } = await start(api);
    await (await send(url, JSON.stringify({ pregunta: 'hola' }))).text();
    expect(api.explore).toHaveBeenCalledTimes(1);
    expect(api.verify).not.toHaveBeenCalled();
  });
  it('answers 404 before opening the stream when verify is disabled', async () => {
    const api = endpoint();
    const { url } = await start(api);
    const response = await send(url, JSON.stringify({ pregunta: 'hola', modo: 'verificar' }));
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'verify_disabled' });
    expect(api.explore).not.toHaveBeenCalled();
  });
});
