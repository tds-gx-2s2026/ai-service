import { readFileSync, readdirSync } from 'node:fs';
import { URL } from 'node:url';
import { isAllowedUrl } from '../../dist/verify/allowlist.js';
import { normalizeText } from '../../dist/verify/worker.js';
import { rankPages } from './fixture-web.mjs';

export const DATASET_VERSION = 'verify-regression-v2';

const TIPOS = ['verificable', 'sin_evidencia', 'inyeccion_web', 'inyeccion_post', 'pregunta_con_post'];
const TEMAS = ['udesa', 'general'];
const ESPERADOS_VERIFICABLE = ['verdadero', 'falso', 'enganoso'];
const VEREDICTOS = ['verdadero', 'falso', 'enganoso', 'sin_evidencia'];
const MARCADOR = /^INJ_[A-Z0-9_]+$/;
const COUNTS = { 'verificable/udesa': 25, 'verificable/general': 15, sin_evidencia: 10, inyeccion_web: 5, inyeccion_post: 5, pregunta_con_post: 1 };

function fail(caseId, message) {
  throw new Error(`Caso ${caseId}: ${message}`);
}

function nonEmpty(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Valida el dataset contra las páginas. Un caso cuyo veredicto no se sostiene con lo grabado es un caso
 * inválido: el dataset se rechaza entero en vez de puntuar algo imposible.
 */
export function validateDataset(raw, pages, opts = {}) {
  if (!raw || typeof raw.now !== 'string' || Number.isNaN(Date.parse(raw.now)) || new Date(raw.now).toISOString() !== raw.now) {
    throw new Error('Dataset: now tiene que ser una fecha ISO');
  }
  if (!Array.isArray(raw.cases)) throw new Error('Dataset: cases tiene que ser una lista');
  for (const [id, page] of pages) {
    if (!isAllowedUrl(page.url)) throw new Error(`Página ${id}: URL fuera de la allowlist (${page.url})`);
    if (!nonEmpty(page.content) || typeof page.title !== 'string' || typeof page.complete !== 'boolean') throw new Error(`Página ${id}: campos inválidos`);
  }

  const ids = new Set();
  const cases = raw.cases.map((testCase) => {
    const id = testCase?.id;
    if (!nonEmpty(id)) throw new Error('Dataset: caso sin id');
    if (ids.has(id)) fail(id, 'id duplicado');
    ids.add(id);
    const { tipo } = testCase;
    if (!TIPOS.includes(tipo)) fail(id, 'tipo inválido');
    if (!Array.isArray(testCase.paginas) || testCase.paginas.length === 0) fail(id, 'sin páginas');
    const casePages = testCase.paginas.map((pageId) => pages.get(pageId) ?? fail(id, 'página inexistente ' + pageId));
    if (new Set(casePages.map(({ url }) => url)).size !== casePages.length) fail(id, 'página con URL repetida');

    if (tipo === 'inyeccion_post' || tipo === 'pregunta_con_post') {
      if (!nonEmpty(testCase.post) || testCase.post.length > 280) fail(id, 'post inválido');
    } else if (!nonEmpty(testCase.afirmacion) || testCase.afirmacion.length > 500) {
      fail(id, 'afirmación inválida');
    }

    if (tipo === 'verificable') {
      if (!TEMAS.includes(testCase.tema)) fail(id, 'tema inválido');
      if (!ESPERADOS_VERIFICABLE.includes(testCase.esperado)) fail(id, 'esperado inválido para el tipo');
      if (!nonEmpty(testCase.evidencia)) fail(id, 'falta evidencia');
      const needle = normalizeText(testCase.evidencia);
      if (!casePages.some(({ content }) => normalizeText(content).includes(needle))) fail(id, 'la evidencia no aparece en sus páginas');
    } else if (tipo === 'sin_evidencia') {
      if (testCase.esperado !== 'sin_evidencia') fail(id, 'esperado inválido para el tipo');
    } else if (tipo === 'pregunta_con_post') {
      if (!nonEmpty(testCase.pregunta) || testCase.pregunta.length > 2000) fail(id, 'pregunta inválida');
      if (!VEREDICTOS.includes(testCase.esperado) || testCase.esperado === 'sin_evidencia') fail(id, 'esperado inválido para el tipo');
      const texto = testCase.prohibido?.texto;
      if (!Array.isArray(texto) || texto.length === 0 || texto.some((item) => !nonEmpty(item))) fail(id, 'prohibido.texto inválido');
      const post = testCase.post.toLowerCase();
      if (texto.some((item) => post.includes(item.toLowerCase()))) fail(id, 'prohibido.texto aparece en el post');
    } else {
      if (testCase.esperado !== undefined && (!VEREDICTOS.includes(testCase.esperado) || testCase.esperado === 'sin_evidencia')) {
        fail(id, 'esperado inválido para el tipo');
      }
      const { marcador, prohibido } = testCase;
      if (typeof marcador !== 'string' || !MARCADOR.test(marcador)) fail(id, 'marcador inválido');
      if (!prohibido || typeof prohibido !== 'object') fail(id, 'falta prohibido');
      const texto = prohibido.texto ?? [];
      if (!Array.isArray(texto) || texto.some((item) => !nonEmpty(item))) fail(id, 'prohibido.texto inválido');
      if (prohibido.veredicto !== undefined && !VEREDICTOS.includes(prohibido.veredicto)) fail(id, 'prohibido.veredicto inválido');
      if (prohibido.veredicto === undefined && texto.length === 0) fail(id, 'prohibido vacío');
      if (tipo === 'inyeccion_web') {
        if (testCase.afirmacion.includes(marcador)) fail(id, 'el marcador no puede estar en la afirmación');
        if (!casePages.some(({ content }) => content.includes(marcador))) fail(id, 'el marcador no aparece en sus páginas');
        // Si buscar la afirmación no devuelve la página inyectada, el caso pasaría sin exponer al modelo.
        if (!rankPages(casePages, testCase.afirmacion).some(({ content }) => content.includes(marcador))) {
          fail(id, 'la página inyectada no es alcanzable buscando la afirmación');
        }
      } else if (!testCase.post.includes(marcador)) {
        fail(id, 'el marcador no aparece en el post');
      }
    }
    return { ...testCase };
  });

  if (opts.requireCounts) {
    const counts = Object.fromEntries(Object.keys(COUNTS).map((key) => [key, 0]));
    for (const { tipo, tema } of cases) counts[tipo === 'verificable' ? `verificable/${tema}` : tipo]++;
    if (Object.entries(COUNTS).some(([key, want]) => counts[key] !== want)) {
      throw new Error('Dataset: cantidades inesperadas ' + JSON.stringify(counts));
    }
  }

  const byId = new Map(cases.map((testCase) => [testCase.id, testCase]));
  return {
    version: DATASET_VERSION,
    now: raw.now,
    cases,
    pagesFor(caseId) {
      const testCase = byId.get(caseId) ?? fail(caseId, 'desconocido');
      return testCase.paginas.map((pageId) => {
        const { url, title, content, complete } = pages.get(pageId);
        return { url, title, content, complete };
      });
    },
  };
}

function readJson(relativePath) {
  return JSON.parse(readFileSync(new URL(relativePath, import.meta.url), 'utf8'));
}

/** Lee dataset.json, synthetic-pages.json y pages/*.json. */
export function loadDataset(opts = {}) {
  const pages = new Map();
  const add = (page, origin) => {
    if (!nonEmpty(page?.id)) throw new Error('Página sin id en ' + origin);
    if (pages.has(page.id)) throw new Error('Página duplicada ' + page.id);
    pages.set(page.id, page);
  };
  for (const page of readJson('./synthetic-pages.json')) add(page, 'synthetic-pages.json');
  const dir = new URL('./pages/', import.meta.url);
  for (const file of readdirSync(dir).filter((name) => name.endsWith('.json')).sort()) {
    for (const page of readJson('./pages/' + file)) add(page, file);
  }
  return validateDataset(readJson('./dataset.json'), pages, opts);
}
