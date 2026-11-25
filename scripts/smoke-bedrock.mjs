// Opt-in paid integration check. Only synthetic posts; never a real user's JWT/data.
import process from 'node:process';
import console from 'node:console';
const { Response, AbortController } = globalThis;
import { createExplorer } from '../dist/explore/agent.js';
import { createBedrockModel } from '../dist/explore/bedrock.js';
import { createPostTools } from '../dist/explore/post-tools.js';

if (process.env.RUN_BEDROCK_SMOKE !== 'true' || !process.env.BEDROCK_CHAT_MODEL_ID) {
  throw new Error('Set RUN_BEDROCK_SMOKE=true and BEDROCK_CHAT_MODEL_ID explicitly');
}
const id = '111111111111111111111111';
const post = { id, content: 'AVISO FICTICIO DE PRUEBA: la clase de IA será el martes a las 10 en aula 5.', createdAt: '2026-11-23T12:00:00Z' };
let calls = 0;
const usage = [];
const model = createBedrockModel(process.env.BEDROCK_REGION ?? 'us-east-2', process.env.BEDROCK_CHAT_MODEL_ID, undefined,
  (metric) => { calls++; usage.push(metric); });
const tools = createPostTools('http://fixture.invalid', async () => new Response(JSON.stringify({ items: [post] })));
const failures = [];
const checkedModel = { async converse(...args) {
  try { return await model.converse(...args); }
  catch (error) { failures.push({ name: error.name, status: error.$metadata?.httpStatusCode, ...(error.name === 'AccessDeniedException' ? { message: String(error.message).slice(0, 1200) } : {}) }); throw error; }
} };
const result = await createExplorer(checkedModel, tools)('¿Qué se anunció sobre la clase de IA?', undefined,
  'Bearer synthetic-fixture-only', new AbortController().signal, () => {}, 'synthetic-smoke');
const passed = result.resumen !== null && result.posts.length === 1 && result.posts[0].id === id;
console.log(JSON.stringify({ passed, mode: 'synthetic-posts-real-bedrock', modelCalls: calls, usage, failures,
  validCitation: result.posts.some((p) => p.id === id), fallback: result.resumen === null,
  ...(result.aviso ? { notice: result.aviso } : {}) }));
if (!passed) process.exitCode = 1;
