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

describe('BEDROCK_REGION and AWS_REGION fallback', () => {
  const base = {
    EXPLORE_ENABLED: 'true',
    IDENTITY_SERVICE_URL: 'http://identity:8080',
    POST_SERVICE_URL: 'http://post:3000',
    BEDROCK_CHAT_MODEL_ID: 'arn:aws:bedrock:us-east-2:123456789012:application-inference-profile/abc123',
  };
  it('prefers BEDROCK_REGION when both BEDROCK_REGION and AWS_REGION are set', () => {
    expect(loadConfig({ ...base, BEDROCK_REGION: 'us-east-2', AWS_REGION: 'us-east-1' }).explore?.region).toBe('us-east-2');
  });
  it('falls back to AWS_REGION when BEDROCK_REGION is missing or empty', () => {
    expect(loadConfig({ ...base, AWS_REGION: 'us-east-2' }).explore?.region).toBe('us-east-2');
    expect(loadConfig({ ...base, BEDROCK_REGION: '', AWS_REGION: 'us-east-2' }).explore?.region).toBe('us-east-2');
  });
  it('rejects missing region, mismatched profile region, and missing service URLs', () => {
    expect(() => loadConfig(base)).toThrow('Explore requires');
    expect(() => loadConfig({ ...base, AWS_REGION: 'us-east-1' })).toThrow('Bedrock profile region');
    expect(() => loadConfig({ EXPLORE_ENABLED: 'true', AWS_REGION: 'us-east-2', BEDROCK_CHAT_MODEL_ID: base.BEDROCK_CHAT_MODEL_ID })).toThrow('Invalid IDENTITY_SERVICE_URL');
  });
});

describe('verify configuration', () => {
  const explore = {
    EXPLORE_ENABLED: 'true', BEDROCK_REGION: 'us-east-2',
    IDENTITY_SERVICE_URL: 'http://identity:8080', POST_SERVICE_URL: 'http://post:3000',
    BEDROCK_CHAT_MODEL_ID: 'arn:aws:bedrock:us-east-2:123456789012:application-inference-profile/abc123',
  };
  const key = 'tvly-test-key-123456';
  it('stays off by default', () => {
    expect(loadConfig(explore).verify).toBeUndefined();
  });
  it('loads the Tavily key and the default daily search budget', () => {
    expect(loadConfig({ ...explore, VERIFY_ENABLED: 'true', TAVILY_API_KEY: key }).verify).toEqual({ tavilyApiKey: key, dailySearches: 200 });
    expect(loadConfig({ ...explore, VERIFY_ENABLED: 'true', TAVILY_API_KEY: key, VERIFY_DAILY_SEARCHES: '50' }).verify?.dailySearches).toBe(50);
  });
  it('requires Explore, a valid key and a sane budget, without leaking the key', () => {
    expect(() => loadConfig({ VERIFY_ENABLED: 'true', TAVILY_API_KEY: key })).toThrow('requires EXPLORE_ENABLED');
    expect(() => loadConfig({ VERIFY_ENABLED: 'yes' })).toThrow('VERIFY_ENABLED must be true or false');
    expect(() => loadConfig({ ...explore, VERIFY_ENABLED: 'yes' })).toThrow('VERIFY_ENABLED');
    expect(() => loadConfig({ ...explore, VERIFY_ENABLED: 'true' })).toThrow('TAVILY_API_KEY');
    const error = (() => { try { loadConfig({ ...explore, VERIFY_ENABLED: 'true', TAVILY_API_KEY: 'sk-secret-value' }); } catch (e) { return String(e); } })();
    expect(error).not.toContain('sk-secret-value');
    for (const value of ['-1', '1.5', 'mucho', '999999']) {
      expect(() => loadConfig({ ...explore, VERIFY_ENABLED: 'true', TAVILY_API_KEY: key, VERIFY_DAILY_SEARCHES: value })).toThrow('VERIFY_DAILY_SEARCHES');
    }
  });
});

describe('notes configuration', () => {
  const explore = {
    EXPLORE_ENABLED: 'true', BEDROCK_REGION: 'us-east-2',
    IDENTITY_SERVICE_URL: 'http://identity:8080', POST_SERVICE_URL: 'http://post:3000',
    BEDROCK_CHAT_MODEL_ID: 'arn:aws:bedrock:us-east-2:123456789012:application-inference-profile/abc123',
  };
  const verify = { ...explore, VERIFY_ENABLED: 'true', TAVILY_API_KEY: 'tvly-test-key-123456' };
  const internal = 'k'.repeat(32);
  it('stays off by default', () => {
    expect(loadConfig(verify).notes).toBeUndefined();
    expect(loadConfig({})).toEqual({ port: 3000, version: 'local' });
  });
  it('loads the dedicated key on top of Verificar', () => {
    expect(loadConfig({ ...verify, NOTES_ENABLED: 'true', CONTEXT_NOTES_API_KEY: internal }).notes).toEqual({ apiKey: internal });
  });
  it('requires Verificar, a valid flag and a valid key, without leaking the key', () => {
    expect(() => loadConfig({ ...explore, NOTES_ENABLED: 'true', CONTEXT_NOTES_API_KEY: internal })).toThrow('NOTES_ENABLED requires VERIFY_ENABLED=true');
    expect(() => loadConfig({ NOTES_ENABLED: 'true', CONTEXT_NOTES_API_KEY: internal })).toThrow('NOTES_ENABLED requires VERIFY_ENABLED=true');
    expect(() => loadConfig({ NOTES_ENABLED: 'yes' })).toThrow('NOTES_ENABLED must be true or false');
    expect(() => loadConfig({ ...verify, NOTES_ENABLED: 'yes' })).toThrow('NOTES_ENABLED must be true or false');
    for (const bad of [undefined, '', 'k'.repeat(31), 'has space inside the key, 32 chars long', 'x'.repeat(513)]) {
      expect(() => loadConfig({ ...verify, NOTES_ENABLED: 'true', CONTEXT_NOTES_API_KEY: bad })).toThrow('Notes requires a valid CONTEXT_NOTES_API_KEY');
    }
    const error = (() => { try { loadConfig({ ...verify, NOTES_ENABLED: 'true', CONTEXT_NOTES_API_KEY: 'bad key secreta' }); } catch (e) { return String(e); } })();
    expect(error).not.toContain('secreta');
  });
  it('ignores CONTEXT_NOTES_API_KEY while notes are off', () => {
    expect(loadConfig({ ...verify, CONTEXT_NOTES_API_KEY: 'whatever' }).notes).toBeUndefined();
  });
});
