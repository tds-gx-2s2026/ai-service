import { observeWorker } from '../observability/assistant.js';
import { setTimeout as delay } from 'node:timers/promises';
import { bounded, unwrapJson } from '../explore/agent.js';
import { record } from '../explore/http.js';
import { ServiceError, type Progress } from '../explore/types.js';
import type { SourcePost, PostSource } from './post-source.js';
import type { ClaimVerdict } from './types.js';
import { WORKER_LIMITS, type VerifyWorker } from './worker.js';

/**
 * Modo Verificar (#285), MVP: extrae hasta 3 afirmaciones y lanza un worker por cada una, en paralelo.
 * El orquestador ve el post con el JWT del usuario pero NO tiene red ni herramientas de escritura;
 * los workers tienen red pero sólo reciben el texto de la afirmación (regla de dos).
 * Sin resumen, caché ni notas de contexto en esta versión.
 */

export const VERIFY_LIMITS = { claims: 3, deadlineMs: 40_000 } as const;

export interface VerifyOutput {
  tipo: 'verificar';
  resumen: null;
  posts: SourcePost[];
  afirmaciones: ClaimVerdict[];
  aviso?: string;
  verificacion_id?: string;
}

export type ClaimExtractor = (input: string, signal: AbortSignal) => Promise<string>;
export interface VerifyAuditEvent { event: 'verify'; requestId: string; status: string; claims?: number; durationMs?: number }

const RETRYABLE = new Set(['ThrottlingException', 'ServiceUnavailableException', 'ModelTimeoutException', 'TimeoutError']);
const AVISOS = {
  protected: 'Este post es de una cuenta protegida: no se verifica su contenido.',
  notFound: 'No se encontró el post o no tenés acceso a él.',
  noClaims: 'No encontré afirmaciones verificables en el texto.',
  extractFailed: 'No se pudo analizar el texto para verificarlo. Probá de nuevo en unos minutos.',
  allFailed: 'No se pudo verificar ninguna afirmación en este momento. Probá de nuevo en unos minutos.',
  someFailed: 'Algunas afirmaciones no se pudieron verificar en este momento.',
  noBudget: 'Se alcanzó el límite diario de verificaciones de UdeSA-X. Probá de nuevo mañana.',
} as const;

/** Valida la salida del extractor: JSON {afirmaciones: string[]} con hasta 3 afirmaciones únicas. */
export function parseClaims(text: string): string[] | null {
  let value: unknown;
  try { value = JSON.parse(unwrapJson(text)); } catch { return null; }
  if (!record(value) || Object.keys(value).some((key) => key !== 'afirmaciones') || !Array.isArray(value.afirmaciones)) return null;
  // Tolerante: descarta elementos inválidos o repetidos y se queda con las primeras 3.
  const claims: string[] = [];
  for (const item of value.afirmaciones) {
    if (typeof item !== 'string') continue;
    const claim = item.trim().replace(/\s+/g, ' ');
    if (claim.length < WORKER_LIMITS.claimMin || claim.length > WORKER_LIMITS.claimMax) continue;
    if (!claims.some((other) => other.toLowerCase() === claim.toLowerCase())) claims.push(claim);
    if (claims.length === VERIFY_LIMITS.claims) break;
  }
  return claims;
}

export function createVerifier(deps: {
  extract: ClaimExtractor;
  worker: VerifyWorker;
  posts: PostSource;
  audit?: (event: VerifyAuditEvent) => void;
  /** Tope global de búsquedas: si ya se agotó, no se gasta en el modelo. */
  canSearch?: () => boolean;
}) {
  const audit = deps.audit ?? (() => {});
  return async (pregunta: string, postId: string | undefined, authorization: string, parentSignal: AbortSignal,
    progress: Progress, requestId: string): Promise<VerifyOutput> => {
    const started = Date.now();
    const signal = AbortSignal.any([parentSignal, AbortSignal.timeout(VERIFY_LIMITS.deadlineMs)]);
    const done = (output: Omit<VerifyOutput, 'tipo' | 'resumen'>, status: string): VerifyOutput => {
      audit({ event: 'verify', requestId, status, claims: output.afirmaciones.length, durationMs: Date.now() - started });
      return { tipo: 'verificar', resumen: null, ...output };
    };

    // 1. El post (si hay): visible para el usuario y de una cuenta pública. Si no, nada sale a la web.
    let post: SourcePost | undefined;
    if (postId) {
      progress({ fase: 'buscando' });
      try {
        post = await bounded(deps.posts.read(postId, authorization, signal), signal);
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof ServiceError && error.code === 'protected_post') return done({ posts: [], afirmaciones: [], aviso: AVISOS.protected }, 'protected_post');
        if (error instanceof ServiceError && error.code === 'post_not_found') return done({ posts: [], afirmaciones: [], aviso: AVISOS.notFound }, 'post_not_found');
        throw error; // 401 (sesión revocada) o post-service caído: lo maneja el endpoint.
      }
    }
    const posts = post ? [post] : [];

    if (deps.canSearch && !deps.canSearch()) return done({ posts, afirmaciones: [], aviso: AVISOS.noBudget }, 'no_budget');

    // 2. Extraer afirmaciones (sin red, sin herramientas). Un reintento ante throttling o salida inválida.
    progress({ fase: 'pensando' });
    const input = JSON.stringify(post ? { post: post.content } : { pregunta });
    let claims: string[] | null = null;
    for (let attempt = 0; attempt < 2 && claims === null; attempt++) {
      try {
        claims = parseClaims(await bounded(deps.extract(input, signal), signal));
      } catch (error) {
        signal.throwIfAborted();
        if (!(error instanceof Error && RETRYABLE.has(error.name))) break;
        await delay(250, undefined, { signal });
      }
    }
    if (claims === null) return done({ posts, afirmaciones: [], aviso: AVISOS.extractFailed }, 'extract_failed');
    if (claims.length === 0) return done({ posts, afirmaciones: [], aviso: AVISOS.noClaims }, 'no_claims');

    // 3. Un worker por afirmación, en paralelo. Un worker que falla no corta a los demás.
    progress({ fase: 'verificando' });
    const settled = await Promise.allSettled(claims.map((claim, i) => observeWorker(claim, () => deps.worker(claim, signal, `${requestId}:${i}`))));
    if (parentSignal.aborted) throw parentSignal.reason;
    const afirmaciones = settled.map((result, i): ClaimVerdict => result.status === 'fulfilled'
      ? result.value
      : { afirmacion: claims[i]!, veredicto: 'no_verificado', explicacion: 'No se pudo verificar esta afirmación.', fuentes: [] });
    progress({ fase: 'finalizando' });
    const failed = afirmaciones.filter((claim) => claim.veredicto === 'no_verificado').length;
    const aviso = failed === afirmaciones.length ? AVISOS.allFailed : failed > 0 ? AVISOS.someFailed : undefined;
    return done({ posts, afirmaciones, ...(aviso ? { aviso } : {}) }, failed === afirmaciones.length ? 'all_failed' : failed ? 'some_failed' : 'ok');
  };
}
