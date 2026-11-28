import type { Telemetry } from './observability/telemetry.js';
import { observeHttp } from './observability/http.js';
import { createServer, type RequestListener, type Server } from 'node:http';
import type { Socket } from 'node:net';
import type { Config } from './config.js';
import { ServiceError } from './explore/types.js';
import { handleExplore, type ExploreEndpoint } from './explore/endpoint.js';
import { handleNoteDraft, type NotesEndpoint } from './notes/endpoint.js';
import { handleFeedback } from './explore/feedback.js';

const abortByServer = new WeakMap<Server, () => void>();
const shutdownByServer = new WeakMap<Server, Promise<void>>();
// Respuestas pendientes por socket: con HTTP/1.1 pipelining puede haber varias en el mismo socket.
const pendingBySocket = new WeakMap<Socket, number>();

// The assistant remains private/disabled until its dependencies are configured.
export function createApp(config: Config, endpoint?: ExploreEndpoint, telemetry?: Telemetry, notes?: NotesEndpoint): { server: Server; drain: () => void } {
  let ready = true;
  const draining = new AbortController();
  const handle: RequestListener = (req, res) => {
    const { socket } = req;
    if (!ready) res.setHeader('Connection', 'close');
    pendingBySocket.set(socket, (pendingBySocket.get(socket) ?? 0) + 1);
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      const left = (pendingBySocket.get(socket) ?? 1) - 1;
      pendingBySocket.set(socket, left);
      // Durante el apagado, el socket se cierra recién cuando termina su última respuesta.
      if (left === 0 && !server.listening) socket.end();
    };
    res.once('finish', settle);
    res.once('close', settle);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const path = (req.url ?? '/').split('?')[0]!;
    // Feedback 👍/👎 (udesa-x#323): no consume la cuota del asistente (la maneja el Gateway).
    if (path === '/ai/assistant/feedback' || path === '/ai/assistant/feedback/') {
      if (!endpoint?.feedback) { res.writeHead(404); res.end(JSON.stringify({ error: 'not_found' })); return; }
      if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }); res.end(JSON.stringify({ error: 'method_not_allowed' })); return; }
      if (!ready) { res.writeHead(503); res.end(JSON.stringify({ error: 'draining' })); return; }
      void handleFeedback(req, res, endpoint.authenticate, endpoint.feedback);
      return;
    }
    // Only the assistant route tolerates a trailing slash; /health/ and /ready/ stay 404.
    if (path === '/ai/assistant' || path === '/ai/assistant/') {
      if (!endpoint) { res.writeHead(404); res.end(JSON.stringify({ error: 'not_found' })); return; }
      if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }); res.end(JSON.stringify({ error: 'method_not_allowed' })); return; }
      if (!ready) { res.writeHead(503); res.end(JSON.stringify({ error: 'draining' })); return; }
      void handleExplore(req, res, endpoint, draining.signal, telemetry?.assistant);
      return;
    }
    // Notas de contexto (#285): sólo la ruta exacta; apagada responde notes_disabled sin llamar a Identity.
    if (path === '/ai/notes/draft') {
      if (!notes) { res.writeHead(404); res.end(JSON.stringify({ error: 'notes_disabled' })); return; }
      if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }); res.end(JSON.stringify({ error: 'method_not_allowed' })); return; }
      if (!ready) { res.writeHead(503); res.end(JSON.stringify({ error: 'post_unavailable' })); return; }
      void handleNoteDraft(req, res, notes, draining.signal);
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
      capabilities: [...(endpoint ? (endpoint.verify ? ['explorar', 'verificar'] : ['explorar']) : []), ...(notes ? ['notas'] : [])],
    }));
  };
  const server = createServer((req, res) => {
    if (telemetry) observeHttp(req, res, telemetry.assistant.metrics, telemetry.logger, () => handle(req, res));
    else handle(req, res);
  });
  server.requestTimeout = 10_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;
  abortByServer.set(server, () => draining.abort(new ServiceError(503, 'draining')));
  return { server, drain: () => { ready = false; } };
}

// Apagado idempotente: deja de aceptar tráfico y acota las consultas en curso con una ventana de gracia.
export function shutdown(server: Server, drain: () => void, graceMs = 10_000): Promise<void> {
  const existing = shutdownByServer.get(server);
  // Se reutiliza mientras el servidor siga cerrado; si volvió a escuchar, es un apagado nuevo.
  if (existing && !server.listening) return existing;
  drain();
  const closing = new Promise<void>((resolve, reject) => {
    let forceTimer: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => {
      const abort = abortByServer.get(server);
      if (!abort) { server.closeAllConnections(); return; }
      // Recién al vencer la gracia se abortan las consultas activas para que reciban `event: error` (`draining`).
      abort();
      forceTimer = setTimeout(() => server.closeAllConnections(), 50);
      forceTimer.unref();
    }, graceMs);
    timer.unref();
    server.close((error) => {
      clearTimeout(timer);
      clearTimeout(forceTimer);
      if (error) reject(error);
      else resolve();
    });
    server.closeIdleConnections();
  });
  shutdownByServer.set(server, closing);
  return closing;
}
