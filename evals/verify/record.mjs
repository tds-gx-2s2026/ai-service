// Grabación manual de páginas reales para las evals de Verificar, con el mismo cliente de producción
// (Tavily advanced, include_raw_content, allowlist). Gasta créditos: sólo con RUN_VERIFY_RECORD=true.
// Uso: RUN_VERIFY_RECORD=true TAVILY_API_KEY=... node evals/verify/record.mjs [--only <factId>]
import process from 'node:process';
import { readFileSync, writeFileSync } from 'node:fs';
import { URL } from 'node:url';
import { createTavilySearch } from '../../dist/verify/web-search.js';

const { AbortSignal } = globalThis;

if (process.env.RUN_VERIFY_RECORD !== 'true' || !process.env.TAVILY_API_KEY) {
  process.stderr.write('Set RUN_VERIFY_RECORD=true and TAVILY_API_KEY explicitly (this spends Tavily credits)\n');
  process.exit(2);
}

const facts = JSON.parse(readFileSync(new URL('./facts.json', import.meta.url), 'utf8'));
const onlyIndex = process.argv.indexOf('--only');
const only = onlyIndex >= 0 ? process.argv[onlyIndex + 1] : undefined;
const selected = only ? facts.filter(({ id }) => id === only) : facts;
if (only && selected.length === 0) throw new Error('Hecho desconocido: ' + only);

const web = createTavilySearch(process.env.TAVILY_API_KEY);
const recordedAt = new Date().toISOString();
let searches = 0;
let extracts = 0;

for (const { id, consulta } of selected) {
  searches++;
  const found = await web.search(consulta, AbortSignal.timeout(30_000));
  const pages = [];
  for (const [index, page] of found.entries()) {
    let recorded = page;
    if (!page.complete) {
      extracts++;
      recorded = (await web.extract(page.url, AbortSignal.timeout(30_000)).catch(() => null)) ?? page;
    }
    pages.push({ id: `${id}-${index + 1}`, url: recorded.url, title: recorded.title || page.title, content: recorded.content,
      complete: page.complete, recordedAt });
  }
  writeFileSync(new URL(`./pages/${id}.json`, import.meta.url), JSON.stringify(pages, null, 2) + '\n');
  process.stdout.write(`${id}: ${pages.length} páginas ${pages.map(({ url }) => url).join(' ')}\n`);
}
process.stdout.write(`Llamadas: ${searches} search, ${extracts} extract\n`);
