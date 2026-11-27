import { invalidCitation, observeTool } from '../observability/assistant.js';
import { setTimeout as delay } from 'node:timers/promises';
import { record } from './http.js';
import { TOOL_NAMES } from './post-tools.js';
import { ServiceError, type ExploreOutput, type Message, type Model, type PostEvidence, type PostTools, type Progress, type ToolCall } from './types.js';

export const LIMITS = { modelCalls: 4, toolsPerRound: 3, deadlineMs: 45_000 } as const;
export interface AuditEvent { event: string; requestId: string; tool?: string; status?: string; error?: string; durationMs?: number }
export type Audit = (event: AuditEvent) => void;
const FINAL_ROUND_NOTE = 'Última ronda disponible: no llames más herramientas. Respondé únicamente con la salida final en JSON {"resumen":"texto con citas [post:ID]","citas":["ID"]} (sólo IDs recuperados y marcadores [post:ID], sin URLs) o {} si no hay evidencia suficiente.';
const RETRY_NOTE = 'Salida inválida. Reintentá una sola vez con JSON {resumen,citas}; sólo IDs recuperados y marcadores [post:ID], sin URLs.';

// Also bound injected/misbehaving transports which fail to honor AbortSignal.
export async function bounded<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  void work.catch(() => {});
  if (signal.aborted) signal.throwIfAborted();
  let abort: () => void = () => {};
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    })]);
  } finally { signal.removeEventListener('abort', abort); }
}
export function unwrapJson(text: string): string {
  return text.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i, '$1').trim();
}
export function validateAnswer(text: string, evidence: Map<string, PostEvidence>): ExploreOutput | null {
  try {
    const value: unknown = JSON.parse(unwrapJson(text));
    if (!record(value)) return null;
    const { resumen, citas } = value;
    const ids: unknown[] = Array.isArray(citas) ? citas : [];
    const markers = typeof resumen === 'string' ? [...resumen.matchAll(/\[post:([^\]]+)\]/g)].map(m => m[1]!) : [];
    const external = typeof resumen === 'string' && (/\]\(/.test(resumen) || /\b(?:https?|ftp|file|javascript|data|mailto):|\bwww\.|\]\s*\(/i.test(resumen.replace(/\[post:[a-f0-9]{24}\]/gi, '')));
    if (external || ids.length > 20 || ids.some(id => typeof id !== 'string' || !evidence.has(id) || !markers.includes(id)) ||
        markers.some(id => !ids.includes(id))) {
      invalidCitation();
      return null;
    }
    if (Object.keys(value).some(key => !['resumen', 'citas'].includes(key)) ||
        typeof resumen !== 'string' || !resumen.length || resumen.length > 4000 || !ids.length || !markers.length) return null;
    return { tipo: 'explorar', resumen, posts: [...new Set(ids)].map(id => evidence.get(id as string)!), afirmaciones: [] };
  } catch { return null; }
}
const SAFE_MODEL_ERRORS = new Set([
  'ThrottlingException',
  'AccessDeniedException',
  'ValidationException',
  'ResourceNotFoundException',
  'ConflictException',
  'ServiceUnavailableException',
  'ModelTimeoutException',
  'ModelNotReadyException',
  'ModelErrorException',
  'InternalServerException',
  'ServiceQuotaExceededException',
  'TimeoutError',
  'AbortError',
]);

function retryable(error: unknown): boolean {
  return error instanceof Error && ['ThrottlingException', 'ServiceUnavailableException', 'ModelTimeoutException', 'TimeoutError'].includes(error.name);
}

export function createExplorer(model: Model, tools: PostTools, audit: Audit = () => {}) {
  return async (question: string, postId: string | undefined, authorization: string, parentSignal: AbortSignal,
    progress: Progress, requestId: string): Promise<ExploreOutput> => {
    const signal = AbortSignal.any([parentSignal, AbortSignal.timeout(LIMITS.deadlineMs)]);
    const evidence = new Map<string, PostEvidence>(); // Never shared across requests/users.
    const fallback = (aviso: string): ExploreOutput => ({ tipo: 'explorar', resumen: null, posts: [...evidence.values()].slice(0, 20), afirmaciones: [], aviso });
    let contextChars = 0;
    const runTool = async (call: ToolCall): Promise<{ posts: PostEvidence[]; known: string[] }> => {
      signal.throwIfAborted();
      const started = Date.now();
      const safeTool = TOOL_NAMES.includes(call.name as typeof TOOL_NAMES[number]) ? call.name : 'rejected';
      return observeTool(safeTool, call.input, async () => {
        progress({ fase: 'herramienta', ...(safeTool !== 'rejected' ? { herramienta: safeTool as typeof TOOL_NAMES[number] } : {}) });
        try {
          const found = await bounded(tools.execute(call, authorization, signal), signal);
          const posts: PostEvidence[] = [];
          const known: string[] = []; // Already retrieved: tell the model by ID without resending or recounting content.
          for (const post of found.slice(0, 20)) {
            if (evidence.has(post.id)) { if (!known.includes(post.id)) known.push(post.id); continue; }
            if (contextChars >= 40_000 || evidence.size >= 40) continue;
            const kept = { ...post, content: post.content.slice(0, Math.min(2000, 40_000 - contextChars)) };
            contextChars += kept.content.length;
            evidence.set(kept.id, kept); posts.push(kept);
          }
          audit({ event: 'tool', requestId, tool: safeTool, status: 'ok', durationMs: Date.now() - started });
          return { posts, known };
        } catch (error) {
          audit({ event: 'tool', requestId, tool: safeTool, status: 'error', durationMs: Date.now() - started });
          throw error;
        }
      });
    };
    const messages: Message[] = [{ role: 'user', content: [{ text: JSON.stringify({ pregunta: question, post_id: postId ?? null }) }] }];
    try {
      // Always collect a semantic fallback before asking the model to summarize.
      const initial: ToolCall = { id: 'initial-search', name: 'buscar_posts_semanticos', input: { q: question.slice(0, 200) } };
      try {
        const { posts } = await runTool(initial);
        messages.push({ role: 'assistant', content: [{ call: initial }] }, { role: 'user', content: [{ result: { id: initial.id, posts } }] });
      } catch (error) {
        if (error instanceof ServiceError && error.status === 401) throw error;
        messages[0]!.content.push({ text: 'La búsqueda semántica no estuvo disponible. Podés intentar búsqueda textual; no inventes resultados.' });
      }
      let invalid = 0;
      let retried = false;
      for (let round = 0; round < LIMITS.modelCalls; round++) {
        signal.throwIfAborted();
        progress({ fase: 'pensando' });
        const roundMessages = round + 1 === LIMITS.modelCalls
          ? [...messages.slice(0, -1), { role: 'user' as const, content: [...messages.at(-1)!.content, { text: FINAL_ROUND_NOTE }] }]
          : messages;
        const started = Date.now();
        let reply;
        try { reply = await bounded(model.converse(roundMessages, signal), signal); }
        catch (error) {
          signal.throwIfAborted();
          if (!retried && retryable(error) && round + 1 < LIMITS.modelCalls) {
            retried = true;
            await delay(250, undefined, { signal });
            continue;
          }
          const safeError = error instanceof Error && SAFE_MODEL_ERRORS.has(error.name) ? error.name : 'Error';
          audit({ event: 'model', requestId, status: 'error', error: safeError, durationMs: Date.now() - started });
          return fallback('No se pudo generar el resumen. Se muestran los posts recuperados.');
        }
        const calls = reply.content.flatMap((block) => 'call' in block ? [block.call] : []);
        if (calls.length) {
          if (round + 1 === LIMITS.modelCalls) return fallback('Se alcanzó el límite de rondas del agente.');
          // No side effects before validating the complete tool batch.
          if (calls.length > LIMITS.toolsPerRound || calls.some((call) => !/^[a-zA-Z0-9_-]{1,64}$/.test(call.id)) ||
              new Set(calls.map((call) => call.id)).size !== calls.length) {
            return fallback('El agente superó los límites de herramientas.');
          }
          messages.push({ role: 'assistant', content: calls.map((call) => ({ call })) });
          const results: Message['content'] = [];
          for (const call of calls) {
            try {
              const { posts, known } = await runTool(call);
              results.push({ result: { id: call.id, posts, ...(known.length ? { known } : {}) } });
            }
            catch (error) {
              if (error instanceof ServiceError && error.status === 401) throw error;
              signal.throwIfAborted();
              results.push({ result: { id: call.id, posts: [], error: 'tool_unavailable_or_invalid' } });
            }
          }
          messages.push({ role: 'user', content: results });
          continue;
        }
        const text = reply.content.flatMap((block) => 'text' in block ? [block.text] : []).join('');
        if (/^\{\s*\}$/.test(unwrapJson(text))) return fallback('No se encontró evidencia suficiente para generar un resumen.');
        const answer = validateAnswer(text, evidence);
        if (answer) { progress({ fase: 'finalizando' }); return answer; }
        if (++invalid > 1) return fallback('Se descartó el resumen porque sus citas o formato no eran válidos.');
        const trimmed = text.trim().slice(0, 8000).trim();
        if (trimmed) {
          messages.push({ role: 'assistant', content: [{ text: trimmed }] }, { role: 'user', content: [{ text: RETRY_NOTE }] });
        } else {
          // Bedrock rechaza bloques de texto vacíos o de solo espacios; si queda vacío no se envía ese bloque.
          const last = messages.at(-1)!;
          messages[messages.length - 1] = { role: 'user', content: [...last.content, { text: RETRY_NOTE }] };
        }
      }
      return fallback('Se alcanzó el límite de rondas del agente.');
    } catch (error) {
      if (parentSignal.aborted && parentSignal.reason?.name !== 'TimeoutError') throw parentSignal.reason;
      if (error instanceof ServiceError && error.status === 401) throw error;
      return fallback('Se agotó el tiempo de consulta. Se muestran los posts recuperados.');
    }
  };
}
