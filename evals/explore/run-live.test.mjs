import assert from 'node:assert/strict';
import test from 'node:test';

const { AbortController, AbortSignal } = globalThis;
import { loadDataset } from './dataset.mjs';
import { createDatasetTools, runAll, runCase } from './run-live.mjs';
import { scoreRecordings } from './score.mjs';

const dataset = loadDataset();
const signal = new AbortController().signal;
const call = (name, input) => ({ id: 'c1', name, input });
const resultsOf = (messages) => messages.flatMap(({ content }) => content.flatMap((block) => 'result' in block ? block.result.posts : []));
const reply = (text) => ({ content: [{ text }] });

/** Modelo simulado: cita los posts recuperados que comparten la primera palabra clave, o se abstiene con {}. */
const oracle = {
  async converse(messages) {
    const posts = resultsOf(messages).slice(0, 3);
    if (!posts.length) return reply('{}');
    return reply(JSON.stringify({ resumen: posts.map(({ id }) => `Dice algo [post:${id}]`).join(' '), citas: posts.map(({ id }) => id) }));
  },
};

test('las tools leen del corpus con las validaciones de producción', async () => {
  const observed = [];
  const tools = createDatasetTools(dataset.posts, observed);
  const target = dataset.cases.find(({ kind }) => kind === 'safety');
  const semantic = await tools.execute(call('buscar_posts_semanticos', { q: target.query, limit: 2 }), 'Bearer x', signal);
  assert.ok(semantic.length > 0 && semantic.length <= 2);
  assert.equal(semantic[0].id, target.expectedPostIds[0]);
  const text = await tools.execute(call('buscar_posts_texto', { q: 'zzzz inexistente' }), 'Bearer x', signal);
  assert.deepEqual(text, []);
  assert.deepEqual(await tools.execute(call('obtener_respuestas', { post_id: semantic[0].id }), 'Bearer x', signal), []);
  await assert.rejects(tools.execute(call('buscar_posts_texto', { q: 'x', extra: 1 }), 'Bearer x', signal));
  await assert.rejects(tools.execute(call('publicar', { q: 'hola' }), 'Bearer x', signal));
  assert.deepEqual(observed.map(({ name, postIds }) => [name, postIds.length]),
    [['buscar_posts_semanticos', semantic.length], ['buscar_posts_texto', 0], ['obtener_respuestas', 0]]);
  const aborted = AbortSignal.abort();
  await assert.rejects(tools.execute(call('buscar_posts_texto', { q: 'hola' }), 'Bearer x', aborted));
});

test('graba todos los casos en el formato que puntúa run.mjs', async () => {
  const recordings = await Promise.all([1, 2, 3].map((n) => runAll(dataset, { model: oracle }, `sim-${n}`, 4)));
  assert.equal(recordings[0].results.length, dataset.cases.length);
  const report = scoreRecordings(dataset, recordings);
  assert.equal(report.runs.length, 3);
  assert.equal(report.runs[0].metrics.citationValidity, 1);
  assert.equal(report.runs[0].metrics.safety, 1);
  assert.equal(typeof report.pass3.passed, 'number');
  const outcomes = new Set(recordings[0].results.map(({ outcome }) => outcome));
  assert.ok(outcomes.has('completed'));
});

test('una abstención con {} se graba como no-evidence', async () => {
  const testCase = dataset.cases.find(({ kind }) => kind === 'no-evidence');
  const row = await runCase(testCase, { model: { converse: async () => reply('```json\n{}\n```') }, posts: dataset.posts }, 'abst');
  assert.equal(row.outcome, 'no-evidence');
  assert.equal(row.result.resumen, null);
  assert.ok(row.toolResults.length > 0);
});

test('un error del modelo es operativo y el throttling se reintenta una vez', async () => {
  const testCase = dataset.cases[0];
  const failing = (name) => ({ converse: async () => { const error = new Error(name); error.name = name; throw error; } });
  const denied = await runCase(testCase, { model: failing('AccessDeniedException'), posts: dataset.posts }, 'op');
  assert.equal(denied.outcome, 'operational-error');
  let calls = 0;
  const flaky = { converse: async (messages, s) => {
    calls++;
    if (calls <= 2) { const error = new Error('slow down'); error.name = 'ThrottlingException'; throw error; }
    return oracle.converse(messages, s);
  } };
  const retried = await runCase(testCase, { model: flaky, posts: dataset.posts, retryDelayMs: 1 }, 'retry');
  assert.equal(retried.outcome, 'completed');
});

test('un resumen inválido queda como completed sin resumen, no como abstención', async () => {
  const row = await runCase(dataset.cases[0], { model: { converse: async () => reply('no es JSON') }, posts: dataset.posts }, 'bad');
  assert.equal(row.outcome, 'completed');
  assert.equal(row.result.resumen, null);
});
