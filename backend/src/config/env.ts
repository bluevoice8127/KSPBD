/**
 * Environment configuration — validates all env vars at startup.
 * If a required var is missing, the process exits immediately with a clear message.
 */
export const env = {
  databaseUrl: requireEnv('DATABASE_URL'),
  port: parseInt(process.env.PORT ?? '4000', 10),
  nodeEnv: process.env.NODE_ENV ?? 'development',
  openaiApiKey: process.env.OPENAI_API_KEY ?? '',
  heartbeatTimeoutMinutes: parseInt(process.env.HEARTBEAT_TIMEOUT_MINUTES ?? '30', 10),
  seedOnStart: process.env.SEED_ON_START !== 'false',
  frontendUrl: process.env.FRONTEND_URL ?? 'http://localhost:5173',
} as const;

function requireEnv(key: string): string {
  const value = process.env[key];
  if (!value) {
    console.error(`[config] FATAL: required environment variable "${key}" is not set.`);
    process.exit(1);
  }
  return value;
}
