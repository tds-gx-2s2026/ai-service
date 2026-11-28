import { afterEach, describe, expect, it, vi } from 'vitest';
import { once } from 'node:events';
import { connect, type AddressInfo } from 'node:net';
import { createApp, shutdown } from '../src/server.js';
import { ServiceError } from '../src/explore/types.js';
import { parseDraftRequest, NOTE_ERRORS, type NotesEndpoint } from '../src/notes/endpoint.js';
import type { NoteDraft } from '../src/notes/service.js';

const ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const DRAFT: NoteDraft = {
  draft_id: 'b'.repeat(24), post_id: 'a'.repeat(24), texto: 'La universidad no suspendió los parciales de diciembre.',
  fuentes: [{ url: 'https://udesa.edu.ar/calendario', titulo: 'Calendario académico' }], expira_en: '2026-11-28T12:00:00.000Z',
};
const active: ReturnType<typeof createApp>[] = [];
const explore = () => ({ authenticate: vi.fn().mockResolvedValue('trusted-user'), explore: vi.fn(), verify: vi.fn() });
const notesFor = (authenticate = vi.fn().mockResolvedValue('trusted-user')) => ({ authenticate, draft: vi.fn().mockResolvedValue(DRAFT) });

async function start(notes?: NotesEndpoint, exploreStub = explore()) {
  const app = createApp({ port: 3000, version: 'test' }, exploreStub, undefined, notes); active.push(app);
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  const port = (app.server.address() as AddressInfo).port;
  const url = `http://127.0.0.1:${port}`;
  const post = (body: string, headers: Record<string, string> = {}, method = 'POST') => fetch(url + '/ai/notes/draft',
    { method, headers: { authorization: 'Bearer user', 'content-type': 'application/json', ...headers }, ...(method === 'GET' ? {} : { body }) });
  return { ...app, url, port, post };
}
afterEach(async () => {
  vi.useRealTimers(); vi.restoreAllMocks();
  for (const app of active.splice(0)) { app.server.closeAllConnections(); if (app.server.listening) await shutdown(app.server, app.drain); }
});
const expectError = async (res: Response, status: number, error: string) => {
  expect(res.status).toBe(status);
  expect(await res.json()).toEqual({ error });
};

describe('POST /ai/notes/draft', () => {
  it('returns 201 JSON with the draft for the authenticated subject', async () => {
    const notes = notesFor(); const { post, url } = await start(notes);
    const res = await post(JSON.stringify({ verificacion_id: ID.toUpperCase() }));
    expect(res.status).toBe(201);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(await res.json()).toEqual(DRAFT);
    expect(notes.draft).toHaveBeenCalledWith(ID, 'trusted-user', 'Bearer user', expect.any(AbortSignal), expect.any(String));
    expect((await (await fetch(url + '/health')).json()).capabilities).toEqual(['explorar', 'verificar', 'notas']);
  });
  it.each([
    ['{}'], ['{"verificacion_id":"no-uuid"}'], ['{"verificacion_id":"' + ID + '","extra":1}'], ['[]'], ['no json'],
    ['{"verificacion_id":' + '"x"'.repeat(600) + '}'], ['{"verificacion_id":1}'], ['null'],
  ])('answers 400 invalid_request to %s', async (body) => {
    const notes = notesFor(); const { post } = await start(notes);
    await expectError(await post(body), 400, 'invalid_request');
    expect(notes.draft).not.toHaveBeenCalled();
  });
  it('answers 400 invalid_request to a non-JSON content type and to bodies over 1 KiB', async () => {
    const notes = notesFor(); const { post } = await start(notes);
    await expectError(await post(JSON.stringify({ verificacion_id: ID }), { 'content-type': 'text/plain' }), 400, 'invalid_request');
    await expectError(await post(`{"verificacion_id":"${ID}"${' '.repeat(1024)}}`), 400, 'invalid_request');
    expect(notes.draft).not.toHaveBeenCalled();
  });
  it('authenticates before reading the body and rejects duplicated Authorization', async () => {
    const notes = notesFor(vi.fn().mockRejectedValue(new ServiceError(401, 'invalid_token')));
    const { post, port } = await start(notes);
    await expectError(await post('no json'), 401, 'invalid_token');
    expect(notes.authenticate).toHaveBeenCalledWith('Bearer user', expect.any(AbortSignal));
    const body = JSON.stringify({ verificacion_id: ID });
    const socket = connect(port, '127.0.0.1');
    let raw = '';
    socket.on('data', (chunk) => { raw += chunk.toString(); });
    socket.write(`POST /ai/notes/draft HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer a\r\nAuthorization: Bearer b\r\n` +
      `Content-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
    await once(socket, 'close');
    expect(raw).toMatch(/^HTTP\/1\.1 401/);
    expect(raw).toContain('{"error":"invalid_token"}');
    expect(notes.authenticate).toHaveBeenCalledTimes(1);
    expect(notes.draft).not.toHaveBeenCalled();
  });
  it.each([
    [new ServiceError(403, 'private_account'), 403], [new ServiceError(404, 'verification_not_found'), 404],
    [new ServiceError(404, 'notes_disabled'), 404], [new ServiceError(409, 'draft_already_created'), 409],
    [new ServiceError(502, 'draft_failed'), 502], [new ServiceError(503, 'post_unavailable'), 503],
  ])('passes through contract error %o', async (error, status) => {
    const notes = notesFor(); notes.draft.mockRejectedValue(error); const { post } = await start(notes);
    const res = await post(JSON.stringify({ verificacion_id: ID }));
    expect(res.headers.get('connection')).toBe('close');
    await expectError(res, status, error.code);
  });
  it('maps non-contract failures to 503 post_unavailable', async () => {
    for (const error of [new ServiceError(503, 'identity_unavailable'), new Error('secret detail'), new ServiceError(503, 'draining'),
      new DOMException('deadline', 'TimeoutError'), new ServiceError(400, 'invalid_body')]) {
      const notes = notesFor(); notes.draft.mockRejectedValue(error); const { post } = await start(notes);
      await expectError(await post(JSON.stringify({ verificacion_id: ID })), 503, 'post_unavailable');
    }
    const notes = notesFor(vi.fn().mockRejectedValue(new ServiceError(503, 'identity_unavailable'))); const { post } = await start(notes);
    await expectError(await post(JSON.stringify({ verificacion_id: ID })), 503, 'post_unavailable');
    const other401 = notesFor(vi.fn().mockRejectedValue(new ServiceError(401, 'token_expired'))); const second = await start(other401);
    await expectError(await second.post(JSON.stringify({ verificacion_id: ID })), 401, 'invalid_token');
  });
  it('answers 405 to other methods and 503 post_unavailable while draining', async () => {
    const notes = notesFor(); const { post, url, drain } = await start(notes);
    const res = await post('', {}, 'GET');
    expect(res.status).toBe(405); expect(res.headers.get('allow')).toBe('POST');
    expect([404, 405]).toContain((await fetch(url + '/ai/notes/draft/', { method: 'POST' })).status);
    drain();
    await expectError(await post(JSON.stringify({ verificacion_id: ID })), 503, 'post_unavailable');
    expect(notes.authenticate).not.toHaveBeenCalled();
    expect(notes.draft).not.toHaveBeenCalled();
  });
  it('caps the request at 28 s', async () => {
    const cap = new AbortController();
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const spy = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => ms === 28_000 ? cap.signal : timeout(ms));
    const notes = notesFor();
    let started!: () => void;
    const running = new Promise<void>((resolve) => { started = resolve; });
    notes.draft.mockImplementation((_id, _sub, _auth, signal: AbortSignal) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true }); started();
    }));
    const { post } = await start(notes);
    const response = post(JSON.stringify({ verificacion_id: ID }));
    await running;
    expect(spy).toHaveBeenCalledWith(28_000);
    cap.abort(new DOMException('cap', 'TimeoutError'));
    await expectError(await response, 503, 'post_unavailable');
  });
  it('answers 404 notes_disabled when notes are not wired, without calling Identity', async () => {
    const stub = explore(); const { post, url } = await start(undefined, stub);
    await expectError(await post(JSON.stringify({ verificacion_id: ID })), 404, 'notes_disabled');
    await expectError(await post('', {}, 'GET'), 404, 'notes_disabled');
    expect(stub.authenticate).not.toHaveBeenCalled();
    expect((await (await fetch(url + '/health')).json()).capabilities).toEqual(['explorar', 'verificar']);
  });
  it('never logs the body or the token', async () => {
    const lines: string[] = [];
    const capture = (chunk: unknown) => { lines.push(String(chunk)); return true; };
    vi.spyOn(process.stdout, 'write').mockImplementation(capture);
    vi.spyOn(process.stderr, 'write').mockImplementation(capture);
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, level).mockImplementation((...a) => { lines.push(a.join(' ')); });
    const notes = notesFor(); const { post } = await start(notes);
    await post(JSON.stringify({ verificacion_id: ID }), { authorization: 'Bearer secret-jwt' });
    notes.draft.mockRejectedValue(new Error('boom'));
    await post(JSON.stringify({ verificacion_id: ID }), { authorization: 'Bearer secret-jwt' });
    await post('{"verificacion_id":"secret-body"}', { authorization: 'Bearer secret-jwt' });
    expect(lines.join('\n')).not.toMatch(/secret|verificacion_id|Bearer/);
  });
});

describe('draft request schema', () => {
  it('returns the id lowercased and accepts only the 8 contract codes', () => {
    expect(parseDraftRequest({ verificacion_id: ID.toUpperCase() })).toBe(ID);
    expect(() => parseDraftRequest({ verificacion_id: ` ${ID}` })).toThrow(ServiceError);
    expect([...NOTE_ERRORS].sort()).toEqual(['draft_already_created', 'draft_failed', 'invalid_request', 'invalid_token',
      'notes_disabled', 'post_unavailable', 'private_account', 'verification_not_found']);
  });
});
