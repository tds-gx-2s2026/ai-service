import { createLogger } from './observability/logger.js';
import { createJudge, createScores } from './observability/scores.js';
import { loadConfig } from './config.js';
import { createExplorer } from './explore/agent.js';
import { createAuthenticator } from './explore/auth.js';
import { createBedrockModel } from './explore/bedrock.js';
import { createPostTools } from './explore/post-tools.js';
import { createNoteModel } from './notes/bedrock.js';
import { createPostDrafts } from './notes/post-drafts.js';
import { createNoteService } from './notes/service.js';
import { createVerificationStore } from './notes/verification-store.js';
import { createFeedbackSigner } from './explore/feedback.js';
import { createApp, shutdown } from './server.js';
import { createClaimExtractor, createVerifyBedrockModel } from './verify/bedrock.js';
import { createDailySearchBudget } from './verify/budget.js';
import { createVerifier } from './verify/orchestrator.js';
import { createPostSource } from './verify/post-source.js';
import { createTavilySearch } from './verify/web-search.js';
import { createVerifyWorker } from './verify/worker.js';

const config = loadConfig(process.env);
const logger = createLogger();
const telemetry = config.telemetry
  ? (await import('./observability/telemetry.js')).createTelemetry(config.telemetry, config.version, logger)
  : undefined;
const scores = config.telemetry?.langfuse && config.explore && telemetry
  ? createScores(config.telemetry.langfuse, config.telemetry.judgeRate, createJudge(config.explore.region, config.explore.modelId),
    telemetry.assistant.metrics, logger)
  : undefined;
const log = (event: { event: string; requestId: string; status?: string; tool?: string; error?: string; claims?: number; durationMs?: number }) => {
  const { event: msg, ...fields } = event;
  logger.write(msg, { event: msg, ...fields });
};
const usage = (metric: { inputTokens: number; outputTokens: number; latencyMs: number; promptVersion: string }) => logger.write('model_usage', { event: 'model_usage', ...metric });
const budget = config.verify ? createDailySearchBudget(config.verify.dailySearches) : undefined;
// Notas (#285): el mismo registro recibe las verificaciones del stream y atiende los borradores.
const store = config.notes ? createVerificationStore() : undefined;
const endpoint = config.explore ? {
  completed: scores?.completed,
  feedback: {
    signer: createFeedbackSigner(),
    ...(scores ? { submit: scores.feedback } : {}),
    ...(telemetry ? { count: (mode: 'explorar' | 'verificar', value: 'positivo' | 'negativo') => telemetry.assistant.metrics.feedback.add(1, { mode, value }) } : {}),
  },
  authenticate: createAuthenticator(config.explore.identityUrl),
  explore: createExplorer(
    createBedrockModel(config.explore.region, config.explore.modelId, undefined, usage),
    createPostTools(config.explore.postUrl),
    log,
  ),
  ...(config.verify ? {
    verify: createVerifier({
      extract: createClaimExtractor(config.explore.region, config.explore.modelId, undefined, usage),
      worker: createVerifyWorker(
        createVerifyBedrockModel(config.explore.region, config.explore.modelId, undefined, usage),
        createTavilySearch(config.verify.tavilyApiKey),
        { audit: log, takeSearch: budget!.take },
      ),
      posts: createPostSource(config.explore.postUrl),
      audit: log,
      canSearch: budget!.available,
    }),
  } : {}),
  ...(store ? { notes: { remember: store.remember } } : {}),
} : undefined;
const notes = config.notes && config.explore && store && endpoint ? {
  authenticate: endpoint.authenticate,
  draft: createNoteService({
    store,
    model: createNoteModel(config.explore.region, config.explore.modelId, undefined, usage),
    drafts: createPostDrafts(config.explore.postUrl, config.notes.apiKey, fetch, (e) => logger.write('post_drafts_unauthorized', e, 'error')),
    audit: log,
  }),
} : undefined;
const { server, drain } = createApp(config, endpoint, telemetry, notes);
let stopping = false;
server.on('error', (error: NodeJS.ErrnoException) => {
  logger.write('server_error', { code: error.code === 'EADDRINUSE' ? 'EADDRINUSE' : 'server_error' }, 'error');
  process.exitCode = 1;
});
server.listen(config.port, '0.0.0.0', () => {
  logger.write('listening', { version: config.version, port: config.port });
});
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    scores?.drain();
    void shutdown(server, drain).finally(async () => {
      // El preStop y la gracia HTTP dejan 5 s para vaciar las colas.
      const deadline = setTimeout(() => process.exit(process.exitCode ?? 0), 4500);
      deadline.unref();
      try { await scores?.flush(); await telemetry?.shutdown(); await logger.flush(); }
      finally { clearTimeout(deadline); }
    }).catch(() => { process.exitCode = 1; });
  });
}
