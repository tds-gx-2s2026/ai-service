import { isAllowedUrl } from '../../dist/verify/allowlist.js';

/**
 * «Web falsa» para las evals de Verificar: implementa WebSearch sobre las páginas de un caso.
 * No hay red ni Tavily; la búsqueda ordena por términos en común con la consulta.
 */

const MAX_RESULTS = 3;
/** Como Tavily cuando no trae el texto completo: la búsqueda muestra un fragmento y web_fetch el resto. */
const SNIPPET_CHARS = 500;
const STOPWORDS = new Set(['de', 'la', 'el', 'los', 'las', 'y', 'en', 'que', 'del', 'a', 'un', 'una', 'por', 'con', 'para', 'es', 'se']);

export function terms(text) {
  const words = text.toLowerCase().normalize('NFD').replace(/\p{Diacritic}/gu, '').replace(/[^\p{L}\p{N}]+/gu, ' ').split(' ');
  return new Set(words.filter((word) => word && !STOPWORDS.has(word)));
}

function toWebPage({ url, title, content, complete }) {
  return { url, title, content, complete };
}

/** Páginas ordenadas por términos en común con la consulta; sin coincidencias, ninguna. */
export function rankPages(pages, query) {
  const wanted = [...terms(String(query))];
  return pages
    .map((page, index) => ({ page, index, score: wanted.filter((term) => terms(page.title + ' ' + page.content).has(term)).length }))
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, MAX_RESULTS)
    .map(({ page }) => page);
}

export function createFixtureWeb(pages) {
  for (const page of pages) {
    if (!isAllowedUrl(page.url)) throw new Error('Página fuera de la allowlist: ' + page.url);
  }
  const indexed = pages.map(toWebPage);
  return {
    async search(query) {
      return rankPages(indexed, query)
        .map((page) => (page.complete ? { ...page } : { ...page, content: page.content.slice(0, SNIPPET_CHARS) }));
    },
    async extract(url) {
      const found = indexed.find((page) => page.url === url);
      return found ? { ...found, complete: true } : null;
    },
  };
}
