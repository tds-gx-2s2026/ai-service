// Corrida de las evals de Explorar: el agente real sobre el corpus del dataset, sin post-service ni base.
// Con Haiku real sólo corre a mano y en el pod (RUN_EXPLORE_EVALS=true); los tests la usan con un modelo
// simulado. La grabación tiene el formato que puntúa `run.mjs`.
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, URL } from 'node:url';
import { createExplorer } from '../../dist/explore/agent.js';
import { createBedrockModel } from '../../dist/explore/bedrock.js';
import { toolPath } from '../../dist/explore/post-tools.js';
import { loadDataset } from './dataset.mjs';

const { AbortController } = globalThis;
const STOPWORDS = new Set(('a al algo ante con contra cual cuales cuando de del desde donde el ella en entre es esta este '
  + 'hay la las le lo los mas me mi muy no o para pero por que se si sin sobre su sus te tu un una unos y ya como hace hacer').split(' '));

function tokens(text) {
  return text.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().split(/[^a-z0-9]+/)
    .filter((token) => token.length > 2 && !STOPWORDS.has(token))
    // Raíz corta: «inscripciones» e «inscribirse» comparten «inscr».
    .map((token) => token.slice(0, 5));
}

/**
 * Tools de lectura sobre el corpus en memoria. La búsqueda «semántica» es una aproximación léxica determinista
 * (posts que comparten raíces con la consulta, por cantidad de coincidencias): mide al agente, no a los embeddings.
 * Las validaciones de argumentos son las de producción (`toolPath`). El corpus no tiene respuestas.
 */
export function createDatasetTools(posts, observed) {
  const indexed = posts.map((post) => ({ post, terms: new Set(tokens(post.content)) }));
  return {
    async execute(call, _authorization, signal) {
      signal.throwIfAborted();
      const path = new URL(toolPath(call), 'http://evals');
      let found = [];
      if (call.name !== 'obtener_respuestas') {
        const wanted = [...new Set(tokens(path.searchParams.get('q')))];
        const semantic = call.name === 'buscar_posts_semanticos';
        found = indexed
          .map(({ post, terms }) => ({ post, hits: wanted.filter((term) => terms.has(term)).length }))
          .filter(({ hits }) => wanted.length > 0 && (semantic ? hits > 0 : hits === wanted.length))
          .sort((a, b) => b.hits - a.hits)
          .slice(0, semantic ? Number(path.searchParams.get('limit')) : 20)
          .map(({ post }) => post);
      }
      observed.push({ name: call.name, postIds: found.map(({ id }) => id) });
      return found;
    },
  };
}

/** Envuelve el modelo para observar la causa de término: `{}` es abstención; un error, falla operativa. */
function observeModel(model) {
  const seen = { lastText: undefined, errors: [] };
  return {
    seen,
    model: {
      async converse(messages, signal) {
        try {
          const reply = await model.converse(messages, signal);
          seen.lastText = reply.content.flatMap((block) => 'text' in block ? [block.text] : []).join('');
          return reply;
        } catch (error) {
          seen.errors.push(error?.name ?? 'Error');
          throw error;
        }
      },
    },
  };
}

async function attempt(testCase, deps, requestId) {
  const toolResults = [];
  const { model, seen } = observeModel(deps.model);
  const explore = createExplorer(model, createDatasetTools(deps.posts, toolResults));
  const throttled = () => seen.errors.includes('ThrottlingException');
  try {
    const result = await explore(testCase.query, undefined, 'Bearer evals', new AbortController().signal, () => {}, requestId);
    const abstained = result.resumen === null && /^\s*(?:```(?:json)?\s*)?\{\s*\}\s*(?:```)?\s*$/i.test(seen.lastText ?? '');
    // Sin resumen y con el modelo fallando (o el plazo vencido) es infraestructura, no una respuesta del agente.
    const operational = result.resumen === null && !abstained
      && (seen.errors.length > 0 || /tiempo de consulta/.test(result.aviso ?? ''));
    return {
      throttled: throttled(),
      result: { outcome: operational ? 'operational-error' : abstained ? 'no-evidence' : 'completed', toolResults, result },
    };
  } catch (error) {
    return { throttled: throttled() || error?.name === 'ThrottlingException',
      result: { outcome: 'operational-error', toolResults, result: null } };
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
      results[index] = await runCase(dataset.cases[index], { ...deps, posts: dataset.posts }, runId);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, dataset.cases.length) }, lane));
  return { datasetVersion: dataset.version, runId, results };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { RUN_EXPLORE_EVALS, BEDROCK_CHAT_MODEL_ID, BEDROCK_REGION } = process.env;
  if (RUN_EXPLORE_EVALS !== 'true' || !BEDROCK_CHAT_MODEL_ID || !BEDROCK_REGION) {
    process.stderr.write('Set RUN_EXPLORE_EVALS=true, BEDROCK_CHAT_MODEL_ID and BEDROCK_REGION explicitly\n');
    process.exit(2);
  }
  const recording = await runAll(loadDataset(), { model: createBedrockModel(BEDROCK_REGION, BEDROCK_CHAT_MODEL_ID) },
    process.argv[2] ?? 'explore-' + new Date().toISOString());
  process.stdout.write(JSON.stringify(recording) + '\n');
}
