import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
const workflow = parse(readFileSync('.github/workflows/deploy.yml', 'utf8'));
const steps = workflow.jobs.deploy.steps;
const gate = steps.find((step: { name?: string }) => step.name?.startsWith('Require successful'));
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
const sha = 'a'.repeat(40);
const good = { id: 1, head_sha: sha, head_branch: 'main', event: 'push', status: 'completed', conclusion: 'success' };
function verify(runs: unknown[], ref = 'refs/heads/main', head = sha) {
  const github = { paginate: vi.fn().mockResolvedValue(runs), rest: { actions: { listWorkflowRuns: vi.fn() }, repos: { getCommit: vi.fn().mockResolvedValue({ data: { sha: head } }) } } };
  return new AsyncFunction('github', 'context', 'process', gate.with.script)(github,
    { eventName: 'workflow_dispatch', ref, repo: { owner: 'team', repo: 'ai-service' } }, { env: { IMAGE_TAG: sha } });
}
describe('new-image deployment authorization', () => {
  it('accepts only the exact successful push CI on main', async () => { await expect(verify([good])).resolves.toBeUndefined(); });
  it.each([
    [], [{ ...good, head_sha: 'b'.repeat(40) }], [{ ...good, event: 'pull_request' }],
    [{ ...good, head_branch: 'feature' }], [{ ...good, status: 'in_progress', conclusion: null }],
    [{ ...good, conclusion: 'failure' }], [good, { ...good, id: 2, status: 'queued', conclusion: null }],
  ])('blocks missing, mismatched, non-push, pending or failed CI', async (...runs) => {
    await expect(verify(runs)).rejects.toThrow('exact release SHA');
  });
  it('rejects manual releases from a feature ref', async () => { await expect(verify([good], 'refs/heads/feature')).rejects.toThrow('main'); });
  it('checks CI before untrusted checkout/AWS and keeps rollback image verification', () => {
    expect(steps.indexOf(gate)).toBeLessThan(steps.findIndex((s: { uses?: string }) => s.uses?.startsWith('actions/checkout')));
    expect(steps.indexOf(gate)).toBeLessThan(steps.findIndex((s: { uses?: string }) => s.uses?.startsWith('aws-actions/configure')));
    expect(gate.if).toBe("env.IS_ROLLBACK != 'true'");
    expect(workflow.jobs.deploy.if).toContain("github.ref == 'refs/heads/main'");
    const image = steps.find((s: { name?: string }) => s.name?.startsWith('Build immutable'));
    expect(image.run).toContain('docker manifest inspect'); expect(image.run).toContain('Rollback image does not exist');
  });
});

it('keeps base-version rollback compatible with the older ConfigMap renderer', () => {
  const render = steps.find((s: { name?: string }) => s.name?.startsWith('Render deployment'));
  expect(render.run).toContain('if [ ! -f "$RUNNER_TEMP/configmap.yaml" ]');
  expect(render.run).toContain('cp k8s/configmap.yaml "$RUNNER_TEMP/configmap.yaml"');
});

it('rejects an old successful CI rerun after main advances', async () => {
  await expect(verify([good], 'refs/heads/main', 'b'.repeat(40))).rejects.toThrow('current main HEAD');
});
