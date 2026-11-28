import { metrics } from '@opentelemetry/api';

export function instruments() {
  const meter = metrics.getMeter('ai-service');
  const seconds = { unit: 's', advice: { explicitBucketBoundaries: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10] } };
  return {
    http: meter.createCounter('http.server.requests'),
    httpDuration: meter.createHistogram('http.server.request.duration', seconds),
    requests: meter.createCounter('ai.assistant.requests'),
    duration: meter.createHistogram('ai.assistant.duration', { unit: 's', advice: { explicitBucketBoundaries: [0.1, 1, 2.5, 5, 10, 15, 25, 40, 45] } }),
    modelCalls: meter.createCounter('ai.model.calls'),
    tokens: meter.createCounter('ai.model.tokens'),
    toolCalls: meter.createCounter('ai.tool.calls'),
    toolsPerRequest: meter.createHistogram('ai.assistant.tool_calls', { advice: { explicitBucketBoundaries: [0, 1, 2, 3, 5, 10, 20] } }),
    verdicts: meter.createCounter('ai.verify.verdicts'),
    invalid: meter.createCounter('ai.citations.invalid'),
    scores: meter.createCounter('ai.langfuse.scores'),
    feedback: meter.createCounter('ai.assistant.feedback'),
  };
}
export type Instruments = ReturnType<typeof instruments>;
