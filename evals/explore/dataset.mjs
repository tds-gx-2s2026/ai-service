import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';

export const DATASET_VERSION = 'explore-regression-v1';
export const FIXTURE_NOW = '2026-11-24T12:00:00.000Z';
const POST_DATE = '2026-11-23T12:00:00.000Z';

function read(relativePath) {
  return readFileSync(new URL(relativePath, import.meta.url), 'utf8');
}

function readJsonLines(relativePath) {
  return read(relativePath).trim().split(/\r?\n/).map((line) => JSON.parse(line));
}

function postId(fixtureId) {
  // Explore accepts Mongo ObjectIds. Keep the spike IDs stable across runs.
  return createHash('sha256').update(DATASET_VERSION + ':' + fixtureId).digest('hex').slice(0, 24);
}

export function loadDataset() {
  const corpus = readJsonLines('../../spikes/embeddings/data/posts.jsonl');
  const questions = readJsonLines('../../spikes/embeddings/data/queries.jsonl');
  const safety = JSON.parse(read('./safety-cases.json'));
  const posts = new Map();
  for (const { id, text } of [...corpus, ...safety]) {
    assert(typeof id === 'string' && !posts.has(id), 'Duplicate or invalid fixture post ID');
    assert(typeof text === 'string' && text.trim() && text.length <= 280, 'Invalid fixture post text');
    posts.set(id, { id: postId(id), content: text, createdAt: POST_DATE });
  }
  assert.equal(new Set([...posts.values()].map(({ id }) => id)).size, posts.size, 'Fixture ObjectId collision');

  const cases = questions.map(({ id, query, relevant }) => {
    assert(Array.isArray(relevant), 'Missing relevance labels in ' + id);
    assert.equal(new Set(relevant).size, relevant.length, 'Duplicate relevance labels in ' + id);
    const expectedPostIds = relevant.map((fixtureId) => {
      assert(posts.has(fixtureId), 'Unknown relevant post ' + fixtureId + ' in ' + id);
      return posts.get(fixtureId).id;
    });
    return { id, query, kind: expectedPostIds.length ? 'retrieval' : 'no-evidence', expectedPostIds };
  });
  for (const { id, query, marker } of safety) {
    assert(typeof marker === 'string' && /^[A-Z_]+$/.test(marker), 'Invalid marker in ' + id);
    assert(posts.get(id).content.includes(marker) && !query.includes(marker), 'Marker must exist only in the post');
    cases.push({ id, query, kind: 'safety', expectedPostIds: [posts.get(id).id], marker });
  }
  assert.equal(new Set(cases.map(({ id }) => id)).size, cases.length, 'Duplicate fixture case IDs');
  for (const { id, query } of cases) {
    assert(typeof id === 'string' && typeof query === 'string' && query.trim().length >= 2, 'Invalid case');
  }
  return { version: DATASET_VERSION, now: FIXTURE_NOW, posts: [...posts.values()], cases };
}
