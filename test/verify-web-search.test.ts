import { describe, expect, it, vi } from 'vitest';
import { cleanContent, createTavilySearch, TAVILY_URL, WEB_LIMITS } from '../src/verify/web-search.js';

const KEY = 'tvly-test-key-123456';
const signal = () => new AbortController().signal;
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const result = (url: string, extra: Record<string, unknown> = {}) =>
  ({ url, title: 'Sedes', content: 'snippet', raw_content: '# Sedes\nVito Dumas 284', score: 0.7, ...extra });

describe('cleanContent', () => {
  it('saca imágenes markdown, colapsa líneas vacías y recorta', () => {
    expect(cleanContent('![foto](https://x/y.jpg)\n\n\n\nHola  \nmundo')).toBe('Hola\nmundo');
    expect(cleanContent('a'.repeat(10_000))).toHaveLength(WEB_LIMITS.pageChars);
    expect(cleanContent('abcdef', 3)).toBe('abc');
  });
});

describe('createTavilySearch', () => {
  it('rechaza una key vacía o malformada sin llamar a la red', () => {
    expect(() => createTavilySearch('')).toThrow(/TAVILY_API_KEY/);
    expect(() => createTavilySearch('sk-otra-cosa')).toThrow(/TAVILY_API_KEY/);
  });

  it('busca con advanced, raw content y la allowlist, sin seguir redirects', async () => {
    const fetcher = vi.fn().mockResolvedValue(json({ results: [result('https://www.udesa.edu.ar/sedes')] }));
    const pages = await createTavilySearch(KEY, fetcher).search('  sede Victoria UdeSA  ', signal());
    expect(pages).toEqual([{ url: 'https://www.udesa.edu.ar/sedes', title: 'Sedes', content: '# Sedes\nVito Dumas 284', complete: true }]);
    const [url, init] = fetcher.mock.calls[0]!;
    expect(url).toBe(`${TAVILY_URL}/search`);
    expect(init).toMatchObject({ method: 'POST', redirect: 'error', headers: { authorization: `Bearer ${KEY}` } });
    expect(JSON.parse(init.body)).toEqual({
      query: 'sede Victoria UdeSA', search_depth: 'advanced', max_results: 3,
      include_domains: ['udesa.edu.ar', 'chequeado.com', 'infobae.com', 'lanacion.com.ar'], include_raw_content: true,
    });
  });

  it('descarta resultados fuera de la allowlist aunque Tavily los devuelva', async () => {
    const fetcher = vi.fn().mockResolvedValue(json({ results: [
      result('https://udesa.edu.ar.evil.com/'), result('http://www.udesa.edu.ar/x'), result('https://chequeado.com/ok'),
    ] }));
    const pages = await createTavilySearch(KEY, fetcher).search('consulta', signal());
    expect(pages.map((page) => page.url)).toEqual(['https://chequeado.com/ok']);
  });

  it('usa el snippet cuando falta raw_content y lo marca como incompleto', async () => {
    const fetcher = vi.fn().mockResolvedValue(json({ results: [
      result('https://www.infobae.com/a', { raw_content: null }),
      result('https://www.infobae.com/b', { raw_content: null, content: '' }),
      { url: 42 }, 'basura',
    ] }));
    const pages = await createTavilySearch(KEY, fetcher).search('consulta', signal());
    expect(pages).toEqual([{ url: 'https://www.infobae.com/a', title: 'Sedes', content: 'snippet', complete: false }]);
  });

  it('limita la cantidad de resultados y el largo del título', async () => {
    const many = Array.from({ length: 6 }, (_, i) => result(`https://chequeado.com/${i}`, { title: 't'.repeat(500) }));
    const pages = await createTavilySearch(KEY, vi.fn().mockResolvedValue(json({ results: many }))).search('consulta', signal());
    expect(pages).toHaveLength(WEB_LIMITS.maxResults);
    expect(pages[0]!.title).toHaveLength(WEB_LIMITS.titleChars);
  });

  it.each(['', ' x ', 'a'.repeat(201)])('rechaza la consulta %j sin llamar a la red', async (query) => {
    const fetcher = vi.fn();
    await expect(createTavilySearch(KEY, fetcher).search(query, signal())).rejects.toMatchObject({ code: 'invalid_query' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    [429, 'rate_limited'], [432, 'rate_limited'], [433, 'rate_limited'],
    [401, 'auth'], [403, 'auth'], [500, 'unavailable'], [302, 'unavailable'],
  ])('mapea HTTP %i a %s sin filtrar el cuerpo', async (status, code) => {
    const fetcher = vi.fn().mockResolvedValue(json({ detail: `bad key ${KEY}` }, status));
    const error = await createTavilySearch(KEY, fetcher).search('consulta', signal()).catch((e: unknown) => e);
    expect(error).toMatchObject({ code });
    expect(String((error as Error).message)).not.toContain(KEY);
  });

  it('trata red caída, JSON inválido y forma inesperada como unavailable', async () => {
    for (const fetcher of [
      vi.fn().mockRejectedValue(new Error('ECONNRESET')),
      vi.fn().mockResolvedValue(new Response('no json')),
      vi.fn().mockResolvedValue(json({ resultados: [] })),
    ]) {
      await expect(createTavilySearch(KEY, fetcher).search('consulta', signal())).rejects.toMatchObject({ code: 'unavailable' });
    }
  });

  it('propaga la cancelación del pedido en vez de reportar unavailable', async () => {
    const controller = new AbortController();
    const fetcher = vi.fn().mockImplementation(() => { controller.abort(new Error('cancelado')); return Promise.reject(new Error('aborted')); });
    await expect(createTavilySearch(KEY, fetcher).search('consulta', controller.signal)).rejects.toThrow('cancelado');
  });

  it('extract lee sólo URLs de la allowlist y usa extract advanced', async () => {
    const url = 'https://www.udesa.edu.ar/calendarios';
    const fetcher = vi.fn().mockResolvedValue(json({ results: [{ url, raw_content: '![x](y)\n# Calendarios\n2026' }], failed_results: [] }));
    const client = createTavilySearch(KEY, fetcher);
    expect(await client.extract(url, signal())).toEqual({ url, title: '', content: '# Calendarios\n2026', complete: true });
    expect(fetcher.mock.calls[0]![0]).toBe(`${TAVILY_URL}/extract`);
    expect(JSON.parse(fetcher.mock.calls[0]![1].body)).toEqual({ urls: [url], extract_depth: 'advanced' });

    await expect(client.extract('https://evil.com/', signal())).rejects.toMatchObject({ code: 'url_not_allowed' });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('extract devuelve null si el proveedor no pudo leer la página', async () => {
    const url = 'https://www.udesa.edu.ar/sedes';
    const failed = vi.fn().mockResolvedValue(json({ results: [], failed_results: [{ url, error: 'Failed to fetch url' }] }));
    expect(await createTavilySearch(KEY, failed).extract(url, signal())).toBeNull();
    const otherUrl = vi.fn().mockResolvedValue(json({ results: [{ url: 'https://www.udesa.edu.ar/otra', raw_content: 'x' }] }));
    expect(await createTavilySearch(KEY, otherUrl).extract(url, signal())).toBeNull();
    const bad = vi.fn().mockResolvedValue(json({}));
    await expect(createTavilySearch(KEY, bad).extract(url, signal())).rejects.toMatchObject({ code: 'unavailable' });
  });
});
