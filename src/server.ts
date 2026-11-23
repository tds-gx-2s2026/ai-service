import { createServer, type Server } from 'node:http';
import type { Config } from './config.js';
import { handleExplore, type ExploreEndpoint } from './explore/endpoint.js';

// The assistant remains private/disabled until its dependencies are configured.
export function createApp(config: Config, endpoint?: ExploreEndpoint): { server: Server; drain: () => void } {
  let ready = true;
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (req.url === '/ai/assistant' && req.method === 'POST' && endpoint) {
      if (!ready) { res.writeHead(503); res.end(JSON.stringify({ error: 'draining' })); return; }
      void handleExplore(req, res, endpoint);
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD' });
      res.end(JSON.stringify({ error: 'method_not_allowed' }));
      return;
    }
    const path = (req.url ?? '/').split('?')[0];
    if (path !== '/health' && path !== '/ready') {
      res.writeHead(404);
      res.end(JSON.stringify({ error: 'not_found' }));
      return;
    }
    const healthy = path === '/health' || ready;
    res.writeHead(healthy ? 200 : 503);
    res.end(JSON.stringify({
      status: healthy ? 'ok' : 'draining',
      service: 'ai-service',
      version: config.version,
      capabilities: endpoint ? ['explorar'] : [],
    }));
  });
  server.requestTimeout = 10_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;
  return { server, drain: () => { ready = false; } };
}

// Idempotent shutdown: stop accepting traffic and bound in-flight requests.
export function shutdown(server: Server, drain: () => void, graceMs = 10_000): Promise<void> {
  drain();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => server.closeAllConnections(), graceMs);
    timer.unref();
    server.close((error) => {
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    });
    server.closeIdleConnections();
  });
}
