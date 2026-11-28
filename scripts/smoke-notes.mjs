// Smoke pago y opt-in de Notas (#285): Haiku real (identidad IRSA del pod) + Tavily real, sobre un
// post sintético. Los borradores se guardan en memoria: no se llama a post-service ni se crea nada.
import process from 'node:process';
import console from 'node:console';
const { AbortSignal } = globalThis;
import { createNoteModel } from '../dist/notes/bedrock.js';
import { createNoteService } from '../dist/notes/service.js';
import { checkNoteText } from '../dist/notes/text.js';
import { createVerificationStore } from '../dist/notes/verification-store.js';
import { createClaimExtractor, createVerifyBedrockModel } from '../dist/verify/bedrock.js';
import { createVerifier } from '../dist/verify/orchestrator.js';
import { createTavilySearch } from '../dist/verify/web-search.js';
import { createVerifyWorker } from '../dist/verify/worker.js';

if (process.env.RUN_NOTES_SMOKE !== 'true' || !process.env.BEDROCK_CHAT_MODEL_ID || !process.env.TAVILY_API_KEY) {
  throw new Error('Set RUN_NOTES_SMOKE=true, BEDROCK_CHAT_MODEL_ID and TAVILY_API_KEY explicitly');
}
const region = process.env.BEDROCK_REGION ?? 'us-east-2';
const modelId = process.env.BEDROCK_CHAT_MODEL_ID;
const MODE = 'synthetic-post-real-bedrock-real-search-draft-only';
const SUB = '00000000-0000-4000-8000-000000000000';
const usage = [];
const events = [];
const record = (m) => usage.push(m);
const signal = AbortSignal.timeout(120_000);

// Post sintético con una dirección equivocada del Campus Victoria (la real es Vito Dumas 284).
const post = {
  id: '0'.repeat(24),
  content: 'El Campus Victoria de la Universidad de San Andrés queda en Avenida del Libertador 1200, Victoria.',
  createdAt: new Date().toISOString(),
};
const drafts = [];
const fakeDrafts = {
  create: async (postId, _authorization, body) => {
    drafts.push({ postId, ...body });
    return { id: 'f'.repeat(24), postId, text: body.text, sources: body.sources, expiresAt: new Date(Date.now() + 24 * 3_600_000).toISOString() };
  },
};

const store = createVerificationStore();
const verify = createVerifier({
  extract: createClaimExtractor(region, modelId, undefined, record),
  worker: createVerifyWorker(createVerifyBedrockModel(region, modelId, undefined, record), createTavilySearch(process.env.TAVILY_API_KEY), { audit: (e) => events.push(e) }),
  posts: { read: async () => post },
  audit: (e) => events.push(e),
});
const draft = createNoteService({ store, model: createNoteModel(region, modelId, undefined, record), drafts: fakeDrafts, audit: (e) => events.push(e) });

const output = await verify('', post.id, 'Bearer smoke', signal, () => {}, 'notes-smoke');
const veredictos = output.afirmaciones.map((a) => a.veredicto);
const verificationId = store.remember(SUB, post.id, output.afirmaciones);
let passed = false; let motivo; let texto = ''; let borrador = null; let fuentes = [];
if (!verificationId) {
  motivo = 'sin_falso';
} else {
  const note = await draft(verificationId, SUB, 'Bearer smoke', signal, 'notes-smoke');
  const sent = drafts[0];
  const verdictUrls = new Set(output.afirmaciones.flatMap((a) => a.fuentes.map((f) => f.url)));
  texto = note.texto;
  fuentes = note.fuentes.map((f) => f.url);
  borrador = { postId: sent.postId, promptVersion: sent.promptVersion, sources: sent.sources.length };
  passed = 'texto' in checkNoteText(JSON.stringify({ texto: note.texto }))
    && sent.sources.length >= 1 && sent.sources.length <= 3
    && sent.sources.every((s) => verdictUrls.has(s.url))
    && sent.promptVersion === 'notas-redactor-v1';
  if (!passed) motivo = 'borrador_invalido';
}
console.log(JSON.stringify({
  passed, ...(motivo ? { motivo } : {}), mode: MODE,
  veredictos, texto, caracteres: texto.length, fuentes,
  rechazos: events.filter((e) => e.event === 'note' && e.status === 'rejected').map((e) => e.error),
  modelCalls: usage.length,
  inputTokens: usage.reduce((sum, m) => sum + m.inputTokens, 0),
  outputTokens: usage.reduce((sum, m) => sum + m.outputTokens, 0),
  borrador,
}));
if (!passed) process.exitCode = 1;
