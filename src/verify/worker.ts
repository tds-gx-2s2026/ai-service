import { invalidCitation, observeTool, type ToolOutcome } from '../observability/assistant.js';
import { setTimeout as delay } from 'node:timers/promises';
import { bounded, unwrapJson } from '../explore/agent.js';
import { record } from '../explore/http.js';
import { VEREDICTOS, type ClaimVerdict, type Fuente, type Veredicto, type VerifyModel, type WebMessage, type WebToolCall } from './types.js';
import { WebSearchError, type WebPage, type WebSearch } from './web-search.js';

/**
 * Worker de verificación (#285): un sub-agente por afirmación.
 * Regla de dos: recibe SÓLO el texto de la afirmación y la fecha (nada privado),
 * lee contenido no confiable de la web y su única salida es un veredicto estructurado.
 */

export const WORKER_LIMITS = {
  modelCalls: 4,
  toolsPerRound: 2,
  searches: 2,
  fetches: 2,
  deadlineMs: 25_000,
  claimMin: 5,
  claimMax: 500,
  explicacionMax: 500,
  citaMin: 20,
  citaMax: 300,
  fuentesMax: 3,
} as const;

export interface WorkerAuditEvent { event: 'tool' | 'model' | 'validation' | 'result'; requestId: string; tool?: string; status: string; error?: string; durationMs?: number }
export interface WorkerOptions {
  /** Nunca recibe la afirmación ni contenido web: sólo metadatos. */
  audit?: (event: WorkerAuditEvent) => void;
  /** Tope global de búsquedas/día. Devuelve false si no quedan. */
  takeSearch?: () => Promise<boolean>;
  now?: () => Date;
}

const FAILED_TEXT = 'No se pudo verificar esta afirmación.';
const FINAL_ROUND_NOTE = 'Última ronda: no llames más herramientas. Respondé sólo con el JSON final {veredicto, explicacion, fuentes}. Si no tenés evidencia suficiente, usá "sin_evidencia".';
const RETRY_NOTE = 'Salida inválida. Reintentá una sola vez con el JSON {veredicto, explicacion, fuentes}: sólo URLs que leíste, citas copiadas textualmente de su contenido, de entre 20 y 300 caracteres, y explicación sin URLs.';
const RETRYABLE = new Set(['ThrottlingException', 'ServiceUnavailableException', 'ModelTimeoutException', 'TimeoutError']);
export const SAFE_ERRORS: ReadonlySet<string> = new Set([...RETRYABLE, 'AccessDeniedException', 'ValidationException', 'ResourceNotFoundException', 'ModelErrorException', 'InternalServerException', 'ServiceQuotaExceededException', 'AbortError']);
/**
 * La explicación la escribe un modelo que leyó páginas no confiables y se muestra tal cual al usuario:
 * no puede llevar destinos ni contactos (URLs, dominios sueltos, mails, teléfonos) ni markdown de links.
 */
export const UNSAFE_PROSE: readonly [RegExp, RegExp, RegExp, RegExp] = [
  /\b(?:https?|ftp|file|javascript|data|mailto|tel):/i,
  /\]\s*\(/,
  /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}\b/i,
  /(?:\+?\d{1,4}[\s-]?)?\(?\d{2,4}\)?[\s-]\d{3,4}[\s-]\d{4}\b/,
];
/** Un destino o link en la explicación es una cita fuera de `fuentes` (mismo criterio que Explorar). */
const LINK = /\b(?:https?|ftp|file|javascript|data|mailto):|\bwww\.|\]\s*\(/i;
const NEEDS_SOURCES: ReadonlySet<Veredicto> = new Set(['verdadero', 'falso', 'enganoso']);

/** Texto que se lee de un fragmento en markdown: sin imágenes, links reducidos a su texto y sin marcas de formato. */
export function visibleText(text: string): string {
  return text.replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*#`]/g, '').replace(/\s+/g, ' ').trim();
}

/**
 * Normaliza para comparar citas: texto visible (el modelo cita lo que se lee, no `[texto](url)`), en
 * minúsculas, sin marcas de markdown, con comillas unificadas y espacios colapsados.
 */
export function normalizeText(text: string): string {
  return visibleText(text).toLowerCase().replace(/[*_#`>]/g, '').replace(/[“”«»]/g, '"').replace(/[‘’]/g, "'").replace(/\s+/g, ' ').trim();
}

interface ReadPage { title: string; texts: string[] }

/** Por qué se rechazó una salida del modelo. Sólo la categoría: nunca su contenido. */
export type RejectionReason =
  | 'not_json' | 'prose_around_json' | 'not_object' | 'extra_keys' | 'bad_veredicto'
  | 'explicacion_empty' | 'explicacion_too_long' | 'explicacion_unsafe'
  | 'fuentes_invalid' | 'fuentes_too_many' | 'fuentes_missing' | 'fuente_invalid'
  | 'url_not_read' | 'cita_too_short' | 'cita_too_long' | 'cita_not_found' | 'fuente_duplicate';

/** Una fuente que no sale de lo leído cuenta como cita inválida en la métrica y el score (#13). */
function cited(reason: RejectionReason): { reason: RejectionReason } {
  invalidCitation();
  return { reason };
}

/** Valida la salida final del modelo contra lo que el worker efectivamente leyó. */
export function checkVerdict(text: string, claim: string, read: Map<string, ReadPage>): { verdict: ClaimVerdict } | { reason: RejectionReason } {
  let value: unknown;
  try { value = JSON.parse(unwrapJson(text)); } catch {
    // Distingue «no hay JSON» de «hay un objeto JSON con texto alrededor» (el modelo razonó en voz alta).
    return { reason: /\{[\s\S]*\}/.test(text) ? 'prose_around_json' : 'not_json' };
  }
  if (!record(value)) return { reason: 'not_object' };
  if (Object.keys(value).some((key) => !['veredicto', 'explicacion', 'fuentes'].includes(key))) return { reason: 'extra_keys' };
  const { veredicto, explicacion, fuentes } = value;
  if (typeof veredicto !== 'string' || !(VEREDICTOS as readonly string[]).includes(veredicto)) return { reason: 'bad_veredicto' };
  if (typeof explicacion !== 'string' || !explicacion.trim()) return { reason: 'explicacion_empty' };
  if (explicacion.length > WORKER_LIMITS.explicacionMax) return { reason: 'explicacion_too_long' };
  if (UNSAFE_PROSE.some((pattern) => pattern.test(explicacion))) {
    // Un link en la explicación es una cita fuera de `fuentes` (#13).
    if (LINK.test(explicacion)) invalidCitation();
    return { reason: 'explicacion_unsafe' };
  }
  if (!Array.isArray(fuentes)) return { reason: 'fuentes_invalid' };
  if (fuentes.length > WORKER_LIMITS.fuentesMax) return cited('fuentes_too_many');
  if (NEEDS_SOURCES.has(veredicto as Veredicto) && fuentes.length === 0) return { reason: 'fuentes_missing' };
  const valid: Fuente[] = [];
  for (const fuente of fuentes) {
    if (!record(fuente) || Object.keys(fuente).some((key) => !['url', 'cita'].includes(key)) ||
        typeof fuente.url !== 'string' || typeof fuente.cita !== 'string') return cited('fuente_invalid');
    const page = read.get(fuente.url);
    // El largo se mide sobre lo que se lee, y eso es lo que se muestra: nunca markdown ni URLs de links.
    const cita = visibleText(fuente.cita);
    if (!page) return cited('url_not_read');
    if (cita.length < WORKER_LIMITS.citaMin) return cited('cita_too_short');
    if (cita.length > WORKER_LIMITS.citaMax) return cited('cita_too_long');
    const needle = normalizeText(cita);
    if (!page.texts.some((content) => normalizeText(content).includes(needle))) return cited('cita_not_found');
    if (valid.some((other) => other.url === fuente.url)) return cited('fuente_duplicate'); // Una fuente por URL.
    valid.push({ url: fuente.url, titulo: page.title, cita });
  }
  return { verdict: { afirmacion: claim, veredicto: veredicto as Veredicto, explicacion: explicacion.trim(), fuentes: valid } };
}

export function validateVerdict(text: string, claim: string, read: Map<string, ReadPage>): ClaimVerdict | null {
  const checked = checkVerdict(text, claim, read);
  return 'verdict' in checked ? checked.verdict : null;
}

function todayInArgentina(now: Date): string {
  return now.toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' });
}

export type VerifyWorker = (afirmacion: string, signal: AbortSignal, requestId: string) => Promise<ClaimVerdict>;

export function createVerifyWorker(model: VerifyModel, web: WebSearch, options: WorkerOptions = {}): VerifyWorker {
  const audit = options.audit ?? (() => {});
  const now = options.now ?? (() => new Date());

  return async (afirmacion, parentSignal, requestId) => {
    const claim = afirmacion.trim();
    if (claim.length < WORKER_LIMITS.claimMin || claim.length > WORKER_LIMITS.claimMax) throw new Error('invalid_claim');
    const signal = AbortSignal.any([parentSignal, AbortSignal.timeout(WORKER_LIMITS.deadlineMs)]);
    const offered = new Map<string, WebPage>(); // URLs que devolvió web_search en ESTE worker.
    const read = new Map<string, ReadPage>(); // Contenido que vio el modelo, para validar citas.
    let searches = 0;
    let fetches = 0;
    let searched = false; // Sin al menos una búsqueda exitosa no hay veredicto posible.
    const failed = (): ClaimVerdict => ({ afirmacion: claim, veredicto: 'no_verificado', explicacion: FAILED_TEXT, fuentes: [] });
    const remember = (page: WebPage) => {
      const entry = read.get(page.url) ?? { title: page.title, texts: [] };
      if (!entry.title) entry.title = page.title;
      entry.texts.push(page.content);
      read.set(page.url, entry);
    };

    const runTool = async (call: WebToolCall): Promise<{ pages: WebPage[]; error?: string }> => {
      const started = Date.now();
      const tool = call.name === 'web_search' || call.name === 'web_fetch' ? call.name : 'rejected';
      return observeTool(tool, call.input, async setOutcome => {
        const done = (status: ToolOutcome | `error:${WebSearchError['code']}`, result: { pages: WebPage[]; error?: string }) => {
          setOutcome(status.startsWith('error:') ? 'error' : status as ToolOutcome);
          audit({ event: 'tool', requestId, tool, status, durationMs: Date.now() - started });
          return result;
        };
        const input = call.input;
        try {
          if (tool === 'web_search') {
            if (!record(input) || Object.keys(input).some((key) => key !== 'consulta') || typeof input.consulta !== 'string') {
              return done('invalid', { pages: [], error: 'argumentos_invalidos' });
            }
            if (searches >= WORKER_LIMITS.searches) return done('limit', { pages: [], error: 'limite_de_busquedas_alcanzado' });
            searches++;
            if (options.takeSearch && !(await options.takeSearch().catch(() => false))) {
              return done('budget', { pages: [], error: 'presupuesto_de_busquedas_agotado' });
            }
            const pages = await web.search(input.consulta, signal);
            searched = true;
            for (const page of pages) { offered.set(page.url, page); remember(page); }
            return done('ok', { pages });
          }
          if (tool === 'web_fetch') {
            if (!record(input) || Object.keys(input).some((key) => key !== 'url') || typeof input.url !== 'string') {
              return done('invalid', { pages: [], error: 'argumentos_invalidos' });
            }
            const known = offered.get(input.url);
            // Sólo URLs que salieron de un web_search de este mismo worker: el modelo no elige destinos.
            if (!known) {
              invalidCitation();
              return done('rejected', { pages: [], error: 'url_no_devuelta_por_web_search' });
            }
            if (known.complete) return done('cached', { pages: [known] });
            if (fetches >= WORKER_LIMITS.fetches) return done('limit', { pages: [], error: 'limite_de_lecturas_alcanzado' });
            fetches++;
            // /extract también gasta créditos: cuenta contra el mismo tope global.
            if (options.takeSearch && !(await options.takeSearch().catch(() => false))) {
              return done('budget', { pages: [], error: 'presupuesto_de_busquedas_agotado' });
            }
            const page = await web.extract(input.url, signal);
            if (!page) return done('empty', { pages: [], error: 'no_se_pudo_leer_la_pagina' });
            remember(page);
            return done('ok', { pages: [page] });
          }
          return done('rejected', { pages: [], error: 'herramienta_desconocida' });
        } catch (error) {
          signal.throwIfAborted();
          const code = error instanceof WebSearchError ? error.code : 'unavailable';
          return done(`error:${code}`, { pages: [], error: code === 'rate_limited' ? 'busqueda_limitada' : 'busqueda_no_disponible' });
        }
      });
    };

    const messages: WebMessage[] = [{ role: 'user', content: [{ text: JSON.stringify({ afirmacion: claim, fecha_actual: todayInArgentina(now()) }) }] }];
    try {
      let invalid = 0;
      let retried = false;
      for (let round = 0; round < WORKER_LIMITS.modelCalls; round++) {
        signal.throwIfAborted();
        const last = round + 1 === WORKER_LIMITS.modelCalls;
        const roundMessages = last
          ? [...messages.slice(0, -1), { role: 'user' as const, content: [...messages.at(-1)!.content, { text: FINAL_ROUND_NOTE }] }]
          : [...messages];
        const started = Date.now();
        let reply;
        try {
          reply = await bounded(model.converse(roundMessages, signal), signal);
          audit({ event: 'model', requestId, status: 'ok', durationMs: Date.now() - started });
        } catch (error) {
          signal.throwIfAborted();
          const name = error instanceof Error && SAFE_ERRORS.has(error.name) ? error.name : 'Error';
          audit({ event: 'model', requestId, status: 'error', error: name, durationMs: Date.now() - started });
          if (!retried && RETRYABLE.has(name) && !last) {
            retried = true;
            await delay(250, undefined, { signal });
            continue;
          }
          return failed();
        }

        const calls = reply.content.flatMap((block) => 'call' in block ? [block.call] : []);
        if (calls.length) {
          // Sin efectos antes de validar el lote completo.
          if (last || calls.length > WORKER_LIMITS.toolsPerRound ||
              calls.some((call) => !/^[a-zA-Z0-9_-]{1,64}$/.test(call.id)) || new Set(calls.map((call) => call.id)).size !== calls.length) {
            audit({ event: 'result', requestId, status: 'tool_limits' });
            return failed();
          }
          messages.push({ role: 'assistant', content: calls.map((call) => ({ call })) });
          const results: WebMessage['content'] = [];
          for (const call of calls) results.push({ result: { id: call.id, ...(await runTool(call)) } });
          messages.push({ role: 'user', content: results });
          continue;
        }

        const text = reply.content.flatMap((block) => 'text' in block ? [block.text] : []).join('');
        const checked = checkVerdict(text, claim, read);
        if ('reason' in checked) audit({ event: 'validation', requestId, status: 'rejected', error: checked.reason });
        const verdict = 'verdict' in checked ? checked.verdict : null;
        if (verdict) {
          // Si la web no estuvo disponible (tope agotado, Tavily caído) un «sin_evidencia» engañaría:
          // en ese caso la afirmación queda como no verificada, diga lo que diga el modelo.
          if (!searched) {
            audit({ event: 'result', requestId, status: 'no_search' });
            return failed();
          }
          audit({ event: 'result', requestId, status: verdict.veredicto });
          return verdict;
        }
        if (++invalid > 1) break;
        const trimmed = text.trim().slice(0, 8000).trim();
        if (trimmed) messages.push({ role: 'assistant', content: [{ text: trimmed }] }, { role: 'user', content: [{ text: RETRY_NOTE }] });
        else messages[messages.length - 1] = { role: 'user', content: [...messages.at(-1)!.content, { text: RETRY_NOTE }] };
      }
      audit({ event: 'result', requestId, status: 'invalid_output' });
      return failed();
    } catch {
      // Cancelación del pedido (cliente se fue): se propaga. Timeout propio u otro error: «no se pudo verificar».
      if (parentSignal.aborted) throw parentSignal.reason;
      audit({ event: 'result', requestId, status: 'timeout' });
      return failed();
    }
  };
}
