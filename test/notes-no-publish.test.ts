import { afterEach, describe, expect, it, vi } from 'vitest';
import { once } from 'node:events';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { createApp, shutdown } from '../src/server.js';

// Spec §5: ai-service only creates drafts; publishing is the app's job, with the user's JWT.
const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true })
  .flatMap((e) => e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]);
const sources = [...files('src'), ...files('scripts'), ...(existsSync('evals/notes') ? files('evals/notes') : [])]
  .filter((f) => /\.(ts|mjs)$/.test(f));

// Any `context-notes` (also when a path is built from segments) except the Secret name `ai-service-context-notes`.
const routeLike = /(?<!ai-service-)context-notes/;

const active: ReturnType<typeof createApp>[] = [];
afterEach(async () => {
  for (const app of active.splice(0)) { app.server.closeAllConnections(); if (app.server.listening) await shutdown(app.server, app.drain); }
});

describe('ai-service never publishes context notes', () => {
  it('ai-service has no client for the publish route', () => {
    for (const file of sources) expect(readFileSync(file, 'utf8'), file).not.toMatch(/\/publish\b|context-notes\/(?!drafts)/);
  });
  it('only post-drafts.ts talks to the context-notes routes, and only to create drafts', () => {
    const users = sources.filter((f) => routeLike.test(readFileSync(f, 'utf8')));
    expect(users).toEqual([join('src', 'notes', 'post-drafts.ts')]);
  });
  it('the route matcher catches a publish client but not the Secret name', () => {
    expect(routeLike.test('`/posts/${id}/context-notes/${draft}/publish`')).toBe(true);
    expect(routeLike.test("fetch('/posts/x/context-notes/y/publish')")).toBe(true);
    expect(routeLike.test(['posts', 'id', 'context-notes', 'd', 'publish'].join('/'))).toBe(true);
    expect(routeLike.test('secretKeyRef: { name: ai-service-context-notes }')).toBe(false);
  });
  it('the note drafter has no tools', () => {
    expect(readFileSync('src/notes/bedrock.ts', 'utf8')).not.toMatch(/toolConfig|toolSpec/);
  });
  it('no ai-service route publishes', async () => {
    const authenticate = vi.fn().mockResolvedValue('user');
    const notes = { authenticate, draft: vi.fn() };
    const app = createApp({ port: 3000, version: 'test' }, { authenticate, explore: vi.fn(), verify: vi.fn() }, undefined, notes);
    active.push(app);
    app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
    const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    const a = 'a'.repeat(24), b = 'b'.repeat(24);
    for (const path of [`/posts/${a}/context-notes/${b}/publish`, `/api/posts/${a}/context-notes/${b}/publish`,
      `/internal/posts/${a}/context-notes/drafts`, '/ai/notes/publish']) {
      const res = await fetch(url + path, { method: 'POST', headers: { authorization: 'Bearer user', 'content-type': 'application/json' }, body: '{}' });
      expect([404, 405], path).toContain(res.status);
    }
    expect(notes.draft).not.toHaveBeenCalled();
  });
});
