import { afterEach, describe, expect, it } from 'vitest';
import { once } from 'node:events';
import { connect } from 'node:net';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp, shutdown } from '../src/server.js';
import type { ExploreOutput } from '../src/explore/types.js';

const active: ReturnType<typeof createApp>[] = [];
async function start() {
  const app = createApp({ port: 3000, version: 'abc123' });
  active.push(app);
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const port = (app.server.address() as AddressInfo).port;
  return { ...app, port, url: `http://127.0.0.1:${port}` };
}
afterEach(async () => {
  for (const app of active.splice(0)) {
    app.server.closeAllConnections();
    if (app.server.listening) await shutdown(app.server, app.drain);
  }
});
describe('infrastructure HTTP surface', () => {
  it('reports version, no AI capability, and no sensitive configuration', async () => {
    const { url } = await start();
    for (const path of ['/health', '/ready?probe=1']) {
      const res = await fetch(url + path);
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(await res.json()).toEqual({ status: 'ok', service: 'ai-service', version: 'abc123', capabilities: [] });
    }
    const head = await fetch(url + '/health', { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
  });
  it('does not accidentally expose user routes or internal tools', async () => {
    const { url } = await start();
    for (const path of ['/', '/api/ai/assistant', '/internal/tools', '/health/extra', '/health/', '/ready/']) {
      expect((await fetch(url + path)).status).toBe(404);
    }
    const res = await fetch(url + '/api/ai/assistant', { method: 'POST', body: '{}' });
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe('GET, HEAD');
  });
  it('stops readiness while liveness remains healthy during drain', async () => {
    const { url, drain } = await start();
    drain();
    const ready = await fetch(url + '/ready');
    expect(ready.status).toBe(503);
    expect((await ready.json()).status).toBe('draining');
    expect((await fetch(url + '/health')).status).toBe(200);
  });
  it('closes a listening server gracefully', async () => {
    const { server, drain } = await start();
    await shutdown(server, drain);
    expect(server.listening).toBe(false);
  });
  it('bounds shutdown even when an in-flight handler never responds', async () => {
    const server = createServer(() => { /* Simulate a stuck future tool handler. */ });
    const drain = () => {};
    active.push({ server, drain });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const socket = connect((server.address() as AddressInfo).port, '127.0.0.1');
    socket.on('error', () => {});
    const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
    await once(socket, 'connect');
    const request = once(server, 'request');
    socket.write('GET /health HTTP/1.1\r\nHost: localhost\r\n\r\n');
    await request;
    await shutdown(server, drain, 20);
    socket.resume();
    await closed;
    expect(socket.destroyed).toBe(true);
  });
  it('surfaces an invalid shutdown lifecycle', async () => {
    const { server, drain } = createApp({ port: 3000, version: 'local' });
    await expect(shutdown(server, drain)).rejects.toThrow();
  });
  it('shares the same shutdown promise across concurrent and repeated calls', async () => {
    const { server, drain } = await start();
    let drainCalls = 0;
    const trackedDrain = () => { drainCalls++; drain(); };
    const first = shutdown(server, trackedDrain);
    const second = shutdown(server, trackedDrain);
    expect(second).toBe(first);
    await Promise.all([first, second]);
    await expect(shutdown(server, trackedDrain)).resolves.toBeUndefined();
    expect(drainCalls).toBe(1);
  });
  it('answers the early notes errors as JSON', async () => {
    const off = createApp({ port: 3000, version: 'abc123' }); active.push(off);
    off.server.listen(0, '127.0.0.1'); await once(off.server, 'listening');
    const disabled = await fetch(`http://127.0.0.1:${(off.server.address() as AddressInfo).port}/ai/notes/draft`, { method: 'POST' });
    expect(disabled.status).toBe(404);
    expect(disabled.headers.get('content-type')).toContain('application/json');
    expect(await disabled.json()).toEqual({ error: 'notes_disabled' });
    const on = createApp({ port: 3000, version: 'abc123' }, undefined, undefined, { authenticate: async () => 'u', draft: async () => { throw new Error('x'); } } as never); active.push(on);
    on.server.listen(0, '127.0.0.1'); await once(on.server, 'listening');
    on.drain();
    const draining = await fetch(`http://127.0.0.1:${(on.server.address() as AddressInfo).port}/ai/notes/draft`, { method: 'POST' });
    expect(draining.status).toBe(503);
    expect(draining.headers.get('content-type')).toContain('application/json');
    expect(await draining.json()).toEqual({ error: 'post_unavailable' });
  });
  it('does not cut socket A final event when socket B finishes during drain', async () => {
    const resolvers = new Map<string, (value: ExploreOutput) => void>();
    const app = createApp(
      { port: 3000, version: 'abc123' },
      {
        authenticate: async () => 'trusted-user',
        explore: (question) => new Promise((resolve) => { resolvers.set(question, resolve); }),
      },
    );
    active.push(app);
    app.server.listen(0, '127.0.0.1');
    await once(app.server, 'listening');
    const port = (app.server.address() as AddressInfo).port;
    const sockA = connect(port, '127.0.0.1');
    const sockB = connect(port, '127.0.0.1');
    let dataA = '';
    let hadErrorA = false;
    sockA.on('error', () => { hadErrorA = true; });
    sockB.on('error', () => {});
    try {
      await Promise.all([once(sockA, 'connect'), once(sockB, 'connect')]);
      const waitProgreso = (sock: ReturnType<typeof connect>, onChunk: (chunk: string) => void) =>
        new Promise<void>((resolve) => {
          let buf = '';
          const listener = (chunk: Buffer) => {
            const text = chunk.toString('utf8');
            onChunk(text);
            buf += text;
            if (buf.includes('event: progreso')) { sock.off('data', listener); resolve(); }
          };
          sock.on('data', listener);
        });
      const readyA = waitProgreso(sockA, (chunk) => { dataA += chunk; });
      const readyB = waitProgreso(sockB, () => {});
      const postReq = (pregunta: string) => {
        const body = JSON.stringify({ pregunta });
        return `POST /ai/assistant HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer tok\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
      };
      sockA.write(postReq('AA'));
      sockB.write(postReq('BB'));
      await Promise.all([readyA, readyB]);
      sockA.on('data', (chunk) => { dataA += chunk.toString('utf8'); });
      sockB.resume();
      sockA.pause();
      const closing = shutdown(app.server, app.drain, 5_000);
      resolvers.get('AA')!({ tipo: 'explorar', resumen: 'a'.repeat(10_000_000), posts: [], afirmaciones: [] });
      await new Promise((resolve) => setTimeout(resolve, 20));
      const bEnded = once(sockB, 'end');
      resolvers.get('BB')!({ tipo: 'explorar', resumen: 'ok', posts: [], afirmaciones: [] });
      await bEnded;
      const aEnded = once(sockA, 'end');
      sockA.resume();
      await aEnded;
      await closing;
      expect(hadErrorA).toBe(false);
      expect(dataA).toContain('event: resultado');
      expect(dataA).toContain('event: fin');
      expect(dataA.length).toBeGreaterThan(10_000_000);
    } finally {
      sockA.destroy();
      sockB.destroy();
    }
  });
  it('keeps a socket open until its last pipelined response finishes during drain', async () => {
    const resolvers = new Map<string, (value: ExploreOutput) => void>();
    const app = createApp(
      { port: 3000, version: 'abc123' },
      {
        authenticate: async () => 'trusted-user',
        explore: (question) => new Promise((resolve) => { resolvers.set(question, resolve); }),
      },
    );
    active.push(app);
    app.server.listen(0, '127.0.0.1');
    await once(app.server, 'listening');
    const port = (app.server.address() as AddressInfo).port;
    const sock = connect(port, '127.0.0.1');
    sock.on('error', () => {});
    let data = '';
    sock.on('data', (chunk: Buffer) => { data += chunk.toString('utf8'); });
    try {
      await once(sock, 'connect');
      const postReq = (pregunta: string) => {
        const body = JSON.stringify({ pregunta });
        return `POST /ai/assistant HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer tok\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
      };
      sock.write(postReq('P1') + postReq('P2'));
      for (let i = 0; i < 200 && resolvers.size < 2; i++) await new Promise((resolve) => setTimeout(resolve, 5));
      expect(resolvers.size).toBe(2);
      const closing = shutdown(app.server, app.drain, 5_000);
      const ended = once(sock, 'end');
      resolvers.get('P1')!({ tipo: 'explorar', resumen: 'uno', posts: [], afirmaciones: [] });
      await new Promise((resolve) => setTimeout(resolve, 20));
      resolvers.get('P2')!({ tipo: 'explorar', resumen: 'dos', posts: [], afirmaciones: [] });
      await ended;
      await closing;
      expect(data.match(/event: fin/g)).toHaveLength(2);
      expect(data).toContain('dos');
    } finally {
      sock.destroy();
    }
  });
  it('can shut down again after the same server listens a second time', async () => {
    const app = createApp({ port: 3000, version: 'abc123' });
    active.push(app);
    app.server.listen(0, '127.0.0.1');
    await once(app.server, 'listening');
    await shutdown(app.server, app.drain);
    app.server.listen(0, '127.0.0.1');
    await once(app.server, 'listening');
    await shutdown(app.server, app.drain);
    expect(app.server.listening).toBe(false);
  });
  it('forces connection closure after draining abort when a client stays half-open', async () => {
    let started!: () => void;
    const running = new Promise<void>((resolve) => { started = resolve; });
    const app = createApp(
      { port: 3000, version: 'abc123' },
      {
        authenticate: async () => 'trusted-user',
        explore: (_q, _p, _a, signal) => new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          started();
        }),
      },
    );
    active.push(app);
    app.server.listen(0, '127.0.0.1');
    await once(app.server, 'listening');
    const port = (app.server.address() as AddressInfo).port;
    const sock = connect({ port, host: '127.0.0.1', allowHalfOpen: true });
    sock.on('error', () => {});
    try {
      await once(sock, 'connect');
      const body = JSON.stringify({ pregunta: 'hola' });
      sock.write(`POST /ai/assistant HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer tok\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
      let data = '';
      sock.on('data', (chunk) => { data += chunk.toString('utf8'); });
      await running;
      await shutdown(app.server, app.drain, 20);
      expect(data).toContain('draining');
    } finally {
      sock.destroy();
    }
  });
});
