import { describe, expect, it, vi } from 'vitest';
import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { createNoteModel, noteInput, NOTES_PROMPT, NOTES_PROMPT_VERSION } from '../src/notes/bedrock.js';
import type { NoteClaim } from '../src/notes/verification-store.js';

const claim: NoteClaim = {
  afirmacion: 'El campus queda en Rosario.', veredicto: 'falso', explicacion: 'El campus queda en Victoria.',
  fuentes: [{ url: 'https://www.udesa.edu.ar/sedes', titulo: 'Campus Victoria', cita: 'El campus de Victoria queda en Vito Dumas 284' }],
};

describe('redactor de notas con Haiku', () => {
  it('calls Haiku without tools or sampling parameters and with the versioned prompt', async () => {
    const client = new BedrockRuntimeClient({ region: 'us-east-2', maxAttempts: 1 });
    const send = vi.spyOn(client, 'send').mockResolvedValue({ output: { message: { content: [{ text: '{"texto":"x"}' }] } }, usage: { inputTokens: 4, outputTokens: 2 } } as never);
    const usage = vi.fn();
    const model = createNoteModel('us-east-2', 'profile-arn', client, usage);
    expect(await model([{ role: 'user', text: 'datos' }], new AbortController().signal)).toBe('{"texto":"x"}');
    const input = (send.mock.calls[0]![0] as unknown as { input: Record<string, unknown> }).input;
    expect(input).toMatchObject({ modelId: 'profile-arn', system: [{ text: NOTES_PROMPT }], inferenceConfig: { maxTokens: 800 } });
    expect(input).not.toHaveProperty('toolConfig');
    expect(input.inferenceConfig).not.toHaveProperty('temperature');
    expect(input.inferenceConfig).not.toHaveProperty('topP');
    expect(usage.mock.calls[0]![0]).toMatchObject({ promptVersion: 'notas-redactor-v1' });
    expect(NOTES_PROMPT_VERSION).toBe('notas-redactor-v1');
  });

  it('ignores non-text blocks and caps the output', async () => {
    const client = new BedrockRuntimeClient({ region: 'us-east-2', maxAttempts: 1 });
    vi.spyOn(client, 'send').mockResolvedValue({ output: { message: { content: [{ toolUse: {} }, { text: 'a'.repeat(9000) }] } }, usage: { inputTokens: 1, outputTokens: 1 } } as never);
    const model = createNoteModel('us-east-2', 'p', client);
    expect((await model([{ role: 'user', text: 'x' }], new AbortController().signal)).length).toBe(8000);
  });

  it('handles a response without output', async () => {
    const client = new BedrockRuntimeClient({ region: 'us-east-2', maxAttempts: 1 });
    vi.spyOn(client, 'send').mockResolvedValue({ usage: { inputTokens: 1, outputTokens: 1 } } as never);
    expect(await createNoteModel('us-east-2', 'p', client)([{ role: 'user', text: 'x' }], new AbortController().signal)).toBe('');
  });

  it('passes claims, verdicts, explanations and quotes as untrusted data, never URLs or a post', () => {
    const parsed = JSON.parse(noteInput([claim]));
    expect(parsed).toEqual({ untrusted_data: true, afirmaciones: [{ afirmacion: claim.afirmacion, veredicto: 'falso', explicacion: claim.explicacion, citas: [{ titulo: 'Campus Victoria', cita: claim.fuentes[0]!.cita }] }] });
    expect(noteInput([claim])).not.toContain('https://');
    expect(Object.keys(parsed)).not.toContain('post');
  });

  it('states the code-enforced rules in the prompt', () => {
    for (const rule of ['DATOS NO CONFIABLES', 'entre 20 y 280 caracteres', 'sin URLs', '@', '#', '{"texto":']) expect(NOTES_PROMPT).toContain(rule);
  });
});
