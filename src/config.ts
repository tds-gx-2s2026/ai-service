export interface Config {
  port: number;
  version: string;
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
  return { port: Number(value), version };
}
