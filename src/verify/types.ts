import type { WebPage } from './web-search.js';

/** Veredictos que puede dar el modelo. */
export const VEREDICTOS = ['verdadero', 'falso', 'enganoso', 'sin_evidencia'] as const;
export type Veredicto = typeof VEREDICTOS[number];

export interface Fuente { url: string; titulo: string; cita: string }

/**
 * Lo único que vuelve del worker al orquestador: estructura, no prosa libre.
 * `no_verificado` lo pone el código (fallo, timeout o salida inválida), nunca el modelo.
 */
export interface ClaimVerdict {
  afirmacion: string;
  veredicto: Veredicto | 'no_verificado';
  explicacion: string;
  fuentes: Fuente[];
}

export interface WebToolCall { id: string; name: string; input: unknown }
export type WebContent =
  | { text: string }
  | { call: WebToolCall }
  | { result: { id: string; pages: WebPage[]; error?: string } };
export interface WebMessage { role: 'user' | 'assistant'; content: WebContent[] }

export interface VerifyModel {
  converse(messages: WebMessage[], signal: AbortSignal): Promise<{ content: WebContent[] }>;
}
