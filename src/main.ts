import { loadConfig } from './config.js';
import { createExplorer } from './explore/agent.js';
import { createAuthenticator } from './explore/auth.js';
import { createBedrockModel } from './explore/bedrock.js';
import { createPostTools } from './explore/post-tools.js';
import { createApp, shutdown } from './server.js';
import { createClaimExtractor, createVerifyBedrockModel } from './verify/bedrock.js';
import { createDailySearchBudget } from './verify/budget.js';
import { createVerifier } from './verify/orchestrator.js';
import { createPostSource } from './verify/post-source.js';
import { createTavilySearch } from './verify/web-search.js';
import { createVerifyWorker } from './verify/worker.js';

const config = loadConfig(process.env);
const log = (event: object) => console.log(JSON.stringify(event));
const usage = (metric: object) => log({ event: 'model_usage', ...metric });
const budget = config.verify ? createDailySearchBudget(config.verify.dailySearches) : undefined;
const endpoint = config.explore ? {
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
} : undefined;
const { server, drain } = createApp(config, endpoint);
let stopping = false;
server.on('error', (error: NodeJS.ErrnoException) => {
  // Do not serialize requests, environment variables or credentials.
  console.error(JSON.stringify({ event: 'server_error', code: error.code }));
  process.exitCode = 1;
});
server.listen(config.port, '0.0.0.0', () => {
  console.log(JSON.stringify({ event: 'listening', service: 'ai-service', version: config.version, port: config.port }));
});
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    void shutdown(server, drain).catch(() => { process.exitCode = 1; });
  });
}
