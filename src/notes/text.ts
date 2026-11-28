import { unwrapJson } from '../explore/agent.js';
import { record } from '../explore/http.js';
import { UNSAFE_PROSE } from '../verify/worker.js';

/**
 * Validación determinística del texto de una nota de contexto, en el estilo de `checkVerdict`: el
 * modelo propone, el código decide. Sólo la categoría del rechazo se registra, nunca el texto.
 */
export const NOTE_TEXT_LIMITS = { min: 20, max: 280 } as const;

export type TextRejection = 'not_json' | 'not_object' | 'extra_keys' | 'too_short' | 'too_long' | 'entity' | 'url' | 'email' | 'mention' | 'hashtag' | 'domain' | 'phone';

// El orden importa: `entity` primero para que el reintento diga `(entity)`; `email` antes que
// `mention` y `domain`, porque un mail contiene ambos.
const PATTERNS: ReadonlyArray<readonly [TextRejection, RegExp]> = [
  ['entity', /&(?:[a-z]+|#x?[0-9a-f]+);/i],
  ['url', /\b(?:https?|ftp|file|javascript|data|mailto|tel):|\bwww\.|\]\s*\(/i],
  ['email', /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+\.[\p{L}]{2,}/u],
  ['mention', /(?:^|[^\p{L}\p{N}_])@[\p{L}\p{N}_]/u],
  ['hashtag', /(?:^|[^\p{L}\p{N}_&])#[\p{L}\p{N}_]/u],
  ['domain', UNSAFE_PROSE[2]],
  ['phone', UNSAFE_PROSE[3]],
];

const ABBREVIATION = /\b(?:[A-ZÁÉÍÓÚÑ]{1,2}\.){2,}(?![\p{L}\p{N}-])/gu;

export function checkNoteText(raw: string): { texto: string } | { reason: TextRejection } {
  let value: unknown;
  try {
    value = JSON.parse(unwrapJson(raw));
  } catch {
    return { reason: 'not_json' };
  }
  if (!record(value) || typeof value.texto !== 'string') return { reason: 'not_object' };
  if (Object.keys(value).some((key) => key !== 'texto')) return { reason: 'extra_keys' };
  // Los caracteres de formato (zero-width, bidi) se quitan: no se ven, y no deben contar para el largo ni partir un dominio.
  const texto = value.texto.replace(/\p{Cf}/gu, '').replace(/[\p{Cc}\s]+/gu, ' ').trim();
  if (texto.length < NOTE_TEXT_LIMITS.min) return { reason: 'too_short' };
  if (texto.length > NOTE_TEXT_LIMITS.max) return { reason: 'too_long' };
  // Siglas con puntos (EE.UU., S.A., U.N.L.P.) no son dominios: se neutralizan sólo para el chequeo.
  const checked = texto.replace(ABBREVIATION, (match) => match.replace(/\./g, ''));
  const hit = PATTERNS.find(([, pattern]) => pattern.test(checked));
  return hit ? { reason: hit[0] } : { texto };
}
