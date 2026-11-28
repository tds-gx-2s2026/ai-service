import { readFileSync, writeFileSync } from 'node:fs';
import process from 'node:process';
import { URL } from 'node:url';
import { parse, stringify } from 'yaml';

export function renderDeployment(template, image, sha, config) {
  if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error('Expected a full lowercase commit SHA');
  if (!/^\d{12}\.dkr\.ecr\.[a-z0-9-]+\.amazonaws\.com\/tds-group-2\/ai-service$/.test(image)) {
    throw new Error('Expected the group ai-service ECR repository, without a tag');
  }
  const deployment = parse(template);
  if (deployment.kind !== 'Deployment' || deployment.metadata.namespace !== 'tds-group-2' || deployment.metadata.name !== 'ai-service') {
    throw new Error('Unexpected deployment scope');
  }
  deployment.spec.template.spec.containers[0].image = `${image}:${sha}`;
  deployment.metadata.labels['app.kubernetes.io/version'] = sha;
  deployment.spec.template.metadata.labels['app.kubernetes.io/version'] = sha;
  deployment.spec.template.metadata.annotations = { 'checksum/config': config };
  return stringify(deployment);
}

export function renderConfigMap(template, env) {
  const cm = parse(template);
  if (cm.kind !== 'ConfigMap' || cm.metadata.namespace !== 'tds-group-2' || cm.metadata.name !== 'ai-service-config') throw new Error('Unexpected ConfigMap scope');
  const enabled = env.EXPLORE_ENABLED ?? 'false';
  if (!['true', 'false'].includes(enabled)) throw new Error('EXPLORE_ENABLED must be true or false');
  const region = env.BEDROCK_REGION || env.AWS_REGION || '';
  const modelId = env.BEDROCK_CHAT_MODEL_ID ?? '';
  if (enabled === 'true' && (!/^[a-z]{2}(?:-[a-z]+)+-\d$/.test(region) ||
      !/^arn:aws(?:-us-gov|-cn)?:bedrock:[a-z0-9-]+:\d{12}:application-inference-profile\/[a-zA-Z0-9]+$/.test(modelId) || modelId.split(':')[3] !== region)) {
    throw new Error('Explore requires a same-region application inference profile');
  }
  const verify = env.VERIFY_ENABLED || 'false';
  if (!['true', 'false'].includes(verify)) throw new Error('VERIFY_ENABLED must be true or false');
  if (verify === 'true' && enabled !== 'true') throw new Error('VERIFY_ENABLED requires EXPLORE_ENABLED=true');
  const notes = env.NOTES_ENABLED || 'false';
  if (!['true', 'false'].includes(notes)) throw new Error('NOTES_ENABLED must be true or false');
  if (notes === 'true' && verify !== 'true') throw new Error('NOTES_ENABLED requires VERIFY_ENABLED=true');
  const searches = env.VERIFY_DAILY_SEARCHES || '200';
  if (!/^\d{1,5}$/.test(searches)) throw new Error('VERIFY_DAILY_SEARCHES must be an integer');
  const otel = env.OTEL_ENABLED || 'false';
  if (!['true', 'false'].includes(otel)) throw new Error('OTEL_ENABLED must be true or false');
  const judge = env.AI_JUDGE_SAMPLE_RATE || '0';
  if (!/^(?:0(?:\.\d+)?|1(?:\.0+)?)$/.test(judge)) throw new Error('AI_JUDGE_SAMPLE_RATE must be a number between 0 and 1');
  // TAVILY_API_KEY nunca va al ConfigMap: llega desde el Secret ai-service-tavily.
  // CONTEXT_NOTES_API_KEY nunca va al ConfigMap: llega desde el Secret ai-service-context-notes.
  cm.data = { ...cm.data, EXPLORE_ENABLED: enabled, BEDROCK_REGION: region, BEDROCK_CHAT_MODEL_ID: modelId,
    OTEL_ENABLED: otel, AI_JUDGE_SAMPLE_RATE: judge,
    VERIFY_ENABLED: verify, VERIFY_DAILY_SEARCHES: searches, NOTES_ENABLED: notes,
    IDENTITY_SERVICE_URL: 'http://identity-service:8080', POST_SERVICE_URL: 'http://post-service:3000' };
  return stringify(cm);
}

export function renderSecret(template, env) {
  const secret = parse(template);
  if (secret.kind !== 'Secret' || secret.metadata.namespace !== 'tds-group-2' || secret.metadata.name !== 'ai-service-observability') throw new Error('Unexpected Secret scope');
  // Permite apagar OTEL aunque Actions conserve las claves para el próximo deploy.
  if (env.OTEL_ENABLED === 'true') {
    // Los errores nombran la variable, nunca su valor.
    const https = (value, name) => {
      let url;
      try { url = new URL(value ?? ''); } catch { throw new Error(`${name} must be an HTTPS URL`); }
      if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new Error(`${name} must be an HTTPS URL`);
    };
    https(env.GRAFANA_OTLP_ENDPOINT, 'GRAFANA_OTLP_ENDPOINT');
    if (!/^Basic [A-Za-z0-9+/]+=*$/.test(env.GRAFANA_OTLP_AUTHORIZATION ?? '')) throw new Error('GRAFANA_OTLP_AUTHORIZATION must be a Basic authorization');
    const langfuse = [env.LANGFUSE_PUBLIC_KEY, env.LANGFUSE_SECRET_KEY, env.LANGFUSE_BASE_URL];
    if (langfuse.some(Boolean)) {
      if (!langfuse.every(value => value?.trim())) throw new Error('Langfuse requires LANGFUSE_PUBLIC_KEY, LANGFUSE_SECRET_KEY and LANGFUSE_BASE_URL');
      https(env.LANGFUSE_BASE_URL, 'LANGFUSE_BASE_URL');
    }
    secret.stringData = {
      OTEL_EXPORTER_OTLP_ENDPOINT: env.GRAFANA_OTLP_ENDPOINT ?? '',
      OTEL_EXPORTER_OTLP_AUTHORIZATION: env.GRAFANA_OTLP_AUTHORIZATION ?? '',
      LANGFUSE_PUBLIC_KEY: env.LANGFUSE_PUBLIC_KEY ?? '',
      LANGFUSE_SECRET_KEY: env.LANGFUSE_SECRET_KEY ?? '',
      LANGFUSE_BASE_URL: env.LANGFUSE_BASE_URL ?? '',
    };
  }
  return stringify(secret);
}

if (process.argv[1]?.endsWith('/render-deployment.mjs')) {
  const { createHash } = await import('node:crypto');
  const config = renderConfigMap(readFileSync('k8s/configmap.yaml', 'utf8'), process.env);
  const secret = renderSecret(readFileSync('k8s/secret.template.yaml', 'utf8'), process.env);
  const hash = createHash('sha256').update(config).update(secret).digest('hex');
  if (process.argv[4]) writeFileSync(process.argv[4], secret, { mode: 0o600 });
  else if (process.env.OTEL_ENABLED === 'true') throw new Error('Expected an output path for the observability Secret');
  writeFileSync(process.argv[3], config);
  writeFileSync(process.argv[2], renderDeployment(readFileSync('k8s/deployment.yaml', 'utf8'), process.env.IMAGE, process.env.IMAGE_TAG, hash));
}
