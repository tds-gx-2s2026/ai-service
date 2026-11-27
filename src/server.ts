import { createServer, type Server } from 'node:http';
import type { Config } from './config.js';
import { ServiceError } from './explore/types.js';
import { handleExplore, type ExploreEndpoint } from './explore/endpoint.js';

// The assistant remains private/disabled until its dependencies are configured.
export function createApp(config: Config, endpoint?: ExploreEndpoint): { server: Server; drain: () => void } {
  let ready = true;
  const draining = new AbortController();
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const path = (req.url ?? '/').split('?')[0]!;
    // Only the assistant route tolerates a trailing slash; /health/ and /ready/ stay 404.
    if (path === '/ai/assistant' || path === '/ai/assistant/') {
      if (!endpoint) { res.writeHead(404); res.end(JSON.stringify({ error: 'not_found' })); return; }
      if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }); res.end(JSON.stringify({ error: 'method_not_allowed' })); return; }
      if (!ready) { res.writeHead(503); res.end(JSON.stringify({ error: 'draining' })); return; }
      void handleExplore(req, res, endpoint, draining.signal);
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD' });
      res.end(JSON.stringify({ error: 'method_not_allowed' }));
      return;
    }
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
  return { server, drain: () => { ready = false; draining.abort(new ServiceError(503, 'draining')); } };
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
