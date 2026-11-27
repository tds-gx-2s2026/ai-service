import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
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
