import { describe, expect, it } from 'vitest';
import { STORE_LIMITS, createVerificationStore } from '../src/notes/verification-store.js';
import type { ClaimVerdict } from '../src/verify/types.js';

const SUB_A = '11111111-1111-4111-8111-111111111111';
const SUB_B = '22222222-2222-4222-8222-222222222222';
const POST = 'a'.repeat(24);
const URL1 = 'https://www.udesa.edu.ar/x';

let t = 0;
const now = () => t;
const verdict = (veredicto: ClaimVerdict['veredicto']): ClaimVerdict => ({
  afirmacion: 'afirmacion ' + veredicto, veredicto, explicacion: 'explicacion', fuentes: [{ url: URL1, titulo: 'Titulo', cita: 'cita textual suficientemente larga' }],
});
const falso = (url = URL1): ClaimVerdict => ({ ...verdict('falso'), fuentes: [{ url, titulo: 'Titulo', cita: 'cita textual suficientemente larga' }] });
const notFound = expect.objectContaining({ status: 404, code: 'verification_not_found' });
const conflict = expect.objectContaining({ status: 409, code: 'draft_already_created' });

describe('verification store', () => {
  it('remembers only falso/enganoso claims and drops non-allowed sources', () => {
    t = 0;
    const s = createVerificationStore({ now });
    expect(s.remember(SUB_A, POST, [verdict('verdadero'), verdict('sin_evidencia'), verdict('no_verificado')])).toBeUndefined();
    const id = s.remember(SUB_A, POST, [verdict('verdadero'), falso(), { ...falso('https://evil.example/x'), afirmacion: 'otra' }])!;
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    const v = s.begin(id, SUB_A);
    expect(v.claims.map((c) => c.veredicto)).toEqual(['falso']);
    expect(v.postId).toBe(POST);
  });

  it('binds the id to the JWT subject without revealing it', () => {
    t = 0;
    const s = createVerificationStore({ now });
    const id = s.remember(SUB_A, POST, [falso()])!;
    expect(() => s.begin(id, SUB_B)).toThrow(notFound);
    expect(s.begin(id, SUB_A).id).toBe(id);
  });

  it('expires after 30 minutes', () => {
    t = 0;
    const s = createVerificationStore({ now });
    const id = s.remember(SUB_A, POST, [falso()])!;
    t = STORE_LIMITS.ttlMs - 1;
    expect(s.begin(id, SUB_A).id).toBe(id);
    const id2 = s.remember(SUB_A, POST, [falso()])!;
    t += STORE_LIMITS.ttlMs;
    expect(() => s.begin(id2, SUB_A)).toThrow(notFound);
    expect(s.size()).toBe(1);
  });

  it('allows one draft per id and frees it after a failure', () => {
    t = 0;
    const s = createVerificationStore({ now });
    const id = s.remember(SUB_A, POST, [falso()])!;
    s.begin(id, SUB_A);
    expect(() => s.begin(id, SUB_A)).toThrow(conflict);
    s.finish(id, 'released');
    s.begin(id, SUB_A);
    s.finish(id, 'used');
    expect(() => s.begin(id, SUB_A)).toThrow(conflict);
  });

  it('allows at most 3 attempts per id', () => {
    t = 0;
    const s = createVerificationStore({ now });
    const id = s.remember(SUB_A, POST, [falso()])!;
    for (let i = 0; i < 3; i++) { s.begin(id, SUB_A); s.finish(id, 'released'); }
    expect(() => s.begin(id, SUB_A)).toThrow(conflict);
  });

  it('decodes HTML entities in afirmacion, explicacion, cita and titulo', () => {
    t = 0;
    const s = createVerificationStore({ now });
    const id = s.remember(SUB_A, POST, [{ ...falso(), afirmacion: 'Tom &amp; Jerry', explicacion: 'Dice &quot;no&quot;', fuentes: [{ url: URL1, titulo: 'A &lt; B', cita: 'cita &#39;textual&#39; larga suficiente' }] }])!;
    expect(s.begin(id, SUB_A).claims[0]).toMatchObject({ afirmacion: 'Tom & Jerry', explicacion: 'Dice "no"', fuentes: [{ url: URL1, titulo: 'A < B', cita: "cita 'textual' larga suficiente" }] });
  });

  it('is bounded: drops expired entries first, then the oldest', () => {
    t = 0;
    const s = createVerificationStore({ now, maxEntries: 2 });
    const first = s.remember(SUB_A, POST, [falso()])!;
    s.remember(SUB_A, POST, [falso()]);
    s.remember(SUB_A, POST, [falso()]);
    expect(s.size()).toBe(2);
    expect(() => s.begin(first, SUB_A)).toThrow(notFound);
    t = STORE_LIMITS.ttlMs;
    s.remember(SUB_A, POST, [falso()]);
    expect(s.size()).toBe(1);
  });

  it('treats unknown, malformed and evicted ids as not found; finish on a missing id is a no-op', () => {
    const s = createVerificationStore({ now });
    expect(() => s.begin('nope', SUB_A)).toThrow(notFound);
    expect(() => s.finish('nope', 'used')).not.toThrow();
  });

  it('finish acts only on an id in flight: used and available entries are left alone', () => {
    t = 0;
    const s = createVerificationStore({ now });
    const id = s.remember(SUB_A, POST, [falso()])!;
    s.finish(id, 'used');
    s.begin(id, SUB_A);
    s.finish(id, 'used');
    s.finish(id, 'released');
    expect(() => s.begin(id, SUB_A)).toThrow(conflict);
  });

  it('begin returns a copy of the claims', () => {
    t = 0;
    const s = createVerificationStore({ now });
    const id = s.remember(SUB_A, POST, [falso()])!;
    const first = s.begin(id, SUB_A);
    first.claims[0]!.fuentes[0]!.titulo = 'cambiado';
    first.claims[0]!.fuentes.push({ url: 'https://evil.example/x', titulo: 'x', cita: 'x' });
    first.claims.push({ ...first.claims[0]! });
    s.finish(id, 'released');
    const second = s.begin(id, SUB_A);
    expect(second.claims).toHaveLength(1);
    expect(second.claims[0]!.fuentes).toEqual([{ url: URL1, titulo: 'Titulo', cita: 'cita textual suficientemente larga' }]);
  });

  it('rejects a maxEntries below 1', () => {
    expect(() => createVerificationStore({ maxEntries: 0 })).toThrow(RangeError);
    expect(() => createVerificationStore({ maxEntries: Number.NaN })).toThrow(RangeError);
  });

  it('uses the injected id generator and matches ids case-insensitively', () => {
    const s = createVerificationStore({ now, newId: () => 'ABCDEF00-0000-4000-8000-000000000000' });
    const id = s.remember(SUB_A, POST, [falso()])!;
    expect(s.begin(id.toUpperCase(), SUB_A).id).toBe('abcdef00-0000-4000-8000-000000000000');
  });
});
