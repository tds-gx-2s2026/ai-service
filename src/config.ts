export interface Config {
  telemetry?: TelemetryConfig;
  port: number;
  version: string;
  explore?: { identityUrl: string; postUrl: string; region: string; modelId: string };
  /** Modo Verificar (#285). Requiere Explore habilitado (mismo modelo, Identity y Post). */
  verify?: { tavilyApiKey: string; dailySearches: number };
  /** Notas de contexto (#285). Requiere Verificar. */
  notes?: { apiKey: string };
}

export interface LangfuseConfig { baseUrl: string; authorization: string }

export interface TelemetryConfig {
  endpoint: string; authorization: string; ratio: number; environment: string;
  model: string; judgeRate: number; langfuse?: LangfuseConfig;
}

function fraction(value: string, name: string): number {
  const n = Number(value);
  if (!value.trim() || !Number.isFinite(n) || n < 0 || n > 1) throw new Error(`Invalid ${name}`);
  return n;
}

function httpsBase(raw: string, name: string): string {
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error(`Invalid ${name}`); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new Error(`Invalid ${name}`);
  return url.href.replace(/\/$/, '');
}

function loadTelemetry(env: NodeJS.ProcessEnv): TelemetryConfig | undefined {
  const enabled = env.OTEL_ENABLED === 'true';
  const model = env.BEDROCK_CHAT_MODEL_NAME ?? 'anthropic.claude-haiku-5-5';
  if (model.length > 128 || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*(?::[0-9]+)?$/.test(model)) throw new Error('Invalid BEDROCK_CHAT_MODEL_NAME');
  const judgeRate = fraction(env.AI_JUDGE_SAMPLE_RATE ?? '0', 'AI_JUDGE_SAMPLE_RATE');
  const { LANGFUSE_PUBLIC_KEY: pk, LANGFUSE_SECRET_KEY: sk, LANGFUSE_BASE_URL: url } = env;
  let langfuse: LangfuseConfig | undefined;
  if (pk || sk || url) {
    if (!enabled || !pk?.trim() || !sk?.trim() || !url) throw new Error('Langfuse requires OTEL_ENABLED and complete configuration');
    langfuse = { baseUrl: httpsBase(url, 'LANGFUSE_BASE_URL'), authorization: 'Basic ' + Buffer.from(pk + ':' + sk).toString('base64') };
  }
  if (!enabled) return undefined;
  const endpoint = httpsBase(env.OTEL_EXPORTER_OTLP_ENDPOINT ?? '', 'OTEL_EXPORTER_OTLP_ENDPOINT');
  const authorization = env.OTEL_EXPORTER_OTLP_AUTHORIZATION;
  if (!authorization || !/^Basic [A-Za-z0-9+/]+=*$/.test(authorization)) throw new Error('Invalid OTEL_EXPORTER_OTLP_AUTHORIZATION');
  const environment = env.OTEL_DEPLOYMENT_ENVIRONMENT ?? 'production';
  if (!/^[a-zA-Z0-9._-]{1,64}$/.test(environment)) throw new Error('Invalid OTEL_DEPLOYMENT_ENVIRONMENT');
  return { endpoint, authorization, ratio: fraction(env.OTEL_TRACES_SAMPLER_ARG ?? '1', 'OTEL_TRACES_SAMPLER_ARG'),
    environment, model, judgeRate, langfuse };
}

function loadVerify(env: NodeJS.ProcessEnv): Config['verify'] {
  const enabled = env.VERIFY_ENABLED ?? 'false';
  if (!['true', 'false'].includes(enabled)) throw new Error('VERIFY_ENABLED must be true or false');
  if (enabled === 'false') return undefined;
  const tavilyApiKey = env.TAVILY_API_KEY ?? '';
  // Nunca se incluye el valor en el mensaje de error.
  if (!/^tvly-[A-Za-z0-9_-]{8,}$/.test(tavilyApiKey)) throw new Error('Verify requires a valid TAVILY_API_KEY');
  const searches = env.VERIFY_DAILY_SEARCHES ?? '200';
  if (!/^\d{1,5}$/.test(searches)) throw new Error('VERIFY_DAILY_SEARCHES must be an integer between 0 and 99999');
  return { tavilyApiKey, dailySearches: Number(searches) };
}

function loadNotes(env: NodeJS.ProcessEnv, verifyOn: boolean): Config['notes'] {
  const enabled = env.NOTES_ENABLED ?? 'false';
  if (!['true', 'false'].includes(enabled)) throw new Error('NOTES_ENABLED must be true or false');
  if (enabled === 'false') return undefined;
  if (!verifyOn) throw new Error('NOTES_ENABLED requires VERIFY_ENABLED=true');
  const apiKey = env.CONTEXT_NOTES_API_KEY ?? '';
  // Nunca se incluye el valor en el mensaje de error.
  if (!/^[A-Za-z0-9._~+/=-]{32,512}$/.test(apiKey)) throw new Error('Notes requires a valid CONTEXT_NOTES_API_KEY');
  return { apiKey };
}

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const value = env.PORT ?? '3000';
  if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 65535) {
    throw new Error('PORT must be an integer between 1 and 65535');
  }
  const version = env.APP_VERSION || 'local';
  if (!/^[a-zA-Z0-9._-]{1,64}$/.test(version)) {
    throw new Error('APP_VERSION must contain 1-64 safe identifier characters');
  }
  const telemetry = loadTelemetry(env);
  const base = { port: Number(value), version, ...(telemetry && { telemetry }) };
  const enabled = env.EXPLORE_ENABLED ?? 'false';
  if (!['true', 'false'].includes(enabled)) throw new Error('EXPLORE_ENABLED must be true or false');
  if (enabled === 'false') {
    const verify = env.VERIFY_ENABLED ?? 'false';
    if (!['true', 'false'].includes(verify)) throw new Error('VERIFY_ENABLED must be true or false');
    if (verify === 'true') throw new Error('VERIFY_ENABLED requires EXPLORE_ENABLED=true');
    loadNotes(env, false);
    return base;
  }
  const verify = loadVerify(env);
  const notes = loadNotes(env, Boolean(verify));
  const region = env.BEDROCK_REGION || env.AWS_REGION || '';
  const modelId = env.BEDROCK_CHAT_MODEL_ID ?? '';
  if (!/^[a-z]{2}(?:-[a-z]+)+-\d$/.test(region) ||
      !/^arn:aws(?:-us-gov|-cn)?:bedrock:[a-z0-9-]+:\d{12}:application-inference-profile\/[a-zA-Z0-9]+$/.test(modelId)) {
    throw new Error('Explore requires a Bedrock application inference profile ARN and region');
  }
  if (modelId.split(':')[3] !== region) throw new Error('Bedrock profile region must match BEDROCK_REGION');
  const serviceUrl = (name: string): string => {
    const value = env[name] ?? '';
    let url: URL;
    try { url = new URL(value); } catch { throw new Error(`Invalid ${name}`); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
      throw new Error(`Invalid ${name}`);
    }
    return url.origin;
  };
  return { ...base, explore: {
    identityUrl: serviceUrl('IDENTITY_SERVICE_URL'), postUrl: serviceUrl('POST_SERVICE_URL'), region, modelId,
  }, ...(verify ? { verify } : {}), ...(notes ? { notes } : {}) };
}
