import { loadConfig } from './config.js';
import { createExplorer } from './explore/agent.js';
import { createAuthenticator } from './explore/auth.js';
import { createBedrockModel } from './explore/bedrock.js';
import { createPostTools } from './explore/post-tools.js';
import { createApp, shutdown } from './server.js';

const config = loadConfig(process.env);
const endpoint = config.explore ? {
  authenticate: createAuthenticator(config.explore.identityUrl),
  explore: createExplorer(
    createBedrockModel(config.explore.region, config.explore.modelId, undefined,
      (usage) => console.log(JSON.stringify({ event: 'model_usage', ...usage }))),
    createPostTools(config.explore.postUrl),
    (event) => console.log(JSON.stringify(event)),
  ),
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
