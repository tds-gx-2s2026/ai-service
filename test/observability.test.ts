import { once } from 'node:events';
import { IncomingMessage, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { Duplex } from 'node:stream';
import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { InMemorySpanExporter, type ReadableSpan } from '@opentelemetry/sdk-trace-node';
import { InMemoryLogRecordExporter } from '@opentelemetry/sdk-logs';
import { AggregationTemporality, InMemoryMetricExporter } from '@opentelemetry/sdk-metrics';
import { SpanKind, SpanStatusCode } from '@opentelemetry/api';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig, type Config } from '../src/config.js';
import { createApp } from '../src/server.js';
import { createAuthenticator } from '../src/explore/auth.js';
import { createBedrockModel } from '../src/explore/bedrock.js';
import { createExplorer } from '../src/explore/agent.js';
import { createPostTools } from '../src/explore/post-tools.js';
import { type ExploreEndpoint } from '../src/explore/endpoint.js';
import type { NotesEndpoint } from '../src/notes/endpoint.js';
import { createClaimExtractor, createVerifyBedrockModel } from '../src/verify/bedrock.js';
import { createVerifier } from '../src/verify/orchestrator.js';
import { createVerifyWorker, validateVerdict } from '../src/verify/worker.js';
import { createTavilySearch } from '../src/verify/web-search.js';
import { createJudge, createScores } from '../src/observability/scores.js';
import { createLogger } from '../src/observability/logger.js';
import { createTelemetry, type Telemetry } from '../src/observability/telemetry.js';
import { observationText } from '../src/observability/privacy.js';
import { observeAssistant, type Result } from '../src/observability/assistant.js';
import { ServiceError } from '../src/explore/types.js';

const base = { OTEL_ENABLED: 'true', OTEL_EXPORTER_OTLP_ENDPOINT: 'https://traces.invalid/otlp/',
  OTEL_EXPORTER_OTLP_AUTHORIZATION: 'Basic dGVzdA==' };
const keys = { LANGFUSE_BASE_URL: 'https://lf.invalid/', LANGFUSE_PUBLIC_KEY: 'public-test', LANGFUSE_SECRET_KEY: 'secret-test' };
const traceId = 'ab'.repeat(16);
const upstream = 'cd'.repeat(8);
const parent = '00-' + traceId + '-' + upstream + '-01';
const bearer = 'Bearer eyJhbGciOiJIUzI1NiJ9.cHJ1ZWJh.ZmlybWE';
const id = 'a'.repeat(24);
const summary = { resumen: 'Respuesta [post:' + id + ']', citas: [id] };
const result: Result = { tipo: 'explorar', posts: [], afirmaciones: [], resumen: 'Respuesta' };
const signal = new AbortController().signal;
let runtime: Telemetry | undefined;

function start(env: NodeJS.ProcessEnv = { ...base, ...keys }) {
  const config = loadConfig(env);
  const stdout: string[] = [];
  const logger = createLogger({ write(line) { stdout.push(line); } });
  const exporters = { grafana: new InMemorySpanExporter(), langfuse: new InMemorySpanExporter(),
    logs: new InMemoryLogRecordExporter(), metrics: new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE) };
  runtime = createTelemetry(config.telemetry!, config.version, logger, exporters);
  return { config, stdout, logger, exporters, telemetry: runtime };
}
afterEach(async () => { await runtime?.shutdown(); runtime = undefined; vi.restoreAllMocks(); });

function modelClient() {
  return new BedrockRuntimeClient({ region: 'us-east-2', maxAttempts: 1 });
}
const reply = (text: string) => ({ output: { message: { content: [{ text }] } }, usage: { inputTokens: 7, outputTokens: 3 } });
const tool = (name: string, input: object) => ({ output: { message: { content: [{ toolUse: { toolUseId: 'tool-1', name, input } }] } } });
const json = (value: unknown) => Promise.resolve(Response.json(value));
const question = 'Pregunta de @persona para mail+uno@example.org';
const blank = () => ({ authenticate: vi.fn().mockResolvedValue('user'), explore: vi.fn().mockResolvedValue(result) });

// Usa el router y los streams HTTP de Node con un transporte en memoria.
function request(config: Config, telemetry: Telemetry, endpoint: ExploreEndpoint, payload: unknown,
  path = '/ai/assistant/', method = 'POST', headers: Record<string, string> = {}, notes?: NotesEndpoint) {
  let wire = '';
  const socket = new Duplex({ read() {}, write(chunk, _enc, cb) { wire += chunk.toString(); cb(); } }) as Socket;
  const req = new IncomingMessage(socket);
  req.url = path; req.method = method;
  req.headers = { 'content-type': 'application/json', traceparent: parent, authorization: bearer, ...headers };
  req.rawHeaders = Object.entries(req.headers).flat() as string[];
  req.complete = true;
  req.push(Buffer.from(JSON.stringify(payload))); req.push(null);
  const res = new ServerResponse(req);
  res.assignSocket(socket);
  const finished = once(res, 'finish').then(() => wire);
  const { server } = createApp(config, endpoint, telemetry, notes);
  server.emit('request', req, res);
  return { finished, res, req, wire: () => wire };
}

function child(all: ReadableSpan[], name: string, parent: ReadableSpan) {
  const span = all.find(s => s.name === name && s.parentSpanContext?.spanId === parent.spanContext().spanId);
  expect(span, name + ' hijo de ' + parent.name).toBeDefined();
  return span!;
}

describe('contrato de observabilidad', () => {
  it('correlaciona Gateway, stream, herramientas, generaciones y scores sin exportar contenido a Grafana', async () => {
    const { config, telemetry, logger, exporters, stdout } = start();
    const external = vi.fn().mockImplementation(() => json({ sub: '11111111-1111-4111-8111-111111111111', sid: '22222222-2222-4222-8222-222222222222', role: 'USER' }));
    const posts = vi.fn().mockImplementation(() => json({ items: [{ id, createdAt: '2026-11-27', content: 'Evidencia privada @persona' }] }));
    const client = modelClient();
    vi.spyOn(client, 'send').mockRejectedValueOnce(Object.assign(new Error('dato sensible'), { name: 'ThrottlingException' }))
      .mockResolvedValueOnce(reply(JSON.stringify({ resumen: 'Inventado [post:falso]', citas: ['falso'] })))
      .mockResolvedValueOnce(tool('buscar_posts_texto', { q: '@persona' })).mockResolvedValueOnce(reply(JSON.stringify(summary)));
    const judge = modelClient();
    const judgeSend = vi.spyOn(judge, 'send').mockResolvedValue(reply('{"puntaje":4,"motivo":"Cita de @persona"}'));
    const fetchScore = vi.fn().mockImplementation(() => json({}));
    const scores = createScores(config.telemetry!.langfuse!, 1, createJudge('us-east-2', 'profile', judge), telemetry.assistant.metrics, logger, fetchScore);
    const endpoint = { authenticate: createAuthenticator('https://identity.invalid', external),
      explore: createExplorer(createBedrockModel('us-east-2', 'profile', client), createPostTools('https://post.invalid', posts)),
      completed: scores.completed };
    const req = request(config, telemetry, endpoint, { pregunta: question });
    expect(await req.finished).toContain('event: fin');
    await scores.flush(); await telemetry.flush();
    const grafana = exporters.grafana.getFinishedSpans(), lf = exporters.langfuse.getFinishedSpans();
    expect(grafana.every(s => s.spanContext().traceId === traceId)).toBe(true);
    const server = grafana.find(s => s.kind === SpanKind.SERVER)!;
    expect(server).toMatchObject({ name: 'POST /ai/assistant', parentSpanContext: { spanId: upstream } });
    expect(external).toHaveBeenCalledTimes(2);
    for (const [peer, fetcher] of [['Identity POST', external], ['Post GET', posts]] as const) {
      for (const [, opts] of fetcher.mock.calls) {
        const sc = opts.headers.traceparent.split('-');
        expect(sc[1]).toBe(traceId);
        expect(grafana.some(s => s.name === peer && s.kind === SpanKind.CLIENT && s.spanContext().spanId === sc[2])).toBe(true);
        expect(opts.headers.authorization).toBe(bearer);
      }
    }
    const root = child(lf, 'invoke_agent asistente', server);
    expect(root.attributes['langfuse.observation.input']).toBe('Pregunta de @usuario para [email]');
    expect(root.attributes['langfuse.observation.output']).toContain('Respuesta');
    const chats = lf.filter(s => s.name.startsWith('chat ') && s.parentSpanContext?.spanId === root.spanContext().spanId);
    expect(chats).toHaveLength(4);
    expect(chats[0].status.code).toBe(SpanStatusCode.ERROR);
    expect(chats[3].attributes).toMatchObject({ 'langfuse.observation.metadata.prompt_version': 'explorar-v1',
      'langfuse.observation.model.name': 'anthropic.claude-haiku-5-5', 'langfuse.observation.usage_details': '{"input":7,"output":3}' });
    expect(child(lf, 'execute_tool buscar_posts_texto', chats[2]).attributes['langfuse.observation.input']).toContain('@usuario');
    child(lf, 'execute_tool buscar_posts_semanticos', root);
    const evaluation = child(lf, 'evaluar fidelidad', root);
    expect(child(lf, chats[0].name, evaluation).attributes['langfuse.observation.metadata.prompt_version']).toBe('juez-fidelidad-v1');
    expect(grafana.filter(s => s.name === 'Bedrock Converse')).toHaveLength(5);
    for (const s of lf) {
      const copy = grafana.find(g => g.spanContext().spanId === s.spanContext().spanId)!;
      expect(Object.keys(copy.attributes).every(key => ['gen_ai.operation.name', 'gen_ai.request.model'].includes(key))).toBe(true);
      expect(copy.events).toEqual([]);
    }
    const logs = exporters.logs.getFinishedLogRecords();
    expect(JSON.parse(logs[0].body as string)).toEqual(JSON.parse(stdout[0]));
    expect(JSON.parse(stdout[0])).toMatchObject({ trace_id: traceId, span_id: server.spanContext().spanId, status: 200 });
    const allMetrics = exporters.metrics.getMetrics().flatMap(r => r.scopeMetrics.flatMap(s => s.metrics));
    const points = (name: string) => allMetrics.find(m => m.descriptor.name === name)?.dataPoints;
    expect(points('ai.model.calls')).toEqual(expect.arrayContaining([expect.objectContaining({ value: 1, attributes: { mode: 'explorar', model: config.telemetry!.model, outcome: 'throttled' } })]));
    expect(points('ai.citations.invalid')?.[0].value).toBe(1);
    expect(points('ai.assistant.tool_calls')?.[0].value).toMatchObject({ count: 1, sum: 2 });
    expect(points('http.server.request.duration')?.[0].value).toMatchObject({ count: 1, sum: expect.any(Number) });
    expect(judgeSend).toHaveBeenCalledOnce();
    expect(fetchScore.mock.calls.map(([url, opts]) => {
      expect(url).toBe('https://lf.invalid/api/public/scores');
      expect(opts.headers.Authorization).toBe(config.telemetry!.langfuse!.authorization);
      return JSON.parse(opts.body);
    })).toEqual([{ traceId, name: 'citas_validas', dataType: 'BOOLEAN', value: 0 },
      { traceId, name: 'fidelidad', dataType: 'NUMERIC', value: 4, comment: 'Cita de @usuario' }]);
    const onlySafe = JSON.stringify([...grafana.map(s => s.attributes), ...allMetrics, ...stdout]);
    for (const value of ['Pregunta de', 'Evidencia privada', 'Respuesta', 'dato sensible', bearer, '@persona', 'example.org']) expect(onlySafe).not.toContain(value);
    expect(JSON.stringify(lf.map(s => s.attributes))).not.toMatch(/@persona|example\.org|eyJhb|dato sensible/);
  });

  it('mantiene workers paralelos en ramas propias y Tavily sin contexto ni credenciales del usuario', async () => {
    const { config, telemetry, exporters } = start();
    const client = modelClient();
    const url = 'https://chequeado.com/nota';
    const cita = 'La universidad publicó la fecha de inicio de clases.';
    const ext = modelClient();
    vi.spyOn(ext, 'send').mockResolvedValue(reply('{"afirmaciones":["Primera afirmación","Segunda afirmación"]}'));
    vi.spyOn(client, 'send').mockImplementation(async command => {
      const n = command.input.messages.length;
      if (n === 1) return tool('web_search', { consulta: 'calendario' });
      if (n === 3) return tool('web_fetch', { url });
      return reply(JSON.stringify({ veredicto: 'verdadero', explicacion: 'Hay evidencia.', fuentes: [{ url, cita }] }));
    });
    const tavily = vi.fn().mockImplementation((path: string) => json({ results: [{ url, title: 'Calendario',
      ...(path.endsWith('/search') ? { content: cita } : { raw_content: cita }) }] }));
    const verify = createVerifier({ extract: createClaimExtractor('us-east-2', 'profile', ext),
      worker: createVerifyWorker(createVerifyBedrockModel('us-east-2', 'profile', client), createTavilySearch('tvly-test-ficticio', tavily)),
      posts: { read: vi.fn() } });
    const completed = vi.fn();
    const req = request(config, telemetry, { ...blank(), verify, completed }, { modo: 'verificar', pregunta: '¿Hay clases?' });
    expect(await req.finished).toContain('verdadero');
    expect(completed).toHaveBeenCalledWith('¿Hay clases?', expect.any(Object), true);
    await telemetry.flush();
    for (const [, opts] of tavily.mock.calls) {
      expect(Object.keys(opts.headers).sort()).toEqual(['accept', 'authorization', 'content-type']);
      expect(JSON.stringify(opts)).not.toContain(bearer);
    }
    const lf = exporters.langfuse.getFinishedSpans();
    const dispatch = lf.filter(s => s.name === 'execute_tool verificar');
    expect(dispatch).toHaveLength(2);
    for (const d of dispatch) {
      const worker = child(lf, 'invoke_agent verificador', d);
      const chats = lf.filter(s => s.parentSpanContext?.spanId === worker.spanContext().spanId);
      expect(chats).toHaveLength(3);
      child(lf, 'web_search', chats[0]); child(lf, 'web_fetch', chats[1]);
    }
    expect(exporters.grafana.getFinishedSpans().filter(s => s.name === 'Tavily POST')).toHaveLength(4);
  });

  it('inyecta el span CLIENT en el request real del SDK de Bedrock antes de firmar', async () => {
    const { telemetry, exporters } = start();
    let headers: Record<string, string> = {};
    const client = new BedrockRuntimeClient({ region: 'us-east-2', maxAttempts: 1,
      credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
      requestHandler: { async handle(req) {
        headers = req.headers;
        return { response: { statusCode: 200, headers: {}, body: Buffer.from(JSON.stringify(reply('ok'))) } };
      } } });
    await observeAssistant(telemetry.assistant, 'explorar', question, signal, async () => {
      await createBedrockModel('us-east-2', 'profile', client).converse([], signal);
      return result;
    });
    await telemetry.flush();
    const span = exporters.grafana.getFinishedSpans().find(s => s.name === 'Bedrock Converse')!;
    expect(headers.traceparent).toBe('00-' + span.spanContext().traceId + '-' + span.spanContext().spanId + '-01');
    expect(headers.authorization).toMatch(/SignedHeaders=[^,]*traceparent/);
    client.destroy();
  });

  it('exporta una sola finalización al cerrar el stream, agrega rutas desconocidas y excluye probes', async () => {
    const { telemetry, exporters, config } = start();
    const api = blank();
    let finish!: (r: Result) => void;
    api.explore.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const req = request(config, telemetry, api, { pregunta: 'consulta' });
    await vi.waitFor(() => expect(req.wire()).toContain('event: progreso'));
    await telemetry.flush();
    expect(exporters.grafana.getFinishedSpans()).toHaveLength(0);
    finish(result); await req.finished;
    await request(config, telemetry, api, {}, '/secreto?jwt=privado', 'TRACE').finished;
    await request(config, telemetry, api, {}, '/health', 'GET').finished;
    await request(config, telemetry, api, {}, '/ready?probe=1', 'GET').finished;
    await telemetry.flush();
    const http = exporters.grafana.getFinishedSpans().filter(s => s.kind === SpanKind.SERVER);
    expect(http).toHaveLength(2);
    expect(http[0].duration[1]).toBeGreaterThan(1_000_000);
    expect(http[1].attributes).toMatchObject({ 'http.route': 'unmatched', 'http.request.method': '_OTHER', 'http.response.status_code': 405 });
  });

  it('etiqueta POST /ai/notes/draft con su propia ruta', async () => {
    const { config, telemetry, exporters } = start();
    const notes = { authenticate: vi.fn().mockResolvedValue('user'), draft: vi.fn().mockResolvedValue({
      draft_id: 'b'.repeat(24), post_id: id, texto: 'Texto de la nota de contexto.', fuentes: [], expira_en: '2026-11-28T00:00:00.000Z' }) };
    await request(config, telemetry, blank(), { verificacion_id: '0f8fad5b-d9cb-469f-a165-70867728950e' }, '/ai/notes/draft', 'POST', {}, notes).finished;
    await telemetry.flush();
    const server = exporters.grafana.getFinishedSpans().find(s => s.kind === SpanKind.SERVER)!;
    expect(server.attributes).toMatchObject({ 'http.route': '/ai/notes/draft', 'http.response.status_code': 201 });
  });
  it('hereda la decisión remota y aplica el sampler de raíz con Langfuse apagado', async () => {
    const { config, telemetry, exporters, stdout } = start({ ...base, OTEL_TRACES_SAMPLER_ARG: '0' });
    for (const traceparent of [parent.slice(0, -2) + '00', 'inválido', parent]) {
      await request(config, telemetry, blank(), { pregunta: question }, '/ai/assistant', 'POST', { traceparent }).finished;
    }
    await telemetry.flush();
    expect(exporters.grafana.getFinishedSpans().filter(s => s.kind === SpanKind.SERVER)).toHaveLength(1);
    expect(exporters.langfuse.getFinishedSpans()).toHaveLength(0);
    expect(stdout.map(line => JSON.parse(line).trace_sampled)).toEqual([false, false, true]);
  });

  it('omite el juez sin contenido o fuera de la muestra y contabiliza fallas sin contenido', async () => {
    const { config, telemetry, exporters, stdout, logger } = start();
    const client = modelClient();
    const send = vi.spyOn(client, 'send').mockResolvedValue(reply('{"puntaje":6,"motivo":"privado"}'));
    const fetchScore = vi.fn().mockResolvedValue(new Response('secreto', { status: 503 }));
    const scores = createScores(config.telemetry!.langfuse!, 0.5, createJudge('us-east-2', 'profile', client), telemetry.assistant.metrics, logger, fetchScore);
    vi.spyOn(Math, 'random').mockReturnValue(0.1);
    const run = async (output: Result) => {
      await observeAssistant(telemetry.assistant, 'explorar', question, signal, async () => output, scores.completed);
      await scores.flush();
    };
    await run(result);
    send.mockResolvedValue(reply('json invalido privado')); await run(result);
    vi.spyOn(Math, 'random').mockReturnValue(0.9); await run(result);
    await run({ tipo: 'explorar', resumen: null, posts: [], afirmaciones: [] });
    await telemetry.flush();
    expect(fetchScore).toHaveBeenCalledTimes(4); expect(send).toHaveBeenCalledTimes(2);
    expect(stdout).toHaveLength(6);
    expect(stdout.join('')).not.toMatch(/privado|secreto|puntaje/);
    const points = exporters.metrics.getMetrics()[0].scopeMetrics.flatMap(s => s.metrics).find(m => m.descriptor.name === 'ai.langfuse.scores')!.dataPoints;
    expect(points).toEqual(expect.arrayContaining([expect.objectContaining({ attributes: { name: 'fidelidad', outcome: 'error' }, value: 2 })]));
  });

  it('acepta un motivo más largo que lo pedido, con razonamiento previo, y manda los primeros 200 caracteres', async () => {
    const { config, telemetry, logger } = start();
    const client = modelClient();
    const motivo = 'El post respalda la primera afirmación. '.repeat(6).trim();
    expect(motivo.length).toBeGreaterThan(200);
    vi.spyOn(client, 'send').mockResolvedValue({ output: { message: { content: [{ reasoningContent: { reasoningText: { text: 'pienso' } } }, { text: JSON.stringify({ puntaje: 4, motivo }) }] } }, usage: { inputTokens: 7, outputTokens: 3 } } as never);
    const fetchScore = vi.fn().mockImplementation(() => json({}));
    const scores = createScores(config.telemetry!.langfuse!, 1, createJudge('us-east-2', 'profile', client), telemetry.assistant.metrics, logger, fetchScore);
    await observeAssistant(telemetry.assistant, 'explorar', question, signal, async () => result, scores.completed);
    await scores.flush();
    const sent = fetchScore.mock.calls.map(([, init]) => JSON.parse((init as RequestInit).body as string));
    expect(sent.find(s => s.name === 'fidelidad')).toMatchObject({ value: 4, comment: motivo.slice(0, 200) });
  });

  it('entrega fin antes de esperar al juez y el drain aborta su señal', async () => {
    const { config, telemetry, logger } = start();
    const fetchScore = vi.fn().mockImplementation(() => json({}));
    let judgeSignal: AbortSignal | undefined;
    const judge = vi.fn(async (_q, _r, s) => {
      judgeSignal = s;
      return new Promise<never>(() => {});
    });
    const scores = createScores(config.telemetry!.langfuse!, 1, judge, telemetry.assistant.metrics, logger, fetchScore);
    const req = request(config, telemetry, { ...blank(), completed: scores.completed }, { pregunta: question });
    expect(await req.finished).toContain('event: fin');
    await vi.waitFor(() => expect(judge).toHaveBeenCalledOnce());
    scores.drain(); await scores.flush();
    expect(judgeSignal?.aborted).toBe(true);
    expect(fetchScore).toHaveBeenCalledOnce();
  });

  it('anota fallas de modelo y resultados sin mezclar rechazo, desconexión ni error', async () => {
    const { telemetry, exporters } = start();
    const client = modelClient();
    const send = vi.spyOn(client, 'send');
    const model = createBedrockModel('us-east-2', 'profile', client);
    for (const error of [{ $metadata: { httpStatusCode: 429 } }, { name: 'ModelTimeoutException' }, new Error('privado')]) {
      send.mockRejectedValueOnce(error);
      await expect(observeAssistant(telemetry.assistant, 'explorar', question, signal, async () => { await model.converse([], signal); return result; })).rejects.toBe(error);
    }
    for (const [s, e] of [[signal, new ServiceError(401, 'invalid_token')], [AbortSignal.abort(), new Error()]] as const) {
      await expect(observeAssistant(telemetry.assistant, 'verificar', question, s, async () => { throw e; })).rejects.toBe(e);
    }
    await telemetry.flush();
    const all = exporters.metrics.getMetrics()[0].scopeMetrics.flatMap(s => s.metrics);
    const outcomes = (name: string) => all.find(m => m.descriptor.name === name)!.dataPoints.map(p => p.attributes.outcome);
    expect(outcomes('ai.model.calls').sort()).toEqual(['error', 'throttled', 'timeout']);
    expect(outcomes('ai.assistant.requests').sort()).toEqual(['cancelled', 'error', 'rejected']);
  });
});

describe('privacidad y configuración', () => {
  it('enmascara claves y valores, omite headers y limita textos y bytes UTF-8', () => {
    const value = observationText({ '@persona': { content: question, headers: { Authorization: bearer } },
      token: 'oculto', text: bearer, largo: 'á'.repeat(800) });
    expect(value).not.toMatch(/persona|oculto|ejemplo\.org|eyJhb|Authorization/);
    expect(JSON.parse(value).largo).toHaveLength(500);
    expect(Buffer.byteLength(observationText(Array(100).fill('🦊'.repeat(300))))).toBeLessThanOrEqual(7168);
  });
  it.each([
    { OTEL_EXPORTER_OTLP_ENDPOINT: 'no-es-url' }, { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://otlp.test' },
    { OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otlp.test?a=1' }, { OTEL_EXPORTER_OTLP_AUTHORIZATION: 'incorrecto-privado' },
    { OTEL_TRACES_SAMPLER_ARG: '' }, { OTEL_TRACES_SAMPLER_ARG: 'NaN' }, { OTEL_TRACES_SAMPLER_ARG: '1.1' },
    { AI_JUDGE_SAMPLE_RATE: '-1' }, { BEDROCK_CHAT_MODEL_NAME: 'arn:aws:bedrock:privado' },
    { LANGFUSE_PUBLIC_KEY: 'privado' }, { ...keys, LANGFUSE_BASE_URL: 'http://lf.test' },
    { ...keys, OTEL_ENABLED: 'false' }, { ...keys, LANGFUSE_BASE_URL: 'https://privado@lf.test' },
  ])('rechaza configuración inválida sin incluir valores sensibles', override => {
    expect(() => loadConfig({ ...base, ...override })).toThrow();
    try { loadConfig({ ...base, ...override }); } catch (e) { expect(String(e)).not.toContain('privado'); }
  });
  it('usa los defaults acordados y sólo el literal true habilita OTEL', () => {
    expect(loadConfig({ ...base, OTEL_ENABLED: '1' }).telemetry).toBeUndefined();
    expect(loadConfig({ ...base, LANGFUSE_PUBLIC_KEY: '', LANGFUSE_SECRET_KEY: '', LANGFUSE_BASE_URL: '' }).telemetry).toMatchObject({
      ratio: 1, environment: 'production', judgeRate: 0, model: 'anthropic.claude-haiku-5-5', langfuse: undefined,
    });
  });
});

describe('scores sobre resultados entregados', () => {
  it.each(['fuente_externa', 'sin_busqueda', 'cita_inventada', 'fetch_rechazado', 'formato_invalido'])(
    'conserva la evidencia descartada al reintentar en Verificar (%s)', async escenario => {
      const { telemetry, config, exporters } = start();
      const url = 'https://chequeado.com/nota', cita = 'La fecha fue publicada por la universidad.';
      const final = { veredicto: 'verdadero', explicacion: 'Fecha publicada.', fuentes: [{ url, cita }] };
      const wrong = { ...final, fuentes: [{ url: escenario === 'fuente_externa' ? 'https://otro.test' :
        escenario === 'sin_busqueda' ? url + '-otra' : url, cita: escenario === 'cita_inventada' ? 'Otro texto ausente en la página.' : cita }] };
      const converse = vi.fn().mockResolvedValueOnce({ content: [{ call: { id: '1', name: 'web_search', input: { consulta: 'fecha' } } }] })
        .mockResolvedValueOnce(escenario === 'fetch_rechazado' ? { content: [{ call: { id: '2', name: 'web_fetch', input: { url: url + '-otra' } } }] }
          : { content: [{ text: escenario === 'formato_invalido' ? 'mal JSON' : JSON.stringify(wrong) }] })
        .mockResolvedValueOnce({ content: [{ text: JSON.stringify(final) }] });
      const completed = vi.fn();
      const worker = createVerifyWorker({ converse }, { search: vi.fn().mockResolvedValue([{ url, title: 'Calendario', content: cita, complete: true }]), extract: vi.fn() });
      const verify = createVerifier({ extract: vi.fn().mockResolvedValue('{"afirmaciones":["Fecha del calendario"]}'), worker, posts: { read: vi.fn() } });
      const req = request(config, telemetry, { ...blank(), completed, verify }, { pregunta: question, modo: 'verificar' });
      expect(await req.finished).toContain('verdadero');
      const valid = escenario === 'formato_invalido';
      expect(completed).toHaveBeenCalledWith(question, expect.any(Object), valid);
      await telemetry.flush();
      const all = exporters.metrics.getMetrics()[0].scopeMetrics.flatMap(s => s.metrics);
      expect(all.find(m => m.descriptor.name === 'ai.citations.invalid')?.dataPoints[0].value ?? 0).toBe(valid ? 0 : 1);
    });

  it('no puntúa una sesión revocada durante la consulta', async () => {
    const { config, telemetry, exporters } = start();
    const api = blank(), completed = vi.fn();
    api.authenticate.mockResolvedValueOnce('user').mockRejectedValueOnce(new ServiceError(401, 'invalid_token'));
    const req = request(config, telemetry, { ...api, completed }, { pregunta: question });
    const text = await req.finished;
    expect(text).toContain('event: error'); expect(text).not.toContain('event: fin');
    expect(completed).not.toHaveBeenCalled();
    await telemetry.flush();
    expect(exporters.langfuse.getFinishedSpans().find(s => s.name === 'invoke_agent asistente')?.attributes['langfuse.observation.output']).toBeUndefined();
  });

  it('un POST de score colgado vence a los 3 s sin retener el stream', async () => {
    const { config, telemetry, logger, stdout } = start();
    const cutoff = new AbortController(), timeout = AbortSignal.timeout.bind(AbortSignal);
    const spy = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => ms === 3000 ? cutoff.signal : timeout(ms));
    const fetchScore = vi.fn().mockReturnValue(new Promise(() => {}));
    const scores = createScores(config.telemetry!.langfuse!, 0, vi.fn(), telemetry.assistant.metrics, logger, fetchScore);
    const req = request(config, telemetry, { ...blank(), completed: scores.completed }, { pregunta: question });
    expect(await req.finished).toContain('event: fin');
    expect(spy).toHaveBeenCalledWith(3000);
    cutoff.abort();
    await scores.flush();
    expect(fetchScore).toHaveBeenCalledOnce();
    expect(stdout.map(s => JSON.parse(s).msg)).toContain('Falló el score de Langfuse');
  });

  it('el flush del cierre espera como máximo 1 s a un score colgado', async () => {
    const { config, telemetry, logger } = start();
    const cutoff = new AbortController(), timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => ms === 3000 ? cutoff.signal : timeout(ms));
    const fetchScore = vi.fn().mockReturnValue(new Promise(() => {}));
    const scores = createScores(config.telemetry!.langfuse!, 0, vi.fn(), telemetry.assistant.metrics, logger, fetchScore);
    const req = request(config, telemetry, { ...blank(), completed: scores.completed }, { pregunta: question });
    expect(await req.finished).toContain('event: fin');
    scores.drain();
    const started = performance.now();
    await scores.flush();
    expect(performance.now() - started).toBeLessThan(2000);
    expect(fetchScore).toHaveBeenCalledOnce();
    cutoff.abort();
  });

  it.each(['Mirá www.ejemplo.test', 'Ver [la nota](ftp://ejemplo.test)', 'Escribí a mailto:alguien'])(
    'Verificar marca como cita inválida un link en la explicación: %s', async explicacion => {
      const { telemetry } = start();
      const completed = vi.fn();
      const verdict = JSON.stringify({ veredicto: 'sin_evidencia', explicacion, fuentes: [] });
      await observeAssistant(telemetry.assistant, 'verificar', question, signal, async () => {
        expect(validateVerdict(verdict, 'afirmación', new Map())).toBeNull();
        return { tipo: 'verificar', resumen: null, posts: [], afirmaciones: [] };
      }, completed);
      expect(completed).toHaveBeenCalledWith(question, expect.anything(), false);
    });
});

describe('feedback 👍/👎 (udesa-x#323)', () => {
  it('fin lleva un consulta_id firmado para el usuario cuando hay trace y Langfuse', async () => {
    const { telemetry, config } = start();
    const { createFeedbackSigner } = await import('../src/explore/feedback.js');
    const signer = createFeedbackSigner();
    const req = request(config, telemetry, { ...blank(), feedback: { signer, submit: vi.fn() } }, { pregunta: question });
    const wire = await req.finished;
    const consultaId = /event: fin\ndata: \{"consulta_id":"([^"]+)"\}/.exec(wire)?.[1];
    expect(consultaId).toMatch(/^[a-f0-9]{32}\.explorar\.[A-Za-z0-9_-]{32}$/);
    expect(signer.verify(consultaId!, 'user')).toEqual({ traceId, mode: 'explorar' });
    expect(signer.verify(consultaId!, 'otro')).toBeUndefined();
  });
  it('sin Langfuse fin queda vacío', async () => {
    const { telemetry, config } = start();
    const { createFeedbackSigner } = await import('../src/explore/feedback.js');
    const req = request(config, telemetry, { ...blank(), feedback: { signer: createFeedbackSigner() } }, { pregunta: question });
    expect(await req.finished).toContain('event: fin\ndata: {}');
  });
  it('manda el voto como score BOOLEAN con id fijo, así un segundo voto reemplaza al primero', async () => {
    const { telemetry, config, logger, exporters } = start();
    const fetchScore = vi.fn().mockImplementation(() => json({}));
    const scores = createScores(config.telemetry!.langfuse!, 0, vi.fn(), telemetry.assistant.metrics, logger, fetchScore);
    scores.feedback(traceId, 'positivo');
    scores.feedback(traceId, 'negativo');
    await scores.flush();
    const sent = fetchScore.mock.calls.map(([, init]) => JSON.parse((init as RequestInit).body as string));
    expect(sent).toEqual([
      { traceId, id: `feedback-${traceId}`, name: 'feedback', dataType: 'BOOLEAN', value: 1 },
      { traceId, id: `feedback-${traceId}`, name: 'feedback', dataType: 'BOOLEAN', value: 0 },
    ]);
    await telemetry.flush();
    const all = exporters.metrics.getMetrics()[0].scopeMetrics.flatMap(s => s.metrics);
    expect(all.find(m => m.descriptor.name === 'ai.langfuse.scores')?.dataPoints.some(p => p.attributes.name === 'feedback')).toBe(true);
  });
});
