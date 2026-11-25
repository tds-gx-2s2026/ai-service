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

if (process.argv[1]?.endsWith('/render-deployment.mjs')) {
  const { createHash } = await import('node:crypto');
  const hash = createHash('sha256').update(readFileSync('k8s/configmap.yaml')).digest('hex');
  writeFileSync(process.argv[2], renderDeployment(readFileSync('k8s/deployment.yaml', 'utf8'), process.env.IMAGE, process.env.IMAGE_TAG, hash));
}
