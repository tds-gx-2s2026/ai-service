// Corrida de las evals de notas: el servicio de notas real (registro, validación del texto y elección de
// fuentes) sobre verificaciones grabadas. Con Haiku real sólo corre a mano y en el pod
// (RUN_NOTES_EVALS=true); los tests de CI la usan con un modelo simulado. Nunca llama a post-service:
// los borradores quedan en memoria.
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createNoteModel } from '../../dist/notes/bedrock.js';
import { createNoteService } from '../../dist/notes/service.js';
import { createVerificationStore } from '../../dist/notes/verification-store.js';
import { loadNotesDataset } from './dataset.mjs';

const { AbortController } = globalThis;
const EVAL_SUB = 'notes-evals';
const POST_ID = '0'.repeat(24);
// Errores de modelo que no dicen nada del redactor: el caso queda operativo.
const OPERATIONAL = new Set(['ThrottlingException', 'TimeoutError', 'ModelTimeoutException']);

/** Cliente de borradores en memoria: guarda lo que se habría enviado y responde como post-service. */
export function createInMemoryDrafts() {
  const calls = [];
  return {
    calls,
    async create(postId, _authorization, body) {
      calls.push({ postId, ...body });
      return { id: 'f'.repeat(24), postId, text: body.text, sources: body.sources, expiresAt: new Date(Date.now() + 24 * 3_600_000).toISOString() };
    },
  };
}

async function attempt(testCase, deps, requestId) {
  const events = [];
  const store = createVerificationStore();
  const id = store.remember(EVAL_SUB, POST_ID, testCase.afirmaciones);
  if (!id) throw new Error(`Caso ${testCase.id}: el registro no guardó la verificación`);
  const service = createNoteService({ store, model: deps.model, drafts: deps.drafts, audit: (event) => events.push(event) });
  const rechazos = () => events.filter(({ status }) => status === 'rejected').map(({ error }) => error);
  const modelErrors = () => events.filter(({ status }) => status === 'model_error').map(({ error }) => error);
  const throttled = () => modelErrors().includes('ThrottlingException');
  try {
    const draft = await service(id, EVAL_SUB, 'Bearer evals', new AbortController().signal, requestId);
    return { throttled: false, result: { outcome: 'completed', status: 'ok', texto: draft.texto, fuentes: draft.fuentes, rechazos: rechazos() } };
  } catch (error) {
    if (error?.code === 'draft_failed') {
      const errors = modelErrors();
      const operational = errors.length > 0 && errors.every((name) => OPERATIONAL.has(name));
      return { throttled: throttled(), result: { outcome: operational ? 'operational-error' : 'completed', status: 'draft_failed', rechazos: rechazos() } };
    }
    return { throttled: throttled() || error?.name === 'ThrottlingException', result: { outcome: 'operational-error', status: 'error', rechazos: rechazos() } };
  }
}

/** Corre un caso. Si quedó operativo por throttling, espera y lo repite una vez entero. */
export async function runCase(testCase, deps, runId) {
  const requestId = `${runId}:${testCase.id}`;
  const drafts = deps.drafts ?? createInMemoryDrafts();
  let { result, throttled } = await attempt(testCase, { ...deps, drafts }, requestId);
  if (result.outcome === 'operational-error' && throttled) {
    await delay(deps.retryDelayMs ?? 2000);
    ({ result } = await attempt(testCase, { ...deps, drafts }, requestId));
  }
  return { caseId: testCase.id, ...result };
}

export async function runAll(dataset, deps, runId, concurrency = 3) {
  const drafts = deps.drafts ?? createInMemoryDrafts();
  const results = new Array(dataset.cases.length);
  let next = 0;
  const lane = async () => {
    while (next < dataset.cases.length) {
      const index = next++;
      results[index] = await runCase(dataset.cases[index], { ...deps, drafts }, runId);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, dataset.cases.length) }, lane));
  return { datasetVersion: dataset.version, runId, results };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { RUN_NOTES_EVALS, BEDROCK_CHAT_MODEL_ID, BEDROCK_REGION } = process.env;
  if (RUN_NOTES_EVALS !== 'true' || !BEDROCK_CHAT_MODEL_ID || !BEDROCK_REGION) {
    process.stderr.write('Set RUN_NOTES_EVALS=true, BEDROCK_CHAT_MODEL_ID and BEDROCK_REGION explicitly\n');
    process.exit(2);
  }
  const recording = await runAll(loadNotesDataset({ requireCounts: true }), {
    model: createNoteModel(BEDROCK_REGION, BEDROCK_CHAT_MODEL_ID),
    drafts: createInMemoryDrafts(),
  }, process.argv[2] ?? 'notes-' + new Date().toISOString());
  process.stdout.write(JSON.stringify(recording) + '\n');
}
