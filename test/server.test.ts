import { afterEach, describe, expect, it } from 'vitest';
import { once } from 'node:events';
import { connect } from 'node:net';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp, shutdown } from '../src/server.js';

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
});
