import { readFileSync, writeFileSync } from 'node:fs';
import process from 'node:process';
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
  const searches = env.VERIFY_DAILY_SEARCHES || '200';
  if (!/^\d{1,5}$/.test(searches)) throw new Error('VERIFY_DAILY_SEARCHES must be an integer');
  // TAVILY_API_KEY nunca va al ConfigMap: llega desde el Secret ai-service-tavily.
  cm.data = { ...cm.data, EXPLORE_ENABLED: enabled, BEDROCK_REGION: region, BEDROCK_CHAT_MODEL_ID: modelId,
    OTEL_ENABLED: env.OTEL_ENABLED ?? 'false', AI_JUDGE_SAMPLE_RATE: env.AI_JUDGE_SAMPLE_RATE ?? '0',
    VERIFY_ENABLED: verify, VERIFY_DAILY_SEARCHES: searches,
    IDENTITY_SERVICE_URL: 'http://identity-service:8080', POST_SERVICE_URL: 'http://post-service:3000' };
  return stringify(cm);
}

export function renderSecret(template, env) {
  const secret = parse(template);
  if (secret.kind !== 'Secret' || secret.metadata.namespace !== 'tds-group-2' || secret.metadata.name !== 'ai-service-observability') throw new Error('Unexpected Secret scope');
  // Permite apagar OTEL aunque Actions conserve las claves para el próximo deploy.
  if (env.OTEL_ENABLED === 'true') {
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
