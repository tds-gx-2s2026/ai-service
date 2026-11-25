import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
// Deployment renderer is shared with the actual CD workflow.
// @ts-expect-error JavaScript deployment script is intentionally outside tsc build.
import { renderDeployment } from '../scripts/render-deployment.mjs';
const template = readFileSync('k8s/deployment.yaml', 'utf8');
const image = '123456789012.dkr.ecr.us-east-2.amazonaws.com/tds-group-2/ai-service';
const sha = 'a'.repeat(40);
describe('release deployment rendering', () => {
  it('deploys the exact version inside namespace and quota, with no cloud credentials', () => {
    const d = parse(renderDeployment(template, image, sha, 'hash'));
    expect(d.metadata.namespace).toBe('tds-group-2');
    expect(d.spec.template.spec.containers[0].image).toBe(`${image}:${sha}`);
    expect(d.spec.template.metadata.labels['app.kubernetes.io/version']).toBe(sha);
    expect(d.spec.template.metadata.annotations['checksum/config']).toBe('hash');
    expect(d.spec.strategy.type).toBe('Recreate');
    expect(d.spec.template.spec.automountServiceAccountToken).toBe(false);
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
