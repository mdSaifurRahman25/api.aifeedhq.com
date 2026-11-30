# api.aifeedhq.com — Shared SaaS Backend API

Shared TypeScript backend serving **`app.aifeedhq.com`** (Next.js Web App) and **`mobile.aifeedhq.com`** (React Native Mobile App).

- **Approved Stack:** TypeScript, Node.js, Express.js, MongoDB, Redis, JWT
- **Architecture:** Feature-Based Modular MVC inside `src/modules/<feature>/` (`model`, `view`, `controller`, `service`, `routes`)
- **Channels & Billing:** `SocialChannel` adapters (`Facebook`, `Instagram`, `LinkedIn`, `Pinterest`, `X`, `TikTok`) + `EPS` & `Stripe`
