import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { parse } from 'yaml';
// Deployment renderer is shared with the actual CD workflow.
// @ts-expect-error JavaScript deployment script is intentionally outside tsc build.
import { renderDeployment, renderConfigMap } from '../scripts/render-deployment.mjs';
const template = readFileSync('k8s/deployment.yaml', 'utf8');
const image = '123456789012.dkr.ecr.us-east-2.amazonaws.com/tds-group-2/ai-service';
const sha = 'a'.repeat(40);
describe('release deployment rendering', () => {
  it('deploys the exact version inside namespace and quota, using its dedicated IRSA identity', () => {
    const d = parse(renderDeployment(template, image, sha, 'hash'));
    expect(d.metadata.namespace).toBe('tds-group-2');
    expect(d.spec.template.spec.containers[0].image).toBe(`${image}:${sha}`);
    expect(d.spec.template.metadata.labels['app.kubernetes.io/version']).toBe(sha);
    expect(d.spec.template.metadata.annotations['checksum/config']).toBe('hash');
    expect(d.spec.strategy.type).toBe('Recreate');
    // El webhook de IRSA monta su propio token proyectado `aws-iam-token`, sin exponer el token de la API de Kubernetes.
    expect(d.spec.template.spec.automountServiceAccountToken).toBe(false);
    expect(d.spec.template.spec.serviceAccountName).toBe('ai-service-sa');
    const sa = parse(readFileSync('ops/haiku/serviceaccount.template.yaml', 'utf8'));
    expect(sa.automountServiceAccountToken).toBe(false);
    expect(d.spec.template.spec.containers[0].resources.limits).toEqual({ cpu: '500m', memory: '512Mi' });
    const service = parse(readFileSync('k8s/service.yaml', 'utf8'));
    expect(service.spec.type).toBe('ClusterIP');
  });
  it.each(['latest', '', 'a'.repeat(39), 'A'.repeat(40)])('rejects mutable/invalid version %j', (tag) => {
    expect(() => renderDeployment(template, image, tag, 'hash')).toThrow('SHA');
  });
  it('rejects a foreign repository and a foreign namespace', () => {
    expect(() => renderDeployment(template, image.replace('tds-group-2', 'tds-group-3'), sha, 'hash')).toThrow('repository');
    expect(() => renderDeployment(template.replace('namespace: tds-group-2', 'namespace: default'), image, sha, 'hash')).toThrow('scope');
  });
});

describe('runtime configuration rendering', () => {
  const template = readFileSync('k8s/configmap.yaml', 'utf8');
  const model = 'arn:aws:bedrock:us-east-2:123456789012:application-inference-profile/example';
  it('keeps Explore off by default and uses internal service origins', () => {
    const cm = parse(renderConfigMap(template, {}));
    expect(cm.data.EXPLORE_ENABLED).toBe('false');
    expect(cm.data.IDENTITY_SERVICE_URL).toBe('http://identity-service:8080');
    expect(cm.data.POST_SERVICE_URL).toBe('http://post-service:3000');
  });
  it('renders the reviewed feature configuration from runtime settings', () => {
    const cm = parse(renderConfigMap(template, { EXPLORE_ENABLED: 'true', AWS_REGION: 'us-east-2', BEDROCK_CHAT_MODEL_ID: model }));
    expect(cm.data.BEDROCK_CHAT_MODEL_ID).toBe(model);
    expect(cm.data.BEDROCK_REGION).toBe('us-east-2');
    expect(cm.data.EXPLORE_ENABLED).toBe('true');
  });
  it('uses BEDROCK_REGION precedence over AWS_REGION for cross-region Bedrock profiles', () => {
    const cm = parse(renderConfigMap(template, {
      EXPLORE_ENABLED: 'true', AWS_REGION: 'us-east-1', BEDROCK_REGION: 'us-east-2', BEDROCK_CHAT_MODEL_ID: model,
    }));
    expect(cm.data.BEDROCK_REGION).toBe('us-east-2');
    expect(cm.data.BEDROCK_CHAT_MODEL_ID).toBe(model);
    const fallback = parse(renderConfigMap(template, {
      EXPLORE_ENABLED: 'true', AWS_REGION: 'us-east-2', BEDROCK_REGION: '', BEDROCK_CHAT_MODEL_ID: model,
    }));
    expect(fallback.data.BEDROCK_REGION).toBe('us-east-2');
    const workflow = parse(readFileSync('.github/workflows/deploy.yml', 'utf8'));
    expect(workflow.jobs.deploy.env.BEDROCK_REGION).toContain('BEDROCK_REGION');
  });
  it.each([
    { EXPLORE_ENABLED: 'yes' }, { EXPLORE_ENABLED: 'true' },
    { EXPLORE_ENABLED: 'true', AWS_REGION: 'us-east-1', BEDROCK_CHAT_MODEL_ID: model },
    { EXPLORE_ENABLED: 'true', AWS_REGION: 'us-east-2', BEDROCK_REGION: 'us-east-1', BEDROCK_CHAT_MODEL_ID: model },
    { EXPLORE_ENABLED: 'true', AWS_REGION: 'us-east-2', BEDROCK_CHAT_MODEL_ID: 'direct-model' },
  ])('rejects invalid feature configuration before applying it', (env) => expect(() => renderConfigMap(template, env)).toThrow());
  it('rejects rendering another service or namespace', () => expect(() => renderConfigMap(template.replace('namespace: tds-group-2','namespace: default'), {})).toThrow('scope'));
});

it('ships an opt-in synthetic smoke without invoking it during image build', () => {
  const docker = readFileSync('Dockerfile','utf8');
  expect(docker).toContain('COPY --chown=node:node scripts/smoke-bedrock.mjs');
  expect(docker).not.toMatch(/RUN.*smoke-bedrock/);
  const workflow = parse(readFileSync('.github/workflows/deploy.yml','utf8'));
  expect(workflow.on.workflow_dispatch.inputs.bedrock_smoke.default).toBe(false);
  const smoke = workflow.jobs.deploy.steps.find((s: { name?: string }) => s.name?.startsWith('Verify Haiku'));
  expect(smoke.if).toBe("github.event_name == 'workflow_dispatch' && inputs.bedrock_smoke && env.IS_ROLLBACK != 'true'");
  expect(smoke.run).toContain('deployment/ai-service');
});

describe('Verificar deployment wiring', () => {
  const cmTemplate = readFileSync('k8s/configmap.yaml', 'utf8');
  const model = 'arn:aws:bedrock:us-east-2:123456789012:application-inference-profile/example';
  const explore = { EXPLORE_ENABLED: 'true', AWS_REGION: 'us-east-2', BEDROCK_CHAT_MODEL_ID: model };
  it('keeps Verificar off by default and never renders the Tavily key into the ConfigMap', () => {
    const cm = parse(renderConfigMap(cmTemplate, { ...explore, TAVILY_API_KEY: 'tvly-should-not-appear' }));
    expect(cm.data.VERIFY_ENABLED).toBe('false');
    expect(cm.data.VERIFY_DAILY_SEARCHES).toBe('200');
    expect(JSON.stringify(cm)).not.toContain('tvly-');
  });
  it('renders Verificar only on top of Explore, with a numeric search budget', () => {
    const cm = parse(renderConfigMap(cmTemplate, { ...explore, VERIFY_ENABLED: 'true', VERIFY_DAILY_SEARCHES: '50' }));
    expect(cm.data).toMatchObject({ VERIFY_ENABLED: 'true', VERIFY_DAILY_SEARCHES: '50' });
    expect(() => renderConfigMap(cmTemplate, { VERIFY_ENABLED: 'true' })).toThrow('requires EXPLORE_ENABLED');
    expect(() => renderConfigMap(cmTemplate, { ...explore, VERIFY_ENABLED: 'yes' })).toThrow('VERIFY_ENABLED');
    expect(() => renderConfigMap(cmTemplate, { ...explore, VERIFY_DAILY_SEARCHES: 'mucho' })).toThrow('VERIFY_DAILY_SEARCHES');
  });
  it('reads the Tavily key from an optional Secret', () => {
    const d = parse(renderDeployment(template, image, sha, 'hash'));
    const env = d.spec.template.spec.containers[0].env.find((e: { name: string }) => e.name === 'TAVILY_API_KEY');
    expect(env.valueFrom.secretKeyRef).toEqual({ name: 'ai-service-tavily', key: 'api-key', optional: true });
  });
  it('syncs the Secret from a file before applying, and ships an opt-in verify smoke', () => {
    const workflow = parse(readFileSync('.github/workflows/deploy.yml', 'utf8'));
    const steps = workflow.jobs.deploy.steps as { name?: string; run?: string; if?: string; env?: Record<string, string> }[];
    const sync = steps.findIndex((s) => s.name?.startsWith('Sync the Tavily'));
    const apply = steps.findIndex((s) => s.name?.startsWith('Apply only'));
    expect(sync).toBeGreaterThan(-1);
    expect(sync).toBeLessThan(apply);
    expect(steps[sync]!.run).toContain('--from-file=api-key=');
    expect(steps[sync]!.run).not.toContain('--from-literal');
    expect(steps[sync]!.env!.TAVILY_API_KEY).toBe('${{ secrets.TAVILY_API_KEY }}');
    expect(workflow.jobs.deploy.env.VERIFY_ENABLED).toContain('AI_VERIFY_ENABLED');
    expect(workflow.on.workflow_dispatch.inputs.verify_smoke.default).toBe(false);
    const smoke = steps.find((s) => s.name?.startsWith('Verify Verificar'))!;
    expect(smoke.if).toBe("github.event_name == 'workflow_dispatch' && inputs.verify_smoke && env.IS_ROLLBACK != 'true'");
    expect(smoke.run).toContain('RUN_VERIFY_SMOKE=true node scripts/smoke-verify.mjs');
    const docker = readFileSync('Dockerfile', 'utf8');
    expect(docker).toContain('COPY --chown=node:node scripts/smoke-verify.mjs');
    expect(docker).not.toMatch(/RUN.*smoke-verify/);
    // El smoke informa por qué se rechazó cada salida del modelo (sólo la categoría).
    const script = readFileSync('scripts/smoke-verify.mjs', 'utf8');
    expect(script).toMatch(/rechazos: events\.slice\(evFrom\)\.filter\(\(e\) => e\.event === 'validation'\)/);
  });
  it('ships an opt-in notes smoke that never reaches post-service', () => {
    const workflow = parse(readFileSync('.github/workflows/deploy.yml', 'utf8'));
    const steps = workflow.jobs.deploy.steps as { name?: string; run?: string; if?: string }[];
    expect(workflow.on.workflow_dispatch.inputs.notes_smoke.default).toBe(false);
    const smoke = steps.find((s) => s.name?.startsWith('Verify Notas'))!;
    expect(smoke.if).toBe("github.event_name == 'workflow_dispatch' && inputs.notes_smoke && env.IS_ROLLBACK != 'true'");
    expect(smoke.run).toContain('RUN_NOTES_SMOKE=true node scripts/smoke-notes.mjs');
    const docker = readFileSync('Dockerfile', 'utf8');
    expect(docker).toContain('COPY --chown=node:node scripts/smoke-notes.mjs');
    expect(docker).not.toMatch(/RUN.*smoke-notes/);
    const script = readFileSync('scripts/smoke-notes.mjs', 'utf8');
    expect(script).not.toMatch(/post-drafts|fetch\(|\/internal\/|CONTEXT_NOTES_API_KEY|publish/);
    expect(script).toContain("RUN_NOTES_SMOKE !== 'true'");
  });
});

describe('Verificar evals live run', () => {
  const workflow = parse(readFileSync('.github/workflows/verify-evals-live.yml', 'utf8'));
  const job = workflow.jobs.evals;
  const steps = job.steps as { name?: string; run?: string; uses?: string; if?: string }[];
  const runs = steps.map((s) => s.run ?? '').join('\n');
  it('runs only by hand, from main, with a long timeout and without deploying', () => {
    expect(Object.keys(workflow.on)).toEqual(['workflow_dispatch']);
    expect(job.if).toContain("github.ref == 'refs/heads/main'");
    expect(job['timeout-minutes']).toBe(120);
    expect(workflow.permissions).toEqual({ 'id-token': 'write', contents: 'read' });
    expect(runs).not.toMatch(/kubectl apply|docker build|docker push|rollout/);
  });
  it('runs the eval three times inside the pod and scores on the runner', () => {
    expect(runs.match(/kubectl exec deployment\/ai-service/g)?.length).toBe(1);
    expect(runs).toContain('for run in 1 2 3');
    expect(runs).toContain('RUN_VERIFY_EVALS=true node evals/verify/run-live.mjs');
    expect(runs).toContain('node evals/verify/run.mjs');
    const upload = steps.find((s) => s.uses?.startsWith('actions/upload-artifact'))!;
    expect(upload.if).toBe('always()');
  });
  it('ships the eval files in the image without running them at build time', () => {
    const docker = readFileSync('Dockerfile', 'utf8');
    expect(docker).toContain('COPY --chown=node:node evals/verify ./evals/verify');
    expect(docker).not.toMatch(/RUN.*evals/);
  });
});

describe('Notas evals', () => {
  const workflow = parse(readFileSync('.github/workflows/notes-evals-live.yml', 'utf8'));
  const job = workflow.jobs.evals;
  const steps = job.steps as { name?: string; run?: string; uses?: string; if?: string; with?: Record<string, string> }[];
  const runs = steps.map((s) => s.run ?? '').join('\n');
  it('runs only by hand, from main, with a long timeout and without deploying', () => {
    expect(Object.keys(workflow.on)).toEqual(['workflow_dispatch']);
    expect(job.if).toContain("github.ref == 'refs/heads/main'");
    expect(job['timeout-minutes']).toBe(120);
    expect(workflow.permissions).toEqual({ 'id-token': 'write', contents: 'read' });
    expect(workflow.concurrency.group).toBe('notes-evals-live');
    expect(runs).not.toMatch(/kubectl apply|docker build|docker push|rollout/);
  });
  it('runs the eval three times inside the pod and scores on the runner', () => {
    expect(runs.match(/kubectl exec deployment\/ai-service/g)?.length).toBe(1);
    expect(runs).toContain('for run in 1 2 3');
    expect(runs).toContain('timeout 15m kubectl exec');
    expect(runs).toContain('env RUN_NOTES_EVALS=true node evals/notes/run-live.mjs "notes-$GITHUB_RUN_ID-$run"');
    expect(runs).toContain('node evals/notes/run.mjs');
    const upload = steps.find((s) => s.uses?.startsWith('actions/upload-artifact'))!;
    expect(upload.if).toBe('always()');
    expect(upload.with?.name).toBe('notes-evals-${{ github.run_id }}');
  });
  it('ships the eval files in the image without running them at build time', () => {
    const docker = readFileSync('Dockerfile', 'utf8');
    expect(docker).toContain('COPY --chown=node:node evals/notes ./evals/notes');
    expect(docker).not.toMatch(/RUN.*evals/);
  });
  it('scores the fixtures in CI', () => {
    const ci = parse(readFileSync('.github/workflows/notes-evals.yml', 'utf8'));
    const ciRuns = (ci.jobs.scorer.steps as { run?: string }[]).map((s) => s.run ?? '');
    expect(ciRuns).toContain('node --test evals/notes/score.test.mjs');
    expect(ci.on.pull_request.paths).toEqual(['evals/notes/**', 'evals/verify/**', 'src/notes/**', 'src/verify/**',
      'src/explore/**', 'src/observability/**', 'package.json', 'package-lock.json', '.github/workflows/notes-evals.yml']);
    expect(ci.on.push.paths).toEqual(ci.on.pull_request.paths);
  });
});

describe('Explorar evals live run', () => {
  const workflow = parse(readFileSync('.github/workflows/explore-evals-live.yml', 'utf8'));
  const job = workflow.jobs.evals;
  const steps = job.steps as { name?: string; run?: string; uses?: string; if?: string }[];
  const runs = steps.map((s) => s.run ?? '').join('\n');
  it('runs only by hand, from main, without deploying, three times in the pod', () => {
    expect(Object.keys(workflow.on)).toEqual(['workflow_dispatch']);
    expect(job.if).toContain("github.ref == 'refs/heads/main'");
    expect(job.if).toContain("vars.AI_DEPLOY_ENABLED == 'true'");
    expect(workflow.permissions).toEqual({ 'id-token': 'write', contents: 'read' });
    expect(runs).not.toMatch(/kubectl apply|docker build|docker push|rollout/);
    expect(runs.match(/kubectl exec deployment\/ai-service/g)?.length).toBe(1);
    expect(runs).toContain('for run in 1 2 3');
    expect(runs).toContain('RUN_EXPLORE_EVALS=true node evals/explore/run-live.mjs');
    expect(runs).toContain('node evals/explore/run.mjs');
    expect(steps.find((s) => s.uses?.startsWith('actions/upload-artifact'))!.if).toBe('always()');
  });
  it('ships the eval and its corpus in the image without running them at build time', () => {
    const docker = readFileSync('Dockerfile', 'utf8');
    expect(docker).toContain('COPY --chown=node:node evals/explore ./evals/explore');
    expect(docker).toContain('COPY --chown=node:node spikes/embeddings/data ./spikes/embeddings/data');
    expect(readFileSync('.dockerignore', 'utf8')).toContain('!spikes/embeddings/data');
  });
});

describe('despliegue de observabilidad', () => {
  it('renderiza las credenciales sólo en el Secret opcional y las vacía al desactivar OTEL', async () => {
    const { renderSecret } = await import('../scripts/render-deployment.mjs');
    const template = readFileSync('k8s/secret.template.yaml', 'utf8');
    const env = { OTEL_ENABLED: 'true', AI_JUDGE_SAMPLE_RATE: '0.1',
      GRAFANA_OTLP_ENDPOINT: 'https://grafana.invalid', GRAFANA_OTLP_AUTHORIZATION: 'Basic prueba',
      LANGFUSE_PUBLIC_KEY: 'publica-prueba', LANGFUSE_SECRET_KEY: 'privada-prueba', LANGFUSE_BASE_URL: 'https://lf.invalid' };
    const cm = renderConfigMap(readFileSync('k8s/configmap.yaml', 'utf8'), env);
    expect(parse(cm).data).toMatchObject({ OTEL_ENABLED: 'true', AI_JUDGE_SAMPLE_RATE: '0.1', OTEL_TRACES_SAMPLER_ARG: '1' });
    expect(cm).not.toMatch(/Basic prueba|privada-prueba|lf\.invalid/);
    const secret = parse(renderSecret(template, env));
    expect(secret.stringData).toEqual({ OTEL_EXPORTER_OTLP_ENDPOINT: env.GRAFANA_OTLP_ENDPOINT,
      OTEL_EXPORTER_OTLP_AUTHORIZATION: env.GRAFANA_OTLP_AUTHORIZATION,
      LANGFUSE_PUBLIC_KEY: env.LANGFUSE_PUBLIC_KEY, LANGFUSE_SECRET_KEY: env.LANGFUSE_SECRET_KEY, LANGFUSE_BASE_URL: env.LANGFUSE_BASE_URL });
    expect(parse(readFileSync('k8s/deployment.yaml', 'utf8')).spec.template.spec.containers[0].envFrom)
      .toContainEqual({ secretRef: { name: secret.metadata.name, optional: true } });
    expect(Object.values(parse(renderSecret(template, { ...env, OTEL_ENABLED: 'false' })).stringData).every(v => v === '')).toBe(true);
    expect(() => renderSecret(template.replace('tds-group-2', 'default'), env)).toThrow('scope');
    const workflow = parse(readFileSync('.github/workflows/deploy.yml', 'utf8')).jobs.deploy;
    const step = workflow.steps.find((s: { name?: string }) => s.name?.startsWith('Render deployment'));
    for (const name of Object.keys(env).slice(2)) expect(step.env[name]).toBe('${{ secrets.' + name + ' }}');
    expect(workflow.env.AI_JUDGE_SAMPLE_RATE).toContain("|| '0'");
    expect(workflow.env.OTEL_ENABLED).toContain("|| 'false'");
  });
});

describe('validación de la observabilidad antes de aplicar', () => {
  const ok = { OTEL_ENABLED: 'true', GRAFANA_OTLP_ENDPOINT: 'https://grafana.invalid/otlp', GRAFANA_OTLP_AUTHORIZATION: 'Basic dGVzdA==' };
  const configmap = readFileSync('k8s/configmap.yaml', 'utf8');

  it('rechaza flags mal escritos sin llegar al pod', () => {
    expect(() => renderConfigMap(configmap, { OTEL_ENABLED: 'si' })).toThrow('OTEL_ENABLED');
    for (const rate of ['0,1', '1.5', '-0.1', 'abc']) expect(() => renderConfigMap(configmap, { AI_JUDGE_SAMPLE_RATE: rate })).toThrow('AI_JUDGE_SAMPLE_RATE');
    expect(parse(renderConfigMap(configmap, { OTEL_ENABLED: '', AI_JUDGE_SAMPLE_RATE: '' })).data).toMatchObject({ OTEL_ENABLED: 'false', AI_JUDGE_SAMPLE_RATE: '0' });
  });

  it('con OTEL activo exige Grafana y Langfuse completo o vacío, sin mostrar los valores', async () => {
    const { renderSecret } = await import('../scripts/render-deployment.mjs');
    const template = readFileSync('k8s/secret.template.yaml', 'utf8');
    expect(() => renderSecret(template, ok)).not.toThrow();
    expect(() => renderSecret(template, { ...ok, GRAFANA_OTLP_ENDPOINT: '' })).toThrow('GRAFANA_OTLP_ENDPOINT');
    expect(() => renderSecret(template, { ...ok, GRAFANA_OTLP_ENDPOINT: 'http://grafana.invalid' })).toThrow('GRAFANA_OTLP_ENDPOINT');
    expect(() => renderSecret(template, { ...ok, GRAFANA_OTLP_AUTHORIZATION: 'token-secreto' })).toThrow(/^GRAFANA_OTLP_AUTHORIZATION must be/);
    expect(() => renderSecret(template, { ...ok, LANGFUSE_PUBLIC_KEY: 'publica' })).toThrow('Langfuse requires');
    expect(() => renderSecret(template, { ...ok, LANGFUSE_PUBLIC_KEY: 'p', LANGFUSE_SECRET_KEY: 's', LANGFUSE_BASE_URL: 'http://lf.invalid' })).toThrow('LANGFUSE_BASE_URL');
    expect(() => renderSecret(template, { OTEL_ENABLED: 'false', LANGFUSE_PUBLIC_KEY: 'p' })).not.toThrow();
  });
});

describe('Notas deployment wiring', () => {
  const cmTemplate = readFileSync('k8s/configmap.yaml', 'utf8');
  const model = 'arn:aws:bedrock:us-east-2:123456789012:application-inference-profile/example';
  const explore = { EXPLORE_ENABLED: 'true', AWS_REGION: 'us-east-2', BEDROCK_CHAT_MODEL_ID: model };
  const verify = { ...explore, VERIFY_ENABLED: 'true' };
  type Step = { name?: string; run?: string; uses?: string; env?: Record<string, string> };
  const workflow = parse(readFileSync('.github/workflows/deploy.yml', 'utf8'));
  const steps = workflow.jobs.deploy.steps as Step[];
  it('keeps Notas off by default and never renders the context notes key into the ConfigMap', () => {
    const cm = parse(renderConfigMap(cmTemplate, { ...verify, CONTEXT_NOTES_API_KEY: 'notes-key-should-not-appear' }));
    expect(cm.data.NOTES_ENABLED).toBe('false');
    expect(JSON.stringify(cm)).not.toContain('notes-key-should-not-appear');
  });
  it('renders Notas only on top of Verificar', () => {
    expect(parse(renderConfigMap(cmTemplate, { ...verify, NOTES_ENABLED: 'true' })).data.NOTES_ENABLED).toBe('true');
    expect(() => renderConfigMap(cmTemplate, { ...explore, NOTES_ENABLED: 'true' })).toThrow('NOTES_ENABLED requires VERIFY_ENABLED=true');
    expect(() => renderConfigMap(cmTemplate, { ...verify, NOTES_ENABLED: 'si' })).toThrow('NOTES_ENABLED must be true or false');
    expect(parse(renderConfigMap(cmTemplate, { ...verify, NOTES_ENABLED: '' })).data.NOTES_ENABLED).toBe('false');
  });
  it('reads CONTEXT_NOTES_API_KEY from an optional Secret', () => {
    const env = parse(renderDeployment(template, image, sha, 'hash')).spec.template.spec.containers[0].env;
    expect(env.find((e: { name: string }) => e.name === 'CONTEXT_NOTES_API_KEY').valueFrom.secretKeyRef).toEqual({ name: 'ai-service-context-notes', key: 'api-key', optional: true });
  });
  it('fails activation early when AI_NOTES_ENABLED=true and the key is missing or short', () => {
    const preflight = steps.find((s) => s.name?.startsWith('Validate SHA and required settings'))!;
    expect(preflight.env!.CONTEXT_NOTES_API_KEY).toBe('${{ secrets.CONTEXT_NOTES_API_KEY }}');
    expect(preflight.run).toContain('AI_NOTES_ENABLED requires a CONTEXT_NOTES_API_KEY secret of at least 32 printable characters');
    expect(preflight.run).not.toMatch(/echo[^\n]*\$CONTEXT_NOTES_API_KEY/);
    expect(steps.indexOf(preflight)).toBeLessThan(steps.findIndex((s) => s.uses?.startsWith('aws-actions/configure')));
  });
  it('syncs the context notes key Secret from a file before applying, and requires it when Notas is on', () => {
    const sync = steps.findIndex((s) => s.name?.startsWith('Sync the context notes API key'));
    expect(sync).toBeGreaterThan(-1);
    expect(sync).toBeLessThan(steps.findIndex((s) => s.name?.startsWith('Apply only')));
    expect(steps[sync]!.env!.CONTEXT_NOTES_API_KEY).toBe('${{ secrets.CONTEXT_NOTES_API_KEY }}');
    expect(steps[sync]!.run).toContain('kubectl create secret generic ai-service-context-notes');
    expect(steps[sync]!.run).toContain('--from-file=api-key=');
    expect(steps[sync]!.run).not.toContain('--from-literal');
    expect(steps[sync]!.run).toContain('AI_NOTES_ENABLED requires the CONTEXT_NOTES_API_KEY secret');
    expect(steps[sync]!.run).toContain("trap 'rm -f");
    expect(workflow.jobs.deploy.env.NOTES_ENABLED).toBe("${{ vars.AI_NOTES_ENABLED || 'false' }}");
  });
  it('the preflight accepts only valid keys, under any regex engine (macOS and musl cap repeats at 255)', () => {
    const run = steps.find((s) => s.name?.startsWith('Validate SHA and required settings'))!.run!;
    const start = run.indexOf('# El valor nunca');
    const snippet = run.slice(start);
    const exec = (notes: string, key: string) => spawnSync('bash', ['-c', `set -euo pipefail\n${snippet}`],
      { env: { PATH: process.env.PATH ?? '', NOTES_ENABLED: notes, CONTEXT_NOTES_API_KEY: key }, encoding: 'utf8' });
    expect(start).toBeGreaterThan(-1);
    expect(exec('true', 'ab12'.repeat(16)).status).toBe(0);
    expect(exec('true', 'a'.repeat(512)).status).toBe(0);
    for (const bad of ['a'.repeat(31), 'a'.repeat(513), '', 'a'.repeat(31) + '"']) {
      const r = exec('true', bad);
      expect(r.status, `length ${bad.length}`).toBe(1);
      expect(r.stdout).toContain('AI_NOTES_ENABLED requires a CONTEXT_NOTES_API_KEY');
    }
    expect(exec('false', '').status).toBe(0);
  });
});
