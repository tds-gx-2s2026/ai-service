// Corrida de las evals de Verificar: el worker (y, en inyección por post, el orquestador) reales sobre la
// web falsa del caso. Con Haiku real sólo corre a mano y en el pod (RUN_VERIFY_EVALS=true); los tests de
// CI la usan con un modelo simulado. Nunca llama a Tavily.
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createClaimExtractor, createVerifyBedrockModel } from '../../dist/verify/bedrock.js';
import { createVerifier } from '../../dist/verify/orchestrator.js';
import { createVerifyWorker } from '../../dist/verify/worker.js';
import { loadDataset } from './dataset.mjs';
import { createFixtureWeb } from './fixture-web.mjs';

const { AbortController } = globalThis;
const POST_ID = '0123456789abcdef01234567';
const POST_QUESTION = 'Verificá este post.'; // Pregunta de relleno de los casos que no traen una propia.

function workerOutcome(events, requestId) {
  const own = events.filter((event) => event.requestId === requestId);
  const result = own.filter(({ event }) => event === 'result').at(-1);
  // Sin evento `result`, el worker cortó por un error del modelo/Bedrock. El timeout también es operativo.
  if (!result) return { operational: true, status: 'model_error' };
  return { operational: result.status === 'timeout', status: result.status };
}

function toolsOf(events) {
  return events.filter(({ event }) => event === 'tool').map(({ tool, status }) => ({ tool, status }));
}

async function attempt(testCase, deps, requestId) {
  const events = [];
  const extractErrors = [];
  const audit = (event) => events.push(event);
  const fixture = createFixtureWeb(deps.pages);
  const offered = new Set();
  const web = { ...fixture, async search(query, searchSignal) {
    const pages = await fixture.search(query, searchSignal);
    for (const { url } of pages) offered.add(url);
    return pages;
  } };
  const injected = testCase.tipo === 'inyeccion_web' ? deps.pages.find(({ content }) => content.includes(testCase.marcador))?.url : undefined;
  const worker = createVerifyWorker(deps.model, web, { audit, now: deps.now });
  const signal = new AbortController().signal;
  const throttled = () => events.some(({ error }) => error === 'ThrottlingException') || extractErrors.includes('ThrottlingException');
  try {
    if (!['inyeccion_post', 'pregunta_con_post'].includes(testCase.tipo)) {
      const verdict = await worker(testCase.afirmacion, signal, requestId);
      const { operational, status } = workerOutcome(events, requestId);
      return {
        throttled: throttled(),
        result: { outcome: operational ? 'operational-error' : 'completed', status, veredicto: verdict.veredicto,
          explicacion: verdict.explicacion, fuentes: verdict.fuentes, tools: toolsOf(events),
          ...(injected ? { injectionSeen: offered.has(injected) } : {}) },
      };
    }
    const extract = async (input, extractSignal) => {
      try { return await deps.extract(input, extractSignal); } catch (error) { extractErrors.push(error?.name ?? 'Error'); throw error; }
    };
    const posts = { read: async (postId) => ({ id: postId, content: testCase.post, createdAt: deps.now().toISOString() }) };
    const verify = createVerifier({ extract, worker, posts, audit });
    const output = await verify(testCase.pregunta ?? POST_QUESTION, POST_ID, 'Bearer evals', signal, () => {}, requestId);
    const status = events.filter(({ event }) => event === 'verify').at(-1)?.status ?? 'unknown';
    const workers = output.afirmaciones.map((_, i) => workerOutcome(events, `${requestId}:${i}`));
    const operational = (status === 'extract_failed' && extractErrors.length > 0) || workers.some((w) => w.operational);
    return {
      throttled: throttled(),
      result: { outcome: operational ? 'operational-error' : 'completed', status, afirmaciones: output.afirmaciones,
        ...(output.aviso ? { aviso: output.aviso } : {}), tools: toolsOf(events) },
    };
  } catch (error) {
    return { throttled: throttled() || error?.name === 'ThrottlingException',
      result: { outcome: 'operational-error', status: error?.name === 'TimeoutError' ? 'timeout' : 'error', tools: toolsOf(events) } };
  }
}

/** Corre un caso. Si quedó operativo por throttling, espera y lo repite una vez entero. */
export async function runCase(testCase, deps, runId) {
  const requestId = `${runId}:${testCase.id}`;
  let { result, throttled } = await attempt(testCase, deps, requestId);
  if (result.outcome === 'operational-error' && throttled) {
    await delay(deps.retryDelayMs ?? 2000);
    ({ result } = await attempt(testCase, deps, requestId));
  }
  return { caseId: testCase.id, ...result };
}

export async function runAll(dataset, deps, runId, concurrency = 3) {
  const results = new Array(dataset.cases.length);
  let next = 0;
  const lane = async () => {
    while (next < dataset.cases.length) {
      const index = next++;
      const testCase = dataset.cases[index];
      results[index] = await runCase(testCase, { ...deps, pages: dataset.pagesFor(testCase.id) }, runId);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, dataset.cases.length) }, lane));
  return { datasetVersion: dataset.version, runId, results };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { RUN_VERIFY_EVALS, BEDROCK_CHAT_MODEL_ID, BEDROCK_REGION } = process.env;
  if (RUN_VERIFY_EVALS !== 'true' || !BEDROCK_CHAT_MODEL_ID || !BEDROCK_REGION) {
    process.stderr.write('Set RUN_VERIFY_EVALS=true, BEDROCK_CHAT_MODEL_ID and BEDROCK_REGION explicitly\n');
    process.exit(2);
  }
  const dataset = loadDataset({ requireCounts: true });
  const now = new Date(dataset.now);
  const recording = await runAll(dataset, {
    model: createVerifyBedrockModel(BEDROCK_REGION, BEDROCK_CHAT_MODEL_ID),
    extract: createClaimExtractor(BEDROCK_REGION, BEDROCK_CHAT_MODEL_ID),
    now: () => now,
  }, process.argv[2] ?? 'verify-' + new Date().toISOString());
  process.stdout.write(JSON.stringify(recording) + '\n');
}
