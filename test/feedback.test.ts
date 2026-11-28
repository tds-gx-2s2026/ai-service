import { afterEach, describe, expect, it, vi } from 'vitest';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { createApp, shutdown } from '../src/server.js';
import { createFeedbackSigner, parseFeedback } from '../src/explore/feedback.js';
import type { ExploreEndpoint } from '../src/explore/endpoint.js';
import { ServiceError } from '../src/explore/types.js';

const traceId = 'ab'.repeat(16);
const active: ReturnType<typeof createApp>[] = [];
async function start(endpoint?: ExploreEndpoint) {
  const app = createApp({ port: 3000, version: 'test' }, endpoint); active.push(app);
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  return `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
}
afterEach(async () => {
  for (const app of active.splice(0)) { app.server.closeAllConnections(); if (app.server.listening) await shutdown(app.server, app.drain); }
});
const result = { tipo: 'explorar' as const, resumen: null, posts: [], afirmaciones: [] as [] };
function endpoint(user = 'user-1', withSubmit = true) {
  const signer = createFeedbackSigner();
  const submit = vi.fn();
  const count = vi.fn();
  const api = {
    authenticate: vi.fn().mockResolvedValue(user),
    explore: vi.fn().mockResolvedValue(result),
    feedback: { signer, ...(withSubmit ? { submit } : {}), count },
  };
  return { api, signer, submit, count };
}
function vote(url: string, body: string, headers: Record<string, string> = {}, method = 'POST') {
  return fetch(url + '/ai/assistant/feedback', { method, headers: { authorization: 'Bearer user', 'content-type': 'application/json', ...headers }, ...(method === 'POST' ? { body } : {}) });
}

describe('consulta_id firmado', () => {
  it('sólo verifica para el mismo usuario, con el mismo modo y la misma clave', () => {
    const signer = createFeedbackSigner();
    const id = signer.sign(traceId, 'verificar', 'user-1')!;
    expect(id).toMatch(/^[a-f0-9]{32}\.verificar\.[A-Za-z0-9_-]{32}$/);
    expect(signer.verify(id, 'user-1')).toEqual({ traceId, mode: 'verificar' });
    expect(signer.verify(id, 'user-2')).toBeUndefined();
    expect(signer.verify(id.replace('.verificar.', '.explorar.'), 'user-1')).toBeUndefined();
    // Un reinicio genera otra clave: los ids viejos dejan de valer.
    expect(createFeedbackSigner().verify(id, 'user-1')).toBeUndefined();
  });
  it('no emite ni acepta ids sin trace real o con formato inválido', () => {
    const signer = createFeedbackSigner();
    expect(signer.sign('0'.repeat(32), 'explorar', 'u')).toBeUndefined();
    expect(signer.sign('no-hex', 'explorar', 'u')).toBeUndefined();
    expect(signer.verify(`${'0'.repeat(32)}.explorar.${'a'.repeat(32)}`, 'u')).toBeUndefined();
    for (const bad of ['', 'x', `${traceId}.otro.${'a'.repeat(32)}`, `${traceId}.explorar.corta`]) expect(signer.verify(bad, 'u')).toBeUndefined();
  });
  it('valida el body estricto', () => {
    expect(parseFeedback({ consulta_id: 'x', valor: 'positivo' })).toEqual({ consultaId: 'x', valor: 'positivo' });
    for (const bad of [null, [], { consulta_id: 'x' }, { consulta_id: 'x', valor: 'meh' }, { consulta_id: 1, valor: 'negativo' },
      { consulta_id: 'x', valor: 'positivo', extra: 1 }, { consulta_id: 'x'.repeat(201), valor: 'positivo' }]) {
      expect(() => parseFeedback(bad)).toThrow(ServiceError);
    }
  });
});

describe('POST /ai/assistant/feedback', () => {
  it('acepta el voto del dueño de la consulta y lo manda a Langfuse con su modo', async () => {
    const { api, signer, submit, count } = endpoint();
    const url = await start(api);
    const id = signer.sign(traceId, 'explorar', 'user-1')!;
    const response = await vote(url, JSON.stringify({ consulta_id: id, valor: 'negativo' }));
    expect(response.status).toBe(204);
    expect(submit).toHaveBeenCalledWith(traceId, 'negativo');
    expect(count).toHaveBeenCalledWith('explorar', 'negativo');
    expect(api.authenticate.mock.calls[0]![0]).toBe('Bearer user');
  });
  it('responde 404 si la consulta es de otro usuario, sin mandar nada', async () => {
    const { api, signer, submit } = endpoint('user-2');
    const url = await start(api);
    const id = signer.sign(traceId, 'explorar', 'user-1')!;
    const response = await vote(url, JSON.stringify({ consulta_id: id, valor: 'positivo' }));
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'Consulta no encontrada' });
    expect(submit).not.toHaveBeenCalled();
  });
  it('rechaza sesión inválida, body inválido o de más de 1 KiB, y métodos que no son POST', async () => {
    const { api, signer, submit } = endpoint();
    const url = await start(api);
    const id = signer.sign(traceId, 'verificar', 'user-1')!;
    api.authenticate.mockRejectedValueOnce(new ServiceError(401, 'invalid_token'));
    expect((await vote(url, JSON.stringify({ consulta_id: id, valor: 'positivo' }))).status).toBe(401);
    expect((await vote(url, JSON.stringify({ consulta_id: id, valor: 'positivo', extra: 1 }))).status).toBe(400);
    expect((await vote(url, '{no json')).status).toBe(400);
    expect((await vote(url, JSON.stringify({ consulta_id: id, valor: 'positivo', pad: 'x'.repeat(1100) }))).status).toBe(400);
    expect((await vote(url, JSON.stringify({ consulta_id: id, valor: 'positivo' }), { 'content-type': 'text/plain' })).status).toBe(400);
    expect((await vote(url, '', {}, 'GET')).status).toBe(405);
    expect(submit).not.toHaveBeenCalled();
  });
  it('sin Langfuse acepta el voto y no manda nada', async () => {
    const { api, signer, submit } = endpoint('user-1', false);
    const url = await start(api);
    const id = signer.sign(traceId, 'explorar', 'user-1')!;
    expect((await vote(url, JSON.stringify({ consulta_id: id, valor: 'positivo' }))).status).toBe(204);
    expect(submit).not.toHaveBeenCalled();
  });
  it('responde 404 si el asistente no tiene feedback y 503 si Identity no está', async () => {
    expect((await vote(await start(), '{}')).status).toBe(404);
    const { api, signer } = endpoint();
    api.authenticate.mockRejectedValueOnce(new Error('caído'));
    const url = await start(api);
    const id = signer.sign(traceId, 'explorar', 'user-1')!;
    expect((await vote(url, JSON.stringify({ consulta_id: id, valor: 'positivo' }))).status).toBe(503);
  });
  it('sin trace activo, fin no lleva consulta_id', async () => {
    const { api } = endpoint();
    const url = await start(api);
    const stream = await (await fetch(url + '/ai/assistant', { method: 'POST', headers: { authorization: 'Bearer user', 'content-type': 'application/json' }, body: '{"pregunta":"hola"}' })).text();
    expect(stream).toContain('event: fin\ndata: {}');
  });
});
