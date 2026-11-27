import { ConverseCommand, type ConverseCommandInput, type BedrockRuntimeClient, type ConverseCommandOutput } from '@aws-sdk/client-bedrock-runtime';
import { context, propagation } from '@opentelemetry/api';
import { LangfuseOtelSpanAttributes as LF } from '@langfuse/tracing';
import { consultation, observation, content, rememberGeneration, type Mode } from './assistant.js';
import { clientCall } from './http.js';

export type Usage = (usage: { inputTokens: number; outputTokens: number; latencyMs: number; promptVersion: string }) => void;

function outcome(error: unknown, signal: AbortSignal) {
  const e = error as { name?: string; $metadata?: { httpStatusCode?: number }; status?: number; statusCode?: number } | null;
  if (e?.name === 'ThrottlingException' || (e?.$metadata?.httpStatusCode ?? e?.statusCode ?? e?.status) === 429) return 'throttled';
  if (e?.name === 'ModelTimeoutException' || e?.name === 'TimeoutError' || signal.reason?.name === 'TimeoutError') return 'timeout';
  return 'error';
}

export async function converse(client: BedrockRuntimeClient, input: ConverseCommandInput, signal: AbortSignal,
  mode: Mode, promptVersion: string, usage?: Usage): Promise<ConverseCommandOutput> {
  const started = performance.now();
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
  const send = async () => {
    const command = new ConverseCommand(input);
    // Inyectar antes de la firma SigV4.
    command.middlewareStack.add(next => args => {
      const request = args.request as { headers: Record<string, string> };
      propagation.inject(context.active(), request.headers);
      return next(args);
    }, { step: 'build', name: 'aiTraceContext' });
    try {
      return await clientCall('Bedrock Converse', () => client.send(command, { abortSignal: deadline }), response => response.$metadata?.httpStatusCode);
    } catch (error) {
      if (deadline.aborted && !signal.aborted) throw new DOMException('Model deadline', 'TimeoutError');
      throw error;
    }
  };
  const state = consultation();
  const run = async () => {
    const result = await send();
    usage?.({ inputTokens: result.usage?.inputTokens ?? 0, outputTokens: result.usage?.outputTokens ?? 0,
      latencyMs: Math.round(performance.now() - started), promptVersion });
    return result;
  };
  if (!state) return run();
  const labels = { mode, model: state.model };
  return observation('chat ' + state.model, 'generation', mode, { system: input.system, messages: input.messages }, async span => {
    rememberGeneration(span);
    span.setAttributes({ 'gen_ai.request.model': state.model, [LF.OBSERVATION_MODEL]: state.model, [LF.OBSERVATION_METADATA + '.prompt_version']: promptVersion });
    try {
      const result = await run();
      state.metrics.modelCalls.add(1, { ...labels, outcome: 'ok' });
      if (result.usage) {
        const { inputTokens: input, outputTokens: output } = result.usage;
        span.setAttribute(LF.OBSERVATION_USAGE_DETAILS, JSON.stringify({ input, output }));
        if (input !== undefined) state.metrics.tokens.add(input, { ...labels, type: 'input' });
        if (output !== undefined) state.metrics.tokens.add(output, { ...labels, type: 'output' });
      }
      content(span, 'output', result.output?.message?.content);
      return result;
    } catch (error) {
      state.metrics.modelCalls.add(1, { ...labels, outcome: outcome(error, deadline) });
      throw error;
    }
  });
}
