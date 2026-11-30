import 'dotenv/config';

const recommendedPhase0Keys = [
  'PORT',
  'NODE_ENV',
  'FRONTEND_URL',
  'BACKEND_URL',
  'MONGODB_URI',
  'BETTER_AUTH_SECRET',
  'BETTER_AUTH_URL',
  'JWT_SECRET',
] as const;

export interface EnvValidationResult {
  missing: string[];
  configured: string[];
}

/**
 * Parses comma-separated allowed CORS/Better-Auth origins from `FRONTEND_URL` and `CORS_ORIGINS`.
 */
export function getAllowedOrigins(): string[] {
  const raw = [process.env.FRONTEND_URL, process.env.CORS_ORIGINS]
    .filter((v): v is string => Boolean(v && v.trim()))
    .join(',');

  const origins = raw
    .split(',')
    .map((origin) => origin.trim().replace(/\/+$/, ''))
    .filter(Boolean);

  if (origins.length === 0) {
    return ['http://localhost:3000'];
  }

  return Array.from(new Set(origins));
}

/**
 * Checks whether Phase 0/1 environment variables are present without logging secret values.
 */
export function validateEnv(): EnvValidationResult {
  const missing: string[] = [];
  const configured: string[] = [];

  for (const key of recommendedPhase0Keys) {
    const value = process.env[key];
    if (value && value.trim().length > 0) {
      configured.push(key);
    } else {
      missing.push(key);
    }
  }

  if (missing.length > 0) {
    console.warn(
      `[env] Missing recommended Phase 0/1 keys in backend/.env: ${missing.join(', ')}`,
    );
  }

  return { missing, configured };
}
