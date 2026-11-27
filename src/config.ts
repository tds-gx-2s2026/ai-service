export interface Config {
  port: number;
  version: string;
  explore?: { identityUrl: string; postUrl: string; region: string; modelId: string };
  /** Modo Verificar (#285). Requiere Explore habilitado (mismo modelo, Identity y Post). */
  verify?: { tavilyApiKey: string; dailySearches: number };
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

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const value = env.PORT ?? '3000';
  if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 65535) {
    throw new Error('PORT must be an integer between 1 and 65535');
  }
  const version = env.APP_VERSION || 'local';
  if (!/^[a-zA-Z0-9._-]{1,64}$/.test(version)) {
    throw new Error('APP_VERSION must contain 1-64 safe identifier characters');
  }
  const enabled = env.EXPLORE_ENABLED ?? 'false';
  if (!['true', 'false'].includes(enabled)) throw new Error('EXPLORE_ENABLED must be true or false');
  if (enabled === 'false') {
    const verify = env.VERIFY_ENABLED ?? 'false';
    if (!['true', 'false'].includes(verify)) throw new Error('VERIFY_ENABLED must be true or false');
    if (verify === 'true') throw new Error('VERIFY_ENABLED requires EXPLORE_ENABLED=true');
    return { port: Number(value), version };
  }
  const verify = loadVerify(env);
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
  return { port: Number(value), version, explore: {
    identityUrl: serviceUrl('IDENTITY_SERVICE_URL'), postUrl: serviceUrl('POST_SERVICE_URL'), region, modelId,
  }, ...(verify ? { verify } : {}) };
}
