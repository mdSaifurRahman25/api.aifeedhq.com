# AGENTS.md

Development instructions, architecture conventions, and verification workflow for coding agents working on `api.aifeedhq.com`.

> **Important Boundary:** Keep `AGENTS.md` strictly for coding-agent development instructions and build workflow. Live client AI brand personas, content guidelines, and comment/inbox reply policies live in each workspace's in-app **Workspace AI Brain** (`aiBrainText`, defaulting to `aiBrainSource: 'in_app'`), and global visual defaults live in Super Admin `PlatformSettings.globalImageBrain` — never hardcode client prompts in source files or this document.

---

## 1. Service Overview

Shared multi-tenant Express 5 + TypeScript ESM backend (`src/`) powering `app.aifeedhq.com`, `mobile.aifeedhq.com`, and background workers:

- **Auth & Multi-Tenancy:** Better Auth + `@better-auth/mongo-adapter`, JWT (`jose` + JWKS), Email OTP, OAuth (`src/core/auth.ts`, `src/modules/auth/`), `requireAuth`, `requireTenantContext` (`X-Tenant-Id`), and 5-role RBAC (`USER`, `PLATFORM_OPERATOR`, `SUPER_ADMIN`, `TENANT_ADMIN`, `TENANT_MEMBER`).
- **Social Channels & Publishing (`src/channels/`):** Unified `SocialChannel` adapter registry supporting all 6 platforms (`facebook`, `instagram`, `linkedin`, `pinterest`, `x`, `tiktok`) plus Meta & TikTok HMAC-verified webhooks (`src/modules/webhooks/`).
- **AI Content, Motion Reels & TTS Engine (`src/modules/content/`):**
  - `textGenerator.service.ts`: Multi-provider LLM (`openrouter`, `gemini`, `deepseek`) with programmatic rotated `Global Image AI Brain` (`#1`–`#84`) that never overwrites `Workspace AI Brain` rules.
  - `imageGenerator.service.ts`: Runware & Gemini Imagen generation with prompt sanitization.
  - `tts.service.ts`: Multi-engine TTS & voice cloning (`edge-tts`, `zeotool`, `fish-audio`, `elevenlabs`) with per-workspace white-label brand voice overrides (`resolveWorkspaceVoiceOverride`), automatic WAV normalization via FFmpeg for ZeoTool `/voice-clones`, and `ZEOTOOL_BASE_URL` relay support.
  - `ffmpeg.service.ts` & `financeLibrary.ts`: 80 built-in 2D animated character & finance/general motion-graphic scenes, CapCut-style multi-track Reel animation rendering (`zoom_in`/`zoom_out`, directional enter animations, `fontSizePx`, `colorTuning`), 8-theme non-uniform image headline overlays, and `240_000ms` timeout protection.
- **Distributed Workers & Storage:** `node-cron` scheduler (`src/workers/scheduler.ts`), Redis distributed locks (`src/core/locks.ts`), stale `'Processing'` crash recovery in `claimNextDuePostJob` (when `workerLockUntil` expires), Cloudflare R2 / S3 SigV4 storage (`src/core/storage.ts`) with `PUBLIC_BASE_URL` / `BACKEND_URL` / `BETTER_AUTH_URL` fallback, and hourly retention cleanup (`mediaCleanup.service.ts`).

---

## 2. Repository Structure

- `src/app.ts` — Express 5 app assembly, CORS, Better Auth handler (`/api/auth/*splat`), `/api/v1/*` canonical routes, legacy `/api/*` aliases, `/health`, `/uploads`.
- `src/index.ts` — HTTP server entrypoint (also supports `--worker`).
- `src/worker.ts` — Standalone background worker entrypoint (`npm run worker` / `npm run start:worker`).
- `src/config/` — `db.ts` (MongoDB/Mongoose), `env.ts` (allowed origins), `redis.ts` (Redis client + rate limiting).
- `src/core/` — `auth.ts`, `crypto.ts`, `errors.ts` (`AppError`, `sendApiSuccess`, `sendControllerError`), `locks.ts`, `mailer.ts`, `metaWebhook.ts`, `storage.ts`, `timezone.ts`, `userLookup.ts`.
- `src/middleware/` — `rateLimit.ts`, `rbac.ts`, `requireAuth.ts`, `requireTenant.ts`.
- `src/modules/<feature>/` — Modular MVC layout (`*.model.ts`, `*.view.ts`, `*.controller.ts`, `*.service.ts`, `*.routes.ts`):
  - `admin`, `auth`, `billing` (`eps.service.ts`, `stripe.service.ts`, `quota.service.ts`), `channels`, `content`, `google` (`sheets.service.ts`, legacy `brain.service.ts`), `interactions`, `posts` (`metaPublisher.service.ts`, motion reel preview/render routes), `profile` (`character-pose` upload/serve), `tenants`, `webhooks`, `workspaces`.
- `src/tests/` — `slice2-rbac.test.ts` through `slice6-pinterest-tiktok-storage.test.ts` + `auth-otp-profile-metrics.test.ts`.
- `assets/fonts/` — Bundled Bengali (`Hind Siliguri`) and Latin fonts copied into Docker image (`Dockerfile`).

---

## 3. Coding Rules & Guardrails

- **ESM Import Extensions:** `tsconfig.json` uses `"module": "NodeNext"` and `"moduleResolution": "NodeNext"` (`"type": "module"` in `package.json`). Always use `.js` extensions on relative imports in `src/**/*.ts`.
- **Approved Stack & Permission Rule:** Approved core stack is Node.js, TypeScript, Express 5, MongoDB (Mongoose), Redis, `jose`, `better-auth`, `googleapis`, `msedge-tts`, `node-cron`, `nodemailer`, `stripe`, and system `ffmpeg`. Always ask the user for **explicit prior permission** before installing any new npm dependency or unapproved service/SDK.
- **Protect Secrets:** NEVER read, print, commit, or hardcode `.env` values, `.env.example` secrets, API keys, service account private keys, or Meta/Stripe/EPS credentials.
- **Shared Atlas DB Safety (`DISABLE_CRON`):** If local development shares the production MongoDB database, set `DISABLE_CRON=true` in local `.env` so local `nodemon`/`tsx` processes never claim production `QUEUED` jobs or write `http://localhost:5000/uploads/...` URLs.
- **Upstream Errors:** Wrap external provider failures (ZeoTool, Runware, Fish Audio, ElevenLabs, Meta) in `AppError(..., status, 'UPSTREAM_PROVIDER_ERROR')` so `sendControllerError` surfaces actionable error details rather than masking them behind generic `500` fallbacks.
- **Do Not Inspect Artifacts:** Do not read `node_modules/` or `dist/`.

---

## 4. Development & Verification Commands

Run from `f:\.RealWorldProjects\api.aifeedhq.com`:
- `npm run dev` — Start watch-mode API server (`tsx watch src/index.ts`).
- `npm run worker` — Start standalone worker process (`tsx watch src/worker.ts`).
- `npm run typecheck` — TypeScript check (`tsc --noEmit`).
- `npm run build` — Compile ESM output to `dist/` (`tsc`).
- `npm run check:env` — Verify environment keys (without printing secrets), MongoDB, and FFmpeg.
- `npm test` — Run `typecheck` and all integration tests (`slice2`–`slice6` + `auth-otp-profile-metrics.test.ts`).
  - *Tip:* If running multiple test suites against one shared MongoDB/Redis instance causes cross-suite `PlatformSettings` or worker-claim contention, run with `--test-concurrency=1`:
    `npx tsx --test --test-concurrency=1 src/tests/slice2-rbac.test.ts src/tests/slice3-billing.test.ts src/tests/slice4-channels.test.ts src/tests/slice5-workers-channels.test.ts src/tests/slice6-pinterest-tiktok-storage.test.ts src/tests/auth-otp-profile-metrics.test.ts`

---

## 5. Git & Push Workflow

1. Run `npm run typecheck`, `npm run build`, and relevant `tsx --test` suites before committing.
2. Run `git status -s` and verify `.env`, `.env.example` (if holding local keys), `node_modules/`, and `dist/` are **not** staged.
3. Commit and push verified source changes to `origin` (`https://github.com/mdSaifurRahman25/api.aifeedhq.com`).
