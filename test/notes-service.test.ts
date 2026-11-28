import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ServiceError } from '../src/explore/types.js';
import { noteInput, type NoteModel } from '../src/notes/bedrock.js';
import type { DraftRequest, PostDrafts } from '../src/notes/post-drafts.js';
import { createNoteService, selectSources, type NoteAuditEvent, type NoteService } from '../src/notes/service.js';
import { createVerificationStore, type NoteClaim, type VerificationStore } from '../src/notes/verification-store.js';
import type { ClaimVerdict } from '../src/verify/types.js';

const SUB = '11111111-1111-4111-8111-111111111111';
const POST = 'a'.repeat(24);
const URL1 = 'https://www.udesa.edu.ar/sedes';
const EXPIRES = '2026-11-27T12:30:00.000Z';
const CITA = 'El campus de Victoria queda en Vito Dumas 284';
const TEXTO = 'El Campus Victoria queda en Vito Dumas 284, no en Libertador 1200.';
const good = JSON.stringify({ texto: TEXTO });
const bad = '{"texto":"Ver https://udesa.edu.ar ya mismo"}';
const verdict: ClaimVerdict = {
  afirmacion: 'El Campus Victoria queda en Libertador 1200.', veredicto: 'falso', explicacion: 'Queda en Vito Dumas 284.',
  fuentes: [{ url: URL1, titulo: 'Campus Victoria', cita: CITA }],
};
const failed = expect.objectContaining({ status: 502, code: 'draft_failed' });
const conflict = expect.objectContaining({ status: 409, code: 'draft_already_created' });
const named = (name: string) => Object.assign(new Error('detalle interno'), { name });
const signal = () => new AbortController().signal;

let store: VerificationStore;
let model: ReturnType<typeof vi.fn<NoteModel>>;
let drafts: { create: ReturnType<typeof vi.fn<PostDrafts['create']>> };
let audit: ReturnType<typeof vi.fn<(e: NoteAuditEvent) => void>>;
let service: NoteService;
let id: string;
let claims: NoteClaim[];

beforeEach(() => {
  store = createVerificationStore();
  model = vi.fn<NoteModel>().mockResolvedValue(good);
  drafts = {
    create: vi.fn<PostDrafts['create']>(async (postId: string, _auth: string, body: DraftRequest) => ({
      id: 'b'.repeat(24), postId, text: body.text, sources: body.sources, expiresAt: EXPIRES,
    })),
  };
  audit = vi.fn();
  service = createNoteService({ store, model, drafts, audit });
  id = store.remember(SUB, POST, [verdict])!;
  claims = store.begin(id, SUB).claims;
  store.finish(id, 'released');
});

// Fresh store so the attempt spent on reading `claims` above doesn't count.
const fresh = () => {
  store = createVerificationStore();
  service = createNoteService({ store, model, drafts, audit });
  id = store.remember(SUB, POST, [verdict])!;
};

describe('note service', () => {
  it('returns post_id from post-service, not the verified id', async () => {
    drafts.create.mockImplementationOnce(async (_postId, _auth, body) => ({ id: 'b'.repeat(24), postId: 'c'.repeat(24), text: body.text, sources: body.sources, expiresAt: EXPIRES }));
    const draft = await service(id, SUB, 'Bearer user', signal(), 'req1');
    expect(draft.post_id).toBe('c'.repeat(24));
  });

  it('drafts from the stored verification and returns the contract shape', async () => {
    const draft = await service(id, SUB, 'Bearer user', signal(), 'req1');
    expect(draft).toEqual({ draft_id: 'b'.repeat(24), post_id: POST, texto: TEXTO, fuentes: [{ url: URL1, titulo: 'Campus Victoria' }], expira_en: EXPIRES });
    expect(drafts.create).toHaveBeenCalledWith(POST, 'Bearer user', { text: draft.texto, sources: [{ url: URL1, title: 'Campus Victoria' }], promptVersion: 'notas-redactor-v1' }, expect.any(AbortSignal));
    expect(model.mock.calls[0]![0]).toEqual([{ role: 'user', text: noteInput(claims) }]);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ event: 'note', requestId: 'req1', status: 'ok' }));
    await expect(service(id, SUB, 'Bearer user', signal(), 'req2')).rejects.toMatchObject({ status: 409, code: 'draft_already_created' });
  });

  it('propagates store errors without drafting', async () => {
    await expect(service('nope', SUB, 'Bearer user', signal(), 'r')).rejects.toMatchObject({ status: 404, code: 'verification_not_found' });
    expect(model).not.toHaveBeenCalled();
  });

  it('works without an audit sink', async () => {
    const quiet = createNoteService({ store, model, drafts });
    expect((await quiet(id, SUB, 'Bearer user', signal(), 'r')).texto).toBe(TEXTO);
  });

  it('retries once with the rejection reason, then fails with 502 and keeps the id usable', async () => {
    model.mockResolvedValueOnce(bad).mockResolvedValueOnce(good);
    await service(id, SUB, 'Bearer user', signal(), 'r');
    expect(model).toHaveBeenCalledTimes(2);
    expect(model.mock.calls[1]![0].slice(1)).toEqual([{ role: 'assistant', text: bad }, { role: 'user', text: expect.stringContaining('(url)') }]);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ status: 'rejected', error: 'url' }));

    fresh();
    model.mockReset().mockResolvedValue(bad);
    await expect(service(id, SUB, 'Bearer user', signal(), 'r')).rejects.toEqual(failed);
    expect(drafts.create).toHaveBeenCalledTimes(1); // only the first scenario's
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ status: 'draft_failed' }));
    model.mockReset().mockResolvedValue(good);
    expect((await service(id, SUB, 'Bearer user', signal(), 'r')).texto).toBe(TEXTO);
  });

  it('appends the retry note to the last user turn when the output is empty', async () => {
    model.mockResolvedValueOnce('  ').mockResolvedValueOnce(good);
    await service(id, SUB, 'Bearer user', signal(), 'r');
    const turns = model.mock.calls[1]![0];
    expect(turns).toHaveLength(1);
    expect(turns[0]).toEqual({ role: 'user', text: expect.stringContaining('(not_json)') });
    expect(turns[0]!.text.startsWith(noteInput(claims))).toBe(true);
  });

  it('counts a model error as one of the two calls', async () => {
    model.mockRejectedValueOnce(named('ThrottlingException')).mockResolvedValueOnce(good);
    expect((await service(id, SUB, 'Bearer user', signal(), 'r')).texto).toBe(TEXTO);
    expect(model.mock.calls[1]![0]).toEqual([{ role: 'user', text: noteInput(claims) }]);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ status: 'model_error', error: 'ThrottlingException' }));

    fresh();
    model.mockReset().mockRejectedValueOnce(named('ThrottlingException')).mockRejectedValueOnce(named('CustomLeakyError'));
    await expect(service(id, SUB, 'Bearer user', signal(), 'r')).rejects.toEqual(failed);
    expect(model).toHaveBeenCalledTimes(2);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ status: 'model_error', error: 'Error' }));
    expect(JSON.stringify(audit.mock.calls)).not.toContain('detalle interno');
  });

  it('concurrent requests for one id produce one draft', async () => {
    let resolve!: (raw: string) => void;
    model.mockReset().mockReturnValueOnce(new Promise((r) => { resolve = r; }));
    const first = service(id, SUB, 'Bearer user', signal(), 'r1');
    await expect(service(id, SUB, 'Bearer user', signal(), 'r2')).rejects.toEqual(conflict);
    // The rejected request must not have ended the first one's draft.
    await expect(service(id, SUB, 'Bearer user', signal(), 'r3')).rejects.toEqual(conflict);
    resolve(good);
    expect((await first).texto).toBe(TEXTO);
    expect(model).toHaveBeenCalledTimes(1);
    expect(drafts.create).toHaveBeenCalledTimes(1);
  });

  it('an aborted draft releases the verification', async () => {
    model.mockReset().mockReturnValueOnce(new Promise(() => {})).mockResolvedValue(good);
    const controller = new AbortController();
    const pending = service(id, SUB, 'Bearer user', controller.signal, 'r');
    const reason = new Error('client gone');
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect((await service(id, SUB, 'Bearer user', signal(), 'r')).texto).toBe(TEXTO);
  });

  it('an abort while creating the draft releases the verification', async () => {
    const controller = new AbortController();
    const reason = new Error('client gone');
    drafts.create.mockImplementationOnce(async () => { controller.abort(reason); throw new ServiceError(503, 'post_unavailable'); });
    await expect(service(id, SUB, 'Bearer user', controller.signal, 'r')).rejects.toBe(reason);
    expect((await service(id, SUB, 'Bearer user', signal(), 'r')).texto).toBe(TEXTO);
  });

  it('fails with 502 when the 25 s deadline passes while drafting', async () => {
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal);
    model.mockReset().mockReturnValueOnce(new Promise(() => {})).mockResolvedValue(good);
    const pending = service(id, SUB, 'Bearer user', signal(), 'r');
    expect(timeout).toHaveBeenCalledWith(25_000);
    timeout.mockRestore();
    deadline.abort(new DOMException('deadline', 'TimeoutError'));
    await expect(pending).rejects.toEqual(failed);
    expect(model).toHaveBeenCalledTimes(1);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ status: 'model_error', error: 'TimeoutError' }));
    expect((await service(id, SUB, 'Bearer user', signal(), 'r')).texto).toBe(TEXTO);
  });

  it('consumes the id when the post is gone or the account is private, and releases it on other post errors', async () => {
    for (const code of ['verification_not_found', 'private_account'] as const) {
      fresh();
      const status = code === 'private_account' ? 403 : 404;
      drafts.create.mockRejectedValueOnce(new ServiceError(status, code));
      await expect(service(id, SUB, 'Bearer user', signal(), 'r')).rejects.toMatchObject({ status, code });
      await expect(service(id, SUB, 'Bearer user', signal(), 'r')).rejects.toEqual(conflict);
      expect(audit).toHaveBeenCalledWith(expect.objectContaining({ status: 'post_error', error: code }));
    }
    for (const error of [new ServiceError(503, 'post_unavailable'), new ServiceError(404, 'notes_disabled'), new ServiceError(502, 'draft_failed')]) {
      fresh();
      drafts.create.mockRejectedValueOnce(error);
      await expect(service(id, SUB, 'Bearer user', signal(), 'r')).rejects.toBe(error);
      expect((await service(id, SUB, 'Bearer user', signal(), 'r')).texto).toBe(TEXTO);
    }
    fresh();
    drafts.create.mockRejectedValueOnce(new TypeError('boom'));
    await expect(service(id, SUB, 'Bearer user', signal(), 'r')).rejects.toBeInstanceOf(TypeError);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ status: 'post_error', error: 'Error' }));
    expect((await service(id, SUB, 'Bearer user', signal(), 'r')).texto).toBe(TEXTO);
  });

  it('stops after 3 attempts per id', async () => {
    fresh();
    model.mockReset().mockResolvedValue(bad);
    for (let i = 0; i < 3; i++) await expect(service(id, SUB, 'Bearer user', signal(), 'r')).rejects.toEqual(failed);
    await expect(service(id, SUB, 'Bearer user', signal(), 'r')).rejects.toEqual(conflict);
    expect(model).toHaveBeenCalledTimes(6);
  });

  it('never puts the cita, the JWT or note text in audit events', async () => {
    model.mockResolvedValueOnce(bad).mockResolvedValueOnce(good);
    await service(id, SUB, 'Bearer secret.jwt', signal(), 'r');
    const logged = JSON.stringify(audit.mock.calls);
    expect(logged).not.toContain('Bearer');
    expect(logged).not.toContain(CITA);
    expect(logged).not.toContain(TEXTO);
    expect(logged).not.toContain('udesa.edu.ar');
  });
});

describe('selectSources', () => {
  const U = (n: number) => `https://www.udesa.edu.ar/${n}`;
  const claimWith = (...ns: number[]): NoteClaim => ({
    afirmacion: 'a', veredicto: 'falso', explicacion: 'e', fuentes: ns.map((n) => ({ url: U(n), titulo: `T${n}`, cita: `cita ${n}` })),
  });
  const titled = (titulo: string, url = URL1) => selectSources([{ ...claimWith(), fuentes: [{ url, titulo, cita: 'c' }] }])[0]!.titulo;

  it('selectSources dedups by URL across claims, keeps order, caps at 3 and drops the cita', () => {
    expect(selectSources([claimWith(1, 2), claimWith(2, 3), claimWith(4, 5)])).toEqual([{ url: U(1), titulo: 'T1' }, { url: U(2), titulo: 'T2' }, { url: U(4), titulo: 'T4' }]);
  });

  it('selectSources takes the first source of each claim before filling up', () => {
    expect(selectSources([claimWith(1, 2, 3), claimWith(4)]).map((s) => s.url)).toEqual([U(1), U(4), U(2)]);
    expect(selectSources([claimWith(1, 2), claimWith(1, 3)]).map((s) => s.url)).toEqual([U(1), U(2), U(3)]);
  });

  it('selectSources strips format characters, cuts by code points and rejects leftover entities in titles', () => {
    expect(titled('\u200B\u200C\u2060')).toBe('www.udesa.edu.ar');
    expect(titled('Hola\u200B mundo')).toBe('Hola mundo');
    expect(titled('Campus &eacute;pico')).toBe('www.udesa.edu.ar');
    expect(titled('Tom &amp; Jerry')).toBe('www.udesa.edu.ar');
    expect(titled('😀'.repeat(300))).toBe('😀'.repeat(200));
  });

  it('selectSources sanitizes titles', () => {
    expect(titled('')).toBe('www.udesa.edu.ar');
    expect(titled('Visitá spam.com')).toBe('www.udesa.edu.ar');
    expect(titled('Hola @cuenta')).toBe('www.udesa.edu.ar');
    expect(titled('#tag nota')).toBe('www.udesa.edu.ar');
    expect(titled('a.co')).toBe('www.udesa.edu.ar');
    expect(titled('11 4321 5678')).toBe('www.udesa.edu.ar');
    expect(titled('x'.repeat(300))).toBe('x'.repeat(200));
    expect(titled('  Campus   Victoria ')).toBe('Campus Victoria');
    expect(titled('Sedes')).toBe('Sedes');
    const long = `https://${'a'.repeat(250)}.udesa.edu.ar/x`;
    expect(titled('', long)).toBe(new URL(long).hostname.slice(0, 200));
    expect(titled('', long)).toHaveLength(200);
  });
});
