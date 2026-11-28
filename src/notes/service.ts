import { bounded } from '../explore/agent.js';
import { ServiceError } from '../explore/types.js';
import { SAFE_ERRORS } from '../verify/worker.js';
import { NOTES_PROMPT_VERSION, noteInput, type NoteModel, type NoteTurn } from './bedrock.js';
import type { PostDrafts } from './post-drafts.js';
import { checkNoteText, NOTE_TEXT_LIMITS, type TextRejection } from './text.js';
import type { NoteClaim, VerificationStore } from './verification-store.js';

/**
 * Redacta una nota de contexto a partir de una verificación guardada. El modelo sólo propone el
 * texto; el código lo valida y elige las fuentes. Los eventos de auditoría llevan sólo metadatos.
 */

export const NOTE_LIMITS = { modelCalls: 2, deadlineMs: 25_000, sourcesMax: 3, titleMax: 200 } as const;

export interface NoteSource { url: string; titulo: string }
export interface NoteDraft { draft_id: string; post_id: string; texto: string; fuentes: NoteSource[]; expira_en: string }
export interface NoteAuditEvent { event: 'note'; requestId: string; status: 'ok' | 'model_error' | 'rejected' | 'draft_failed' | 'post_error'; error?: string; durationMs?: number }
export type NoteService = (verificacionId: string, sub: string, authorization: string, signal: AbortSignal, requestId: string) => Promise<NoteDraft>;

const RETRY_NOTE = (reason: TextRejection) => `Texto inválido (${reason}). Reescribilo una sola vez: SÓLO JSON {"texto":"..."} de 20 a 280 caracteres, sin URLs, dominios, mails, teléfonos, menciones con @ ni hashtags con #.`;
const UNSAFE_TITLE: ReadonlySet<TextRejection> = new Set(['entity', 'url', 'email', 'mention', 'hashtag', 'domain', 'phone']);
// Ids that post-service says can never get a draft: retrying would only spend attempts.
const CONSUMES: ReadonlySet<string> = new Set(['verification_not_found', 'private_account']);

const errorName = (error: unknown) => error instanceof Error && SAFE_ERRORS.has(error.name) ? error.name : 'Error';

function safeTitle(titulo: string, url: string): string {
  const title = [...titulo.replace(/\p{Cf}/gu, '').replace(/\s+/g, ' ').trim()].slice(0, NOTE_LIMITS.titleMax).join('');
  // Same definition of "unsafe" as the note text. The filler is a separate word, so it neither
  // joins a domain or phone nor hides one, and it keeps a short title from failing as too_short.
  const checked = checkNoteText(JSON.stringify({ texto: `${title} ${'x'.repeat(NOTE_TEXT_LIMITS.min)}` }));
  if (title && !('reason' in checked && UNSAFE_TITLE.has(checked.reason))) return title;
  return new URL(url).hostname.slice(0, NOTE_LIMITS.titleMax);
}

/** Sources of the falso/enganoso claims, chosen by code: deduplicated by URL, in order, never the cita. */
export function selectSources(claims: readonly NoteClaim[]): NoteSource[] {
  const sources: NoteSource[] = [];
  const seen = new Set<string>();
  const take = (fuente: NoteClaim['fuentes'][number]) => {
    if (sources.length >= NOTE_LIMITS.sourcesMax || seen.has(fuente.url)) return;
    seen.add(fuente.url);
    sources.push({ url: fuente.url, titulo: safeTitle(fuente.titulo, fuente.url) });
  };
  // Round-robin: first source of every claim, then the rest in order.
  for (const claim of claims) if (claim.fuentes[0]) take(claim.fuentes[0]);
  for (const claim of claims) for (const fuente of claim.fuentes.slice(1)) take(fuente);
  return sources;
}

export function createNoteService(deps: { store: VerificationStore; model: NoteModel; drafts: PostDrafts; audit?: (e: NoteAuditEvent) => void }): NoteService {
  const audit = deps.audit ?? (() => {});

  return async (id, sub, authorization, parent, requestId) => {
    // Outside the try: a request whose begin failed never ends someone else's draft.
    const verification = deps.store.begin(id, sub);
    const started = Date.now();
    const signal = AbortSignal.any([parent, AbortSignal.timeout(NOTE_LIMITS.deadlineMs)]);
    let outcome: 'used' | 'released' = 'released';
    let posting = false;
    try {
      const turns: NoteTurn[] = [{ role: 'user', text: noteInput(verification.claims) }];
      let texto: string | undefined;
      for (let call = 0; call < NOTE_LIMITS.modelCalls && texto === undefined; call++) {
        const callStarted = Date.now();
        let raw: string;
        try {
          raw = await bounded(deps.model([...turns], signal), signal);
        } catch (error) {
          if (parent.aborted) throw parent.reason;
          audit({ event: 'note', requestId, status: 'model_error', error: errorName(error), durationMs: Date.now() - callStarted });
          if (signal.aborted) break;
          continue;
        }
        const checked = checkNoteText(raw);
        if ('texto' in checked) { texto = checked.texto; break; }
        audit({ event: 'note', requestId, status: 'rejected', error: checked.reason, durationMs: Date.now() - callStarted });
        const trimmed = raw.trim().slice(0, 8000);
        if (trimmed) turns.push({ role: 'assistant', text: trimmed }, { role: 'user', text: RETRY_NOTE(checked.reason) });
        else turns[turns.length - 1] = { role: 'user', text: `${turns.at(-1)!.text}\n\n${RETRY_NOTE(checked.reason)}` };
      }
      if (texto === undefined) {
        audit({ event: 'note', requestId, status: 'draft_failed', durationMs: Date.now() - started });
        throw new ServiceError(502, 'draft_failed');
      }

      posting = true;
      const sources = selectSources(verification.claims).map((s) => ({ url: s.url, title: s.titulo }));
      const created = await bounded(deps.drafts.create(verification.postId, authorization,
        { text: texto, sources, promptVersion: NOTES_PROMPT_VERSION }, signal), signal);
      outcome = 'used';
      audit({ event: 'note', requestId, status: 'ok', durationMs: Date.now() - started });
      // post_id is post-service's: a repost resolves to the original post.
      return {
        draft_id: created.id, post_id: created.postId, texto: created.text,
        fuentes: created.sources.map((s) => ({ url: s.url, titulo: s.title })), expira_en: created.expiresAt,
      };
    } catch (error) {
      if (parent.aborted) throw parent.reason;
      if (posting) {
        const code = error instanceof ServiceError ? error.code : errorName(error);
        if (CONSUMES.has(code)) outcome = 'used';
        audit({ event: 'note', requestId, status: 'post_error', error: code, durationMs: Date.now() - started });
      }
      throw error;
    } finally {
      deps.store.finish(verification.id, outcome);
    }
  };
}
