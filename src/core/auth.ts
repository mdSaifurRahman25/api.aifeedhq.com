import 'dotenv/config';
import { mongodbAdapter } from '@better-auth/mongo-adapter';
import { betterAuth } from 'better-auth';
import { bearer, jwt } from 'better-auth/plugins';
import { getDb, getMongoClient } from '../config/db.js';
import { getAllowedOrigins } from '../config/env.js';

export const authBaseUrl = (
  process.env.BETTER_AUTH_URL ||
  process.env.BACKEND_URL ||
  `http://localhost:${Number(process.env.PORT) || 5000}`
).replace(/\/+$/, '');

const isHttpsProduction =
  process.env.NODE_ENV === 'production' && authBaseUrl.startsWith('https://');

/**
 * Better Auth instance backed by MongoDB with Email/Password, Bearer, and JWT plugins.
 */
export const auth = betterAuth({
  secret: process.env.BETTER_AUTH_SECRET,
  baseURL: authBaseUrl,
  database: mongodbAdapter(getDb(), {
    client: getMongoClient(),
  }),
  trustedOrigins: getAllowedOrigins(),
  user: {
    additionalFields: {
      platformRole: {
        type: 'string',
        required: false,
        defaultValue: 'USER',
        input: false,
      },
    },
  },
  emailAndPassword: {
    enabled: true,
  },
  ...(isHttpsProduction
    ? {
        advanced: {
          defaultCookieAttributes: {
            sameSite: 'none' as const,
            secure: true,
          },
        },
      }
    : {}),
  plugins: [bearer(), jwt()],
});
