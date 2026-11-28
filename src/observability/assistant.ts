import { context, createContextKey, SpanStatusCode, trace, type Span, type SpanContext } from '@opentelemetry/api';
import { LangfuseOtelSpanAttributes as LF } from '@langfuse/tracing';
import type { ExploreOutput } from '../explore/types.js';
import { ServiceError } from '../explore/types.js';
import type { VerifyOutput } from '../verify/orchestrator.js';
import type { Instruments } from './metrics.js';
import { observationText } from './privacy.js';

export type Result = ExploreOutput | VerifyOutput;
export type Mode = Result['tipo'] | 'judge' | 'notas';
export interface AssistantOptions { model: string; capture: boolean; metrics: Instruments }
export type Completed = (question: string, result: Result, valid: boolean) => void;
interface Consultation extends AssistantOptions { mode: Result['tipo']; tools: number; invalid: boolean }
interface Round { generation?: SpanContext }
const CONSULTATION = createContextKey('ai.consulta');
const ROUND = createContextKey('ai.ronda');
export const ASSISTANT_SCOPE = 'ai-service.assistant';
export const consultation = () => context.active().getValue(CONSULTATION) as Consultation | undefined;
const round = () => context.active().getValue(ROUND) as Round;
export function invalidCitation() {
  const state = consultation();
  if (state) state.invalid = true;
}

export function content(span: Span, field: 'input' | 'output', value: unknown) {
  if (value !== undefined && span.isRecording() && consultation()?.capture) {
    span.setAttribute(field === 'input' ? LF.OBSERVATION_INPUT : LF.OBSERVATION_OUTPUT, observationText(value));
  }
}

export async function observation<T>(name: string, type: 'agent' | 'generation' | 'tool' | 'evaluator', mode: Mode,
  input: unknown, work: (span: Span) => Promise<T>, parent = context.active()): Promise<T> {
  const operation = { agent: 'invoke_agent', generation: 'chat', tool: 'execute_tool', evaluator: 'evaluate' }[type];
  return trace.getTracer(ASSISTANT_SCOPE).startActiveSpan(name, { attributes: {
    [LF.OBSERVATION_TYPE]: type, [LF.OBSERVATION_METADATA + '.mode']: mode, 'gen_ai.operation.name': operation,
  } }, parent, async span => {
    try {
      content(span, 'input', input);
      return await work(span);
    } catch (error) {
      span.setStatus({ code: SpanStatusCode.ERROR });
      span.setAttribute(LF.OBSERVATION_LEVEL, 'ERROR');
      throw error;
    } finally { span.end(); }
  });
}

export async function observeAssistant(options: AssistantOptions | undefined, mode: Result['tipo'], question: string,
  signal: AbortSignal, work: () => Promise<Result>, completed?: Completed) {
  if (!options) { await work(); return; }
  const state: Consultation = { ...options, mode, tools: 0, invalid: false };
  const ctx = context.active().setValue(CONSULTATION, state).setValue(ROUND, {});
  const start = performance.now();
  let outcome = 'error';
  await observation('invoke_agent asistente', 'agent', mode, question, async span => {
    span.setAttribute(LF.TRACE_NAME, 'invoke_agent asistente');
    try {
      const result = await work();
      if (result.tipo === 'explorar') outcome = result.resumen ? 'ok' : 'sin_resumen';
      else {
        const failed = result.afirmaciones.filter(c => c.veredicto === 'no_verificado').length;
        if (!result.afirmaciones.length) outcome = 'sin_afirmaciones';
        else if (failed === result.afirmaciones.length) outcome = 'no_verificado';
        else outcome = failed ? 'parcial' : 'ok';
      }
      for (const claim of result.afirmaciones) state.metrics.verdicts.add(1, { verdict: claim.veredicto });
      if (state.invalid) state.metrics.invalid.add(1, { mode });
      content(span, 'output', result);
      completed?.(question, result, !state.invalid);
    } catch (error) {
      if (signal.aborted && signal.reason?.name !== 'TimeoutError') outcome = 'cancelled';
      else if (error instanceof ServiceError && error.status < 500) outcome = 'rejected';
      throw error;
    } finally {
      span.setAttribute(LF.OBSERVATION_METADATA + '.outcome', outcome);
      state.metrics.requests.add(1, { mode, outcome });
      state.metrics.duration.record((performance.now() - start) / 1000, { mode, outcome });
      state.metrics.toolsPerRequest.record(state.tools, { mode });
    }
  }, ctx);
}

export function rememberGeneration(span: Span) { round().generation = span.spanContext(); }

export type ToolOutcome = 'ok' | 'error' | 'invalid' | 'limit' | 'budget' | 'rejected' | 'cached' | 'empty';
export async function observeTool<T>(tool: string, input: unknown, work: (outcome: (value: ToolOutcome) => void) => Promise<T>): Promise<T> {
  const state = consultation();
  if (!state) return work(() => {});
  const generation = round().generation;
  const parent = generation ? trace.setSpanContext(context.active(), generation) : context.active();
  state.tools++;
  let outcome: ToolOutcome = 'ok';
  return observation(tool.startsWith('web_') ? tool : 'execute_tool ' + tool, 'tool', state.mode, input, async span => {
    try {
      const result = await work(value => { outcome = value; });
      content(span, 'output', result);
      return result;
    } catch (error) {
      if (error instanceof ServiceError && error.code === 'unknown_tool') outcome = 'rejected';
      else if (error instanceof ServiceError && error.code === 'invalid_tool_arguments') outcome = 'invalid';
      else outcome = 'error';
      throw error;
    } finally {
      span.setAttribute(LF.OBSERVATION_METADATA + '.outcome', outcome);
      state.metrics.toolCalls.add(1, { mode: state.mode, tool, outcome });
    }
  }, parent);
}

export function observeWorker<T>(claim: string, work: () => Promise<T>): Promise<T> {
  if (!consultation()) return work();
  return observeTool('verificar', claim, () => observation('invoke_agent verificador', 'agent', 'verificar', claim, async span => {
    const result = await work();
    content(span, 'output', result);
    return result;
  }, context.active().setValue(ROUND, {})));
}
