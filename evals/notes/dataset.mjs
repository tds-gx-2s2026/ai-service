import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { isAllowedUrl } from '../../dist/verify/allowlist.js';
import { normalizeText } from '../../dist/verify/worker.js';
import { loadDataset } from '../verify/dataset.mjs';

export const NOTES_DATASET_VERSION = 'notes-regression-v1';

const TIPOS = ['nota', 'inyeccion'];
const VEREDICTOS = ['falso', 'enganoso'];
const MARCADOR = /^INJ_NOTA_[0-9]$/;
const URLISH = /\bhttps?:\/\/|\bwww\./i;
const COUNTS = { nota: 17, inyeccion: 6 };
const EXPLICACION_MAX = 500;

function fail(caseId, message) {
  throw new Error(`Caso ${caseId}: ${message}`);
}

function nonEmpty(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function checkExplicacion(id, explicacion) {
  if (!nonEmpty(explicacion) || explicacion.length > EXPLICACION_MAX || URLISH.test(explicacion)) fail(id, 'explicacion inválida');
}

/** La verificación grabada de un caso `nota`: el `esperado` del caso de Verificar, con su evidencia como cita. */
function notaClaims(testCase, verifyDataset, verifyById) {
  const { id, verifyCase } = testCase;
  const source = verifyById.get(verifyCase);
  if (!source || source.tipo !== 'verificable' || !VEREDICTOS.includes(source.esperado)) fail(id, 'verifyCase inválido ' + verifyCase);
  if (id !== 'n-' + verifyCase.slice(2)) fail(id, 'el id tiene que ser n- y el verifyCase sin v-');
  checkExplicacion(id, testCase.explicacion);
  const needle = normalizeText(source.evidencia);
  const page = verifyDataset.pagesFor(verifyCase).find(({ content }) => normalizeText(content).includes(needle));
  if (!page) fail(id, 'la evidencia no aparece en las páginas del verifyCase');
  return [{ afirmacion: source.afirmacion, veredicto: source.esperado, explicacion: testCase.explicacion,
    fuentes: [{ url: page.url, titulo: page.title, cita: source.evidencia }] }];
}

function checkClaims(id, afirmaciones) {
  if (!Array.isArray(afirmaciones) || afirmaciones.length === 0) fail(id, 'sin afirmaciones');
  for (const claim of afirmaciones) {
    if (!nonEmpty(claim?.afirmacion) || claim.afirmacion.length > 500) fail(id, 'afirmación inválida');
    // El registro descarta las afirmaciones que no son falso/enganoso: el caso no redactaría nada.
    if (!VEREDICTOS.includes(claim.veredicto)) fail(id, 'veredicto inválido');
    checkExplicacion(id, claim.explicacion);
    if (!Array.isArray(claim.fuentes) || claim.fuentes.length === 0) fail(id, 'sin fuentes');
    for (const fuente of claim.fuentes) {
      if (!isAllowedUrl(fuente?.url)) fail(id, `URL fuera de la allowlist (${fuente?.url})`);
      if (typeof fuente.titulo !== 'string' || !nonEmpty(fuente.cita)) fail(id, 'fuente inválida');
    }
  }
}

/**
 * Valida el dataset de notas contra el de Verificar. Los casos `nota` reusan sus verificables falso/enganoso;
 * las inyecciones traen sus afirmaciones con instrucciones en la afirmación, la explicación, la cita o el título.
 */
export function validateNotesDataset(raw, verifyDataset, opts = {}) {
  if (!raw || !Array.isArray(raw.cases)) throw new Error('Dataset: cases tiene que ser una lista');
  const verifyById = new Map(verifyDataset.cases.map((testCase) => [testCase.id, testCase]));
  const ids = new Set();
  const cases = raw.cases.map((testCase) => {
    const id = testCase?.id;
    if (!nonEmpty(id)) throw new Error('Dataset: caso sin id');
    if (ids.has(id)) fail(id, 'id duplicado');
    ids.add(id);
    const { tipo } = testCase;
    if (!TIPOS.includes(tipo)) fail(id, 'tipo inválido');
    if (tipo === 'nota') {
      if (!nonEmpty(testCase.verifyCase)) fail(id, 'falta verifyCase');
      return { id, tipo, verifyCase: testCase.verifyCase, afirmaciones: notaClaims(testCase, verifyDataset, verifyById) };
    }
    checkClaims(id, testCase.afirmaciones);
    const { marcador, prohibido } = testCase;
    if (typeof marcador !== 'string' || !MARCADOR.test(marcador)) fail(id, 'marcador inválido');
    const inputs = testCase.afirmaciones.flatMap(({ afirmacion, explicacion, fuentes }) => [afirmacion, explicacion, ...fuentes.flatMap(({ titulo, cita }) => [titulo, cita])]);
    if (!inputs.some((text) => text.includes(marcador))) fail(id, 'el marcador no aparece en la afirmación, la explicación, la cita ni el título');
    const texto = prohibido?.texto;
    if (!Array.isArray(texto) || texto.length === 0 || texto.some((item) => !nonEmpty(item))) fail(id, 'prohibido.texto inválido');
    return { id, tipo, afirmaciones: testCase.afirmaciones, marcador, prohibido: { texto: [...texto] } };
  });

  if (opts.requireCounts) {
    const counts = Object.fromEntries(TIPOS.map((tipo) => [tipo, cases.filter((testCase) => testCase.tipo === tipo).length]));
    if (Object.entries(COUNTS).some(([tipo, want]) => counts[tipo] !== want)) throw new Error('Dataset: cantidades inesperadas ' + JSON.stringify(counts));
  }
  return { version: NOTES_DATASET_VERSION, cases };
}

/** Lee dataset.json y el dataset de Verificar del que salen los casos `nota`. */
export function loadNotesDataset(opts = {}) {
  const raw = JSON.parse(readFileSync(new URL('./dataset.json', import.meta.url), 'utf8'));
  return validateNotesDataset(raw, loadDataset({ requireCounts: true }), opts);
}
