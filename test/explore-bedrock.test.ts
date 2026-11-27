import { describe, expect, it, vi } from 'vitest';
import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { createBedrockModel, fromBedrock, SYSTEM_PROMPT, TOOLS, toBedrock } from '../src/explore/bedrock.js';

describe('Bedrock Converse adapter', () => {
  it('provides only the agreed read tools and labels retrieved data as untrusted', () => {
    expect(TOOLS.map((tool) => tool.toolSpec?.name)).toEqual(['buscar_posts_semanticos', 'buscar_posts_texto', 'obtener_respuestas']);
    expect(SYSTEM_PROMPT).toContain('DATOS NO CONFIABLES');
    const messages = toBedrock([
      { role: 'user', content: [{ text: 'pregunta' }] },
      { role: 'assistant', content: [{ call: { id: 'call1', name: 'buscar_posts_texto', input: { q: 'hola' } } }] },
      { role: 'user', content: [{ result: { id: 'call1', posts: [] } }, { result: { id: 'call2', posts: [], error: 'unavailable' } }] },
    ]);
    expect(messages[1]!.content[0]).toHaveProperty('toolUse.toolUseId', 'call1');
    expect(messages[2]!.content[0]).toHaveProperty('toolResult.content.0.json.untrusted_data', true);
    expect(messages[2]!.content[1]).toHaveProperty('toolResult.status', 'error');
  });
  it('maps model content and drops malformed/unsupported blocks', () => {
    expect(fromBedrock([{ text: 'hola' }, { toolUse: { toolUseId: 'call1', name: 'buscar_posts_texto', input: { q: 'hola' } } }, { toolUse: { toolUseId: 'bad', name: 'bad', input: null } }, { image: { format: 'png', source: { bytes: new Uint8Array() } } }])).toEqual([
      { text: 'hola' }, { call: { id: 'call1', name: 'buscar_posts_texto', input: { q: 'hola' } } },
    ]);
  });
  it('uses the configured profile, disables SDK retries and emits only numeric usage', async () => {
    const client = new BedrockRuntimeClient({ region: 'us-east-2', maxAttempts: 1 });
    const send = vi.spyOn(client, 'send').mockResolvedValue({ output: { message: { content: [{ text: 'answer' }] } }, usage: { inputTokens: 3, outputTokens: 4 } });
    const metrics = vi.fn();
    const model = createBedrockModel('us-east-2', 'profile-arn', client, metrics);
    expect(await model.converse([{ role: 'user', content: [{ text: 'question-secret' }] }], new AbortController().signal)).toEqual({ content: [{ text: 'answer' }] });
    expect(send.mock.calls[0]![0].input).toMatchObject({ modelId: 'profile-arn', inferenceConfig: { maxTokens: 1600 } });
    // Haiku 5.5 devuelve 400 si se envían parámetros de sampling.
    expect(send.mock.calls[0]![0].input.inferenceConfig).not.toHaveProperty('temperature');
    expect(send.mock.calls[0]![0].input.inferenceConfig).not.toHaveProperty('topP');
    expect(send.mock.calls[0]![0].input.inferenceConfig).not.toHaveProperty('topK');
    expect(metrics.mock.calls[0]![0]).toMatchObject({ inputTokens: 3, outputTokens: 4, promptVersion: 'explorar-v1' });
    expect(JSON.stringify(metrics.mock.calls)).not.toContain('question-secret');
    send.mockResolvedValueOnce({});
    expect(await model.converse([], new AbortController().signal)).toEqual({ content: [] });
    client.destroy();
  });
  it('classifies per-call timeout for the single bounded retry', async () => {
    const controller = new AbortController();
    const spy = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
    const client = new BedrockRuntimeClient({ region: 'us-east-2' });
    vi.spyOn(client, 'send').mockImplementation(async () => {
      controller.abort(new DOMException('timeout', 'TimeoutError'));
      throw new Error('aborted transport');
    });
    try {
      await expect(createBedrockModel('us-east-2', 'profile', client).converse([], new AbortController().signal)).rejects.toMatchObject({ name: 'TimeoutError' });
    } finally { spy.mockRestore(); client.destroy(); }
  });
  it('propagates service errors to the bounded retry policy', async () => {
    const client = new BedrockRuntimeClient({ region: 'us-east-2' });
    vi.spyOn(client, 'send').mockRejectedValue(new Error('service failed'));
    await expect(createBedrockModel('us-east-2', 'profile', client).converse([], new AbortController().signal)).rejects.toThrow('service failed');
    client.destroy();
  });
});

describe('known IDs in tool results', () => {
  it('forwards already retrieved IDs as untrusted tool data', () => {
    const [message] = toBedrock([{ role: 'user', content: [{ result: { id: 't1', posts: [], known: ['b'.repeat(24)] } }] }]);
    expect(message!.content[0]).toEqual({ toolResult: { toolUseId: 't1', status: 'success',
      content: [{ json: { untrusted_data: true, posts: [], ya_recuperados: ['b'.repeat(24)] } }] } });
  });
});
