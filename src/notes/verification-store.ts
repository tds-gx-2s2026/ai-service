import { randomUUID } from 'node:crypto';
import { ServiceError } from '../explore/types.js';
import { isAllowedUrl } from '../verify/allowlist.js';
import type { ClaimVerdict, Fuente } from '../verify/types.js';
import { decodeHtmlEntities } from './entities.js';

export const STORE_LIMITS = { ttlMs: 30 * 60_000, maxEntries: 1000, maxAttempts: 3 } as const;

export interface NoteClaim { afirmacion: string; veredicto: 'falso' | 'enganoso'; explicacion: string; fuentes: Fuente[] }
export interface StoredVerification { id: string; sub: string; postId: string; claims: NoteClaim[]; createdAt: number }
export interface VerificationStore {
  /** Returns the new id, or undefined if no falso/enganoso claim with an allowed source remains. */
  remember(sub: string, postId: string, afirmaciones: readonly ClaimVerdict[]): string | undefined;
  /** Throws ServiceError(404,'verification_not_found') or ServiceError(409,'draft_already_created') (in flight, used, or 3 attempts spent). Marks the id as drafting and counts one attempt. */
  begin(id: string, sub: string): StoredVerification;
  /** Ends a draft in flight; a no-op unless the entry is drafting. */
  finish(id: string, outcome: 'used' | 'released'): void;
  size(): number;
}

interface Entry extends StoredVerification { state: 'available' | 'drafting' | 'used'; attempts: number }

export function createVerificationStore(options: { now?: () => number; ttlMs?: number; maxEntries?: number; newId?: () => string } = {}): VerificationStore {
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? STORE_LIMITS.ttlMs;
  const maxEntries = options.maxEntries ?? STORE_LIMITS.maxEntries;
  if (!(maxEntries >= 1)) throw new RangeError('maxEntries must be at least 1');
  const newId = options.newId ?? randomUUID;
  const entries = new Map<string, Entry>();

  const isExpired = (e: Entry) => now() - e.createdAt >= ttlMs;
  const sweep = () => { for (const [key, e] of entries) if (isExpired(e)) entries.delete(key); };

  return {
    remember(sub, postId, afirmaciones) {
      const claims: NoteClaim[] = [];
      for (const a of afirmaciones) {
        if (a.veredicto !== 'falso' && a.veredicto !== 'enganoso') continue;
        const fuentes = a.fuentes.filter((f) => isAllowedUrl(f.url))
          .map((f) => ({ url: f.url, titulo: decodeHtmlEntities(f.titulo), cita: decodeHtmlEntities(f.cita) }));
        if (fuentes.length === 0) continue;
        claims.push({ afirmacion: decodeHtmlEntities(a.afirmacion), veredicto: a.veredicto, explicacion: decodeHtmlEntities(a.explicacion), fuentes });
      }
      if (claims.length === 0) return undefined;
      sweep();
      while (entries.size >= maxEntries) entries.delete(entries.keys().next().value as string);
      const id = newId().toLowerCase();
      entries.set(id, { id, sub, postId, claims, createdAt: now(), state: 'available', attempts: 0 });
      return id;
    },
    begin(id, sub) {
      const key = id.toLowerCase();
      const e = entries.get(key);
      if (!e) throw new ServiceError(404, 'verification_not_found');
      if (isExpired(e)) { entries.delete(key); throw new ServiceError(404, 'verification_not_found'); }
      if (e.sub !== sub) throw new ServiceError(404, 'verification_not_found');
      if (e.state !== 'available' || e.attempts >= STORE_LIMITS.maxAttempts) throw new ServiceError(409, 'draft_already_created');
      e.attempts += 1;
      e.state = 'drafting';
      const claims = e.claims.map((c) => ({ ...c, fuentes: c.fuentes.map((f) => ({ ...f })) }));
      return { id: e.id, sub: e.sub, postId: e.postId, claims, createdAt: e.createdAt };
    },
    finish(id, outcome) {
      const e = entries.get(id.toLowerCase());
      // Only the request that began the draft ends it: a stray finish must not reopen a used id.
      if (e?.state === 'drafting') e.state = outcome === 'used' ? 'used' : 'available';
    },
    size: () => entries.size,
  };
}
