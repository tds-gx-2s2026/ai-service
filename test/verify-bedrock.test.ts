import { describe, expect, it, vi } from 'vitest';
import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { createVerifyBedrockModel, EXTRACTOR_PROMPT, EXTRACTOR_PROMPT_VERSION, fromBedrock, SYSTEM_PROMPT, TOOLS, toBedrock } from '../src/verify/bedrock.js';

describe('adaptador Bedrock del worker de verificación', () => {
  it('el extractor lee la pregunta o el post, nunca ambos', () => {
    expect(EXTRACTOR_PROMPT_VERSION).toBe('verificar-extractor-v2');
    expect(EXTRACTOR_PROMPT).toContain('o con "post"');
  });

  it('expone sólo web_search y web_fetch y marca el contenido web como no confiable', () => {
    expect(TOOLS.map((tool) => tool.toolSpec?.name)).toEqual(['web_search', 'web_fetch']);
    expect(SYSTEM_PROMPT).toContain('DATOS NO CONFIABLES');
    // Los límites de la cita que valida el worker tienen que estar en el prompt.
    expect(SYSTEM_PROMPT).toContain('entre 20 y 300 caracteres');
    const page = { url: 'https://www.udesa.edu.ar/sedes', title: 'Sedes', content: 'Vito Dumas 284', complete: true };
    const messages = toBedrock([
      { role: 'user', content: [{ text: 'afirmación' }] },
      { role: 'assistant', content: [{ call: { id: 'c1', name: 'web_search', input: { consulta: 'sedes' } } }] },
      { role: 'user', content: [{ result: { id: 'c1', pages: [page] } }, { result: { id: 'c2', pages: [], error: 'busqueda_no_disponible' } }] },
    ]);
    expect(messages[1]!.content[0]).toHaveProperty('toolUse.name', 'web_search');
    expect(messages[2]!.content[0]).toHaveProperty('toolResult.content.0.json', {
      untrusted_data: true, paginas: [{ url: page.url, titulo: 'Sedes', contenido: 'Vito Dumas 284', completo: true }],
    });
    expect(messages[2]!.content[1]).toHaveProperty('toolResult.status', 'error');
    expect(messages[2]!.content[1]).toHaveProperty('toolResult.content.0.json.error', 'busqueda_no_disponible');
  });

  it('descarta bloques malformados del modelo', () => {
    expect(fromBedrock([{ text: 'hola' }, { toolUse: { toolUseId: 'c1', name: 'web_search', input: { consulta: 'x' } } }, { toolUse: { toolUseId: 'c2', name: 'web_fetch', input: null } }])).toEqual([
      { text: 'hola' }, { call: { id: 'c1', name: 'web_search', input: { consulta: 'x' } } },
    ]);
  });

  it('usa el perfil configurado, sin parámetros de sampling, y emite sólo métricas numéricas', async () => {
    const client = new BedrockRuntimeClient({ region: 'us-east-2', maxAttempts: 1 });
    const send = vi.spyOn(client, 'send').mockResolvedValue({ output: { message: { content: [{ text: '{}' }] } }, usage: { inputTokens: 5, outputTokens: 6 } });
    const metrics = vi.fn();
    const model = createVerifyBedrockModel('us-east-2', 'profile-arn', client, metrics);
    expect(await model.converse([{ role: 'user', content: [{ text: 'afirmación-secreta' }] }], new AbortController().signal)).toEqual({ content: [{ text: '{}' }] });
    const input = send.mock.calls[0]![0].input as Record<string, unknown>;
    expect(input).toMatchObject({ modelId: 'profile-arn', inferenceConfig: { maxTokens: 1200 }, system: [{ text: SYSTEM_PROMPT }] });
    expect(input.inferenceConfig).not.toHaveProperty('temperature');
    expect(metrics.mock.calls[0]![0]).toMatchObject({ inputTokens: 5, outputTokens: 6, promptVersion: 'verificar-worker-v2' });
    expect(JSON.stringify(metrics.mock.calls)).not.toContain('afirmación-secreta');
    send.mockResolvedValueOnce({});
    expect(await model.converse([], new AbortController().signal)).toEqual({ content: [] });
    client.destroy();
  });

  it('distingue el timeout por llamada de una cancelación del pedido', async () => {
    const perCall = new AbortController();
    const spy = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(perCall.signal);
    const client = new BedrockRuntimeClient({ region: 'us-east-2', maxAttempts: 1 });
    try {
      const model = createVerifyBedrockModel('us-east-2', 'profile-arn', client);
      const send = vi.spyOn(client, 'send').mockImplementation(async () => {
        perCall.abort(new DOMException('timeout', 'TimeoutError'));
        throw new Error('aborted transport');
      });
      await expect(model.converse([], new AbortController().signal)).rejects.toMatchObject({ name: 'TimeoutError' });
      expect(spy).toHaveBeenCalledWith(15_000);

      const controller = new AbortController();
      send.mockImplementation(async () => { controller.abort(); throw new Error('cancelled transport'); });
      await expect(model.converse([], controller.signal)).rejects.toThrow('cancelled transport');
    } finally {
      spy.mockRestore();
      client.destroy();
    }
  });
});
