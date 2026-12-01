# api.aifeedhq.com — Shared SaaS Backend API

Shared TypeScript + ESM backend serving **`app.aifeedhq.com`** (Next.js SaaS Web App) and **`mobile.aifeedhq.com`** (React Native Mobile App).

## Tech Stack

- **Runtime & Framework:** Node.js, Express `^5.3.0`, TypeScript `^7.0.2` (`"type": "module"`)
- **Database & Cache:** MongoDB (`mongodb` `^7.9.1`, `mongoose` `^9.12.3`), Redis (`redis` `^6.4.0`) for distributed locks, caching, and rate limiting
- **Auth & Security:** Better Auth `^1.7.27` (`@better-auth/mongo-adapter`), JWT (`jose` `^6.2.18`), Email OTP via SMTP (`nodemailer` `^10.6.2`), Google OAuth with trusted account linking, and AES-256-GCM credential encryption (`src/core/crypto.ts`)
- **AI, Media & Storage:** `googleapis` (Google Sheets & Docs "AI Brain"), `msedge-tts`, `FFmpeg`, and zero-dependency Cloudflare R2 / S3 AWS SigV4 upload (`src/core/storage.ts`)
- **Channels & Billing:** Unified `SocialChannel` adapters across 6 platforms + `EPS` (BDT) & `Stripe` (USD) billing gateways
- **Background Workers:** `node-cron` scheduler (`src/workers/scheduler.ts`) with standalone worker entrypoint (`src/worker.ts`) and Redis lock coordination

## Architecture (`src/`)

Feature-Based Modular MVC (`*.model.ts`, `*.view.ts`, `*.controller.ts`, `*.service.ts`, `*.routes.ts`):

- **`src/modules/`:** `admin`, `auth`, `billing`, `channels`, `content`, `google`, `interactions`, `posts`, `profile`, `tenants`, `webhooks`, `workspaces`
- **`src/channels/`:** `facebook.adapter.ts`, `instagram.adapter.ts`, `linkedin.adapter.ts`, `pinterest.adapter.ts`, `x.adapter.ts`, `tiktok.adapter.ts`, `registry.ts`, `types.ts`
- **`src/core/`:**
  - `auth.ts` — Better Auth instance, Google OAuth, Email OTP, JWT/Bearer plugins, and `ensureJwksMatchesSecret()` startup check
  - `locks.ts` — Redis-backed distributed worker locks with local fallback
  - `mailer.ts` — Nodemailer SMTP transport for OTP verification and password resets
  - `storage.ts` — Cloudflare R2 / S3 SigV4 object storage uploader
  - `metaWebhook.ts`, `crypto.ts`, `errors.ts`, `userLookup.ts`
- **`src/middleware/`:** `requireAuth.ts`, `requireTenant.ts`, `rbac.ts`, `rateLimit.ts`
- **`src/index.ts` & `src/worker.ts`:** HTTP API server (supports `--worker` flag) and dedicated background worker process

## Key API Routes

- **System:** `GET /`, `GET /health`
- **Better Auth:** `/api/auth/*` (Email/Password, Google OAuth `/api/auth/callback/google`, Email OTP, JWT `/api/auth/token`, Session `/api/auth/get-session`)
- **Canonical v1 (`/api/v1/*`):**
  - `GET /api/v1/auth/providers` — Public OAuth availability (`{ google: boolean }`)
  - `GET /api/v1/me`, `GET|PATCH /api/v1/profile`
  - `/api/v1/tenants/*`, `/api/v1/workspaces/*`, `/api/v1/channels/*`
  - `/api/v1/posts/*` (including `POST /api/v1/posts/schedule`, `GET /api/v1/posts/metrics`, `POST /api/v1/posts/sync`)
  - `/api/v1/logs/*`, `/api/v1/billing/*`, `/api/v1/admin/*`, `/api/v1/webhooks/*`

## Environment Variables

Copy `.env.example` to `.env` and fill in your credentials (never commit `.env`):

- **Server, MongoDB & Auth:** `PORT`, `NODE_ENV`, `FRONTEND_URL`, `BACKEND_URL`, `CORS_ORIGINS`, `MONGODB_URI`, `MONGODB_DB_NAME`, `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `JWT_SECRET`, `ENCRYPTION_KEY`, `REDIS_URL`
- **Google OAuth:** `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` (Callback URL: `<BETTER_AUTH_URL>/api/auth/callback/google`)
- **SMTP Email:** `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`
- **Google Workspace & AI/Media:** `GOOGLE_SERVICE_ACCOUNT_EMAIL`, `GOOGLE_PRIVATE_KEY`, `OPENROUTER_API_KEY`, `GEMINI_API_KEY`, `DEEPSEEK_API_KEY`, `RUNWARE_API_KEY`, `ELEVENLABS_API_KEY`
- **Social Platforms:** `META_*`, `LINKEDIN_*`, `X_*`, `PINTEREST_*`, `TIKTOK_*`
- **Billing & Object Storage:** `EPS_*`, `STRIPE_*`, `OBJECT_STORAGE_*` / `S3_*`

## Local Development

```bash
npm install
npm run check:env
npm run dev
```

Run the standalone background worker separately if needed:

```bash
npm run worker
```

### Scripts

- `npm run dev` — Start TypeScript API server in watch mode (`tsx watch src/index.ts`)
- `npm run worker` — Start standalone worker process (`tsx watch src/worker.ts`)
- `npm run typecheck` — Run `tsc --noEmit`
- `npm run build` — Compile ESM output into `dist/`
- `npm run start` — Start compiled server (`node dist/index.js`)
- `npm run start:worker` — Start compiled worker (`node dist/worker.js`)
- `npm run check:env` — Validate env keys, MongoDB connectivity, and `FFmpeg`
- `npm test` — Run `typecheck` and all 6 integration test suites (`slice2`–`slice6` + `auth-otp-profile-metrics`)

## Docker & Coolify Deployment

The included `Dockerfile` uses a multi-stage `node:22-bookworm-slim` build with `FFmpeg` installed in the runtime image (`EXPOSE 5000`, `CMD ["node", "dist/index.js"]`):

- **Build Pack:** `Dockerfile` (`npm ci --include=dev` in builder stage)
- **Exposed Port:** `5000`
- **Environment Variables in Coolify:** Keep `NODE_ENV=production` and all secrets as **Runtime Only** (uncheck `Available at Buildtime`). Set `FRONTEND_URL=https://app.aifeedhq.com` and `BACKEND_URL` / `BETTER_AUTH_URL` / `PUBLIC_BASE_URL=https://api.aifeedhq.com`.
- **Auto Deploy:** Enable `Auto Deploy` in Coolify with the GitHub App (`master` branch) for automatic live updates on `git push`.
