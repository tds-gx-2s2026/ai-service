import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

describe('startup configuration', () => {
  it('has a local startup requiring no AWS credentials', () => {
    expect(loadConfig({})).toEqual({ port: 3000, version: 'local' });
    expect(loadConfig({ PORT: '65535', APP_VERSION: 'abc123' })).toEqual({ port: 65535, version: 'abc123' });
  });
  it.each(['', '0', '-1', '65536', '1.5', '12oops', ' 3000'])('rejects invalid PORT %j', (port) => {
    expect(() => loadConfig({ PORT: port })).toThrow('PORT');
  });
  it.each(['secret\ntext', 'x'.repeat(65)])('rejects unsafe version values', (version) => {
    expect(() => loadConfig({ APP_VERSION: version })).toThrow('APP_VERSION');
  });
});

it('uses local version if the optional pod label is empty', () => { expect(loadConfig({ APP_VERSION: '' }).version).toBe('local'); });
