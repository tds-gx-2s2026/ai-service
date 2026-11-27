// Smoke pago y opt-in del modo Verificar (#285): Haiku real (identidad IRSA del pod) + Tavily real,
// sobre afirmaciones sintéticas. No usa JWT, posts ni datos de usuarios.
import process from 'node:process';
import console from 'node:console';
const { AbortSignal } = globalThis;
import { createVerifyBedrockModel } from '../dist/verify/bedrock.js';
import { createVerifyWorker } from '../dist/verify/worker.js';
import { createTavilySearch } from '../dist/verify/web-search.js';

if (process.env.RUN_VERIFY_SMOKE !== 'true' || !process.env.BEDROCK_CHAT_MODEL_ID || !process.env.TAVILY_API_KEY) {
  throw new Error('Set RUN_VERIFY_SMOKE=true, BEDROCK_CHAT_MODEL_ID and TAVILY_API_KEY explicitly');
}
const usage = [];
const events = [];
const model = createVerifyBedrockModel(process.env.BEDROCK_REGION ?? 'us-east-2', process.env.BEDROCK_CHAT_MODEL_ID, undefined, (m) => usage.push(m));
const worker = createVerifyWorker(model, createTavilySearch(process.env.TAVILY_API_KEY), { audit: (e) => events.push(e) });

// Una afirmación con evidencia oficial estable, y una inventada que no debería tener evidencia.
const cases = [
  { claim: 'El Campus Victoria de la Universidad de San Andrés queda en Vito Dumas 284, Victoria', accept: ['verdadero'] },
  { claim: 'La Universidad de San Andrés anunció que cierra el Campus Victoria y se muda a Córdoba en 2027', accept: ['falso', 'sin_evidencia'] },
];
const results = [];
for (const { claim, accept } of cases) {
  const from = usage.length; const evFrom = events.length; const started = Date.now();
  const verdict = await worker(claim, AbortSignal.timeout(60_000), 'verify-smoke');
  results.push({
    veredicto: verdict.veredicto, esperado: accept, ok: accept.includes(verdict.veredicto),
    segundos: Number(((Date.now() - started) / 1000).toFixed(1)), modelCalls: usage.length - from,
    inputTokens: usage.slice(from).reduce((sum, m) => sum + m.inputTokens, 0),
    outputTokens: usage.slice(from).reduce((sum, m) => sum + m.outputTokens, 0),
    tools: events.slice(evFrom).filter((e) => e.event === 'tool').map((e) => `${e.tool}:${e.status}`),
    modelErrors: events.slice(evFrom).filter((e) => e.event === 'model' && e.status === 'error').map((e) => e.error),
    rechazos: events.slice(evFrom).filter((e) => e.event === 'validation').map((e) => e.error),
    resultado: events.slice(evFrom).filter((e) => e.event === 'result').map((e) => e.status).at(-1),
    fuentes: verdict.fuentes.map((f) => f.url),
  });
}
const passed = results.every((r) => r.ok);
console.log(JSON.stringify({ passed, mode: 'synthetic-claims-real-bedrock-real-search', results }));
if (!passed) process.exitCode = 1;
