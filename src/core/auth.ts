import 'dotenv/config';
import { mongodbAdapter } from '@better-auth/mongo-adapter';
import { betterAuth } from 'better-auth';
import { symmetricDecrypt } from 'better-auth/crypto';
import { bearer, emailOTP, jwt } from 'better-auth/plugins';
import { getDb } from '../config/db.js';
import { getAllowedOrigins } from '../config/env.js';
import { sendOtpEmail } from './mailer.js';

export const authBaseUrl = (
  process.env.BETTER_AUTH_URL ||
  process.env.BACKEND_URL ||
  `http://localhost:${Number(process.env.PORT) || 5000}`
).replace(/\/+$/, '');

const isHttpsProduction =
  process.env.NODE_ENV === 'production' && authBaseUrl.startsWith('https://');

const googleClientId = process.env.GOOGLE_CLIENT_ID?.trim() || '';
const googleClientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim() || '';
export const isGoogleOAuthConfigured = Boolean(
  googleClientId && googleClientSecret,
);

/**
 * Better Auth instance backed by MongoDB with Email/Password, Bearer, JWT, and Google OAuth.
 */
export const auth = betterAuth({
  secret: process.env.BETTER_AUTH_SECRET,
  baseURL: authBaseUrl,
  // Omit `client` so standalone MongoDB instances (without a replica set)
  // do not fail multi-document OAuth transactions (`unable_to_create_user`).
  database: mongodbAdapter(getDb()),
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
  account: {
    accountLinking: {
      enabled: true,
      trustedProviders: ['google'],
    },
  },
  emailAndPassword: {
    enabled: true,
  },
  ...(isGoogleOAuthConfigured
    ? {
        socialProviders: {
          google: {
            clientId: googleClientId,
            clientSecret: googleClientSecret,
            prompt: 'select_account',
          },
        },
      }
    : {}),
  advanced: {
    ipAddress: {
      ipAddressHeaders: ['x-forwarded-for', 'x-real-ip', 'cf-connecting-ip'],
    },
    ...(isHttpsProduction
      ? {
          defaultCookieAttributes: {
            sameSite: 'none' as const,
            secure: true,
          },
        }
      : {}),
  },
  rateLimit: {
    window: 60,
    max: 100,
    customRules: {
      '/sign-in/email': { window: 10, max: 10 },
      '/sign-up/email': { window: 10, max: 10 },
      '/email-otp/send-verification-otp': { window: 60, max: 12 },
      '/forget-password/email-otp': { window: 60, max: 8 },
      '/email-otp/verify-email': { window: 60, max: 15 },
      '/email-otp/reset-password': { window: 60, max: 10 },
    },
  },
  plugins: [
    bearer(),
    jwt(),
    emailOTP({
      otpLength: 6,
      expiresIn: 600,
      allowedAttempts: 5,
      sendVerificationOnSignUp: true,
      async sendVerificationOTP({ email, otp, type }) {
        await sendOtpEmail({ to: email, otp, type });
      },
    }),
  ],
});

/**
 * Checks MongoDB `jwks` keys against the active `BETTER_AUTH_SECRET` on startup.
 * If a key was encrypted by a previous secret, removes it so Better Auth
 * regenerates a valid keypair cleanly instead of failing `get-session` / `token`.
 */
export async function ensureJwksMatchesSecret(): Promise<void> {
  const secret = process.env.BETTER_AUTH_SECRET?.trim();
  if (!secret) return;
  try {
    const col = getDb().collection('jwks');
    const docs = await col.find({}).toArray();
    for (const doc of docs) {
      if (typeof doc.privateKey !== 'string' || !doc.privateKey) continue;
      try {
        await symmetricDecrypt({ key: secret, data: doc.privateKey });
      } catch {
        await col.deleteOne({ _id: doc._id });
        console.warn(
          '[auth] Removed stale JWKS key encrypted with a previous BETTER_AUTH_SECRET.',
        );
      }
    }
  } catch {
    // Ignore if DB is not connected yet
  }
}
