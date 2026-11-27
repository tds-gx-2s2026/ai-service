import { observedFetch } from '../observability/http.js';
import { readJson, record } from '../explore/http.js';
import { ALLOWED_DOMAINS, isAllowedUrl } from './allowlist.js';

/**
 * Cliente de búsqueda web del worker de verificación (#285), sobre Tavily.
 * Sólo lo usa el worker: el orquestador no tiene red (regla de dos).
 */

export const TAVILY_URL = 'https://api.tavily.com';
export const WEB_LIMITS = {
  queryMin: 2, queryMax: 200,
  maxResults: 3,
  /** Caracteres de cada página que llegan al modelo. Las notas largas tienen ~15k. */
  pageChars: 4000,
  titleChars: 200,
  timeoutMs: 10_000,
  maxResponseBytes: 512_000,
} as const;

export interface WebPage {
  url: string;
  title: string;
  /** Texto limpio y recortado. Es contenido NO confiable. */
  content: string;
  /** false si Tavily no trajo el texto completo: el worker puede pedir web_fetch de esa URL. */
  complete: boolean;
}

export type WebErrorCode = 'invalid_query' | 'url_not_allowed' | 'rate_limited' | 'auth' | 'unavailable';
export class WebSearchError extends Error {
  constructor(public readonly code: WebErrorCode) { super(code); }
}

export interface WebSearch {
  search(query: string, signal: AbortSignal): Promise<WebPage[]>;
  /** Lee una página. Devuelve null si el proveedor no pudo leerla. */
  extract(url: string, signal: AbortSignal): Promise<WebPage | null>;
}

/** Saca imágenes en markdown, colapsa espacios y recorta. */
export function cleanContent(text: string, max: number = WEB_LIMITS.pageChars): string {
  return text
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, max);
}

function toPage(item: unknown, rawOnly: boolean): WebPage | null {
  if (!record(item) || typeof item.url !== 'string' || !isAllowedUrl(item.url)) return null;
  const raw = typeof item.raw_content === 'string' ? cleanContent(item.raw_content) : '';
  const snippet = !rawOnly && typeof item.content === 'string' ? cleanContent(item.content) : '';
  const content = raw || snippet;
  if (!content) return null;
  const title = typeof item.title === 'string' ? item.title.slice(0, WEB_LIMITS.titleChars) : '';
  return { url: item.url, title, content, complete: raw.length > 0 };
}

export function createTavilySearch(apiKey: string, fetcher: typeof fetch = fetch): WebSearch {
  if (!/^tvly-[A-Za-z0-9_-]{8,}$/.test(apiKey)) throw new Error('TAVILY_API_KEY is missing or malformed');

  async function call(path: '/search' | '/extract', body: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(WEB_LIMITS.timeoutMs)]);
    let response: Response;
    try {
      response = await observedFetch(fetcher, 'Tavily', TAVILY_URL + path, {
        method: 'POST', redirect: 'error', signal: timeout,
        headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body),
      });
    } catch {
      signal.throwIfAborted();
      throw new WebSearchError('unavailable');
    }
    if (response.status !== 200) {
      await response.body?.cancel();
      // Nunca se propaga el cuerpo del error: podría reflejar la key o datos del proveedor.
      if (response.status === 429 || response.status === 432 || response.status === 433) throw new WebSearchError('rate_limited');
      if (response.status === 401 || response.status === 403) throw new WebSearchError('auth');
      throw new WebSearchError('unavailable');
    }
    try {
      return await readJson(response, timeout, WEB_LIMITS.maxResponseBytes);
    } catch {
      signal.throwIfAborted();
      throw new WebSearchError('unavailable');
    }
  }

  return {
    async search(query, signal) {
      const q = query.trim();
      if (q.length < WEB_LIMITS.queryMin || q.length > WEB_LIMITS.queryMax) throw new WebSearchError('invalid_query');
      const value = await call('/search', {
        query: q,
        search_depth: 'advanced',
        max_results: WEB_LIMITS.maxResults,
        include_domains: [...ALLOWED_DOMAINS],
        include_raw_content: true,
      }, signal);
      if (!record(value) || !Array.isArray(value.results)) throw new WebSearchError('unavailable');
      // Segunda barrera: aunque Tavily ignore include_domains, nada fuera de la allowlist llega al modelo.
      return value.results.slice(0, WEB_LIMITS.maxResults)
        .map((item) => toPage(item, false))
        .filter((page): page is WebPage => page !== null);
    },

    async extract(url, signal) {
      if (!isAllowedUrl(url)) throw new WebSearchError('url_not_allowed');
      const value = await call('/extract', { urls: [url], extract_depth: 'advanced' }, signal);
      if (!record(value) || !Array.isArray(value.results)) throw new WebSearchError('unavailable');
      const page = value.results
        .map((item) => toPage(item, true))
        .find((candidate) => candidate?.url === url);
      return page ?? null;
    },
  };
}
