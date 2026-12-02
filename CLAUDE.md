# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

1MinDrama is a movie streaming platform backend API built with NestJS 10, Prisma ORM (PostgreSQL), and Redis (ioredis). It serves a Mongolian movie marketplace with subscription-based access. Currency is MNT (Mongolian Tugrik).

## Common Commands

```bash
# Development
npm run start:dev          # API server with hot-reload (ts-node-dev, port 4000)
npm run worker:dev         # Background worker with hot-reload (cron jobs, no HTTP)
npm run build              # prisma generate && nest build → outputs to dist/

# Database
npm run prisma:generate    # Regenerate Prisma client after schema changes
npm run migration:generate # Create new migration (interactive, runs prisma migrate dev)
npm run migration:deploy   # Apply pending migrations (production)
npm run prisma:studio      # Open Prisma Studio GUI

# Docker
npm run docker:up          # Start MySQL, Redis, API, and Worker containers
npm run docker:down        # Stop all containers

# No test framework is configured in this project.
```

## Architecture

**Two-process deployment:** The same `AppModule` powers both processes. `main.ts` starts the HTTP server (port 4000); `worker.ts` starts an application context with no HTTP. `ScheduleModule` is conditionally loaded only when `WORKER=true`, preventing duplicate cron timers across API replicas.

**Authentication system:**
- **Facebook OAuth** — the only user authentication method. Users must log in via Facebook. After successful OAuth, a JWT is issued. No anonymous/guest access.
- **JWT auth** (`JwtAuthGuard`) — all protected user and admin routes use JWT Bearer tokens.
- **Admin login** — separate username/password flow that also issues JWT. Combined with `RolesGuard` + `@Roles(UserRole.ADMIN)`.
- Both guards respect the `@Public()` decorator to skip authentication.

**Subscription-only model:**
- No per-movie purchases. Users need an active subscription to stream any movie.
- `SubscriptionGuard` enforces subscription checks on streaming endpoints. Returns 403 with structured `SUBSCRIPTION_REQUIRED` error if no active subscription.
- Payments are exclusively for subscription plans (monthly/yearly).

**Module layout** (`src/modules/`):
- `auth` — Facebook OAuth strategy, JWT strategy, admin login, `/auth/me`
- `movies` — Catalog browsing (public), featured movies, streaming URLs (requires subscription). Every title keeps its Bunny video (`videoId`), which the mobile app plays in its WebView, and may have a Kinescope copy in the DRM project (`kinescopeVideoId`, `kinescopeReady`) for the web. `PlaybackService.forVideo()` is the only place that builds `{ streamUrl, embedUrl, drm }` for both `/movies/:id/stream` and `/watch/:token`: `streamUrl` is always the Bunny iframe (the app reads it), `embedUrl` is the Kinescope DRM iframe once the copy finished processing, else the Bunny iframe (the web reads it). `/admin/kinescope/*` (controller in `admin`, audit-logged) copies titles by Kinescope URL import of the signed Bunny original (`KinescopeCopyService`, one movie per request; re-running re-syncs subtitles). With `KINESCOPE_AUTO_COPY=true` the worker (`KinescopeCopyScheduler`, every 10 min) copies titles whose Bunny video finished encoding (10 per run, most watched first; failures skipped 24h via Redis `kinescope:copy-failed:*`) and marks finished copies ready when a webhook was missed. Changing a movie's `videoId` clears its stale `kinescopeVideoId`. `POST /api/kinescope/webhook` (`media.update.status`) marks copies ready; `POST /api/kinescope/drm-auth` is Kinescope's DRM authorization backend and answers 200 only for an unexpired HMAC `drmauthtoken` minted for that video. Admin subtitle uploads/deletes are mirrored to the Kinescope copy. Trailers are Bunny only
- `payments` — QPay integration, bank transfer flow, webhook handling (signature verification), scheduled reconciliation with exponential backoff
- `subscriptions` — Plan management, user subscription lifecycle, scheduled expiration
- `admin` — Dashboard stats, revenue reports, movie CRUD, featured toggle, payment confirmation/rejection, bank account & settings management
- `upload` — Image upload to Bunny CDN (admin only, 5MB limit, memory storage)
- `users` — User data, subscription status
- `health` — DB + Redis connectivity check at `/api/v1/health`

**Shared infrastructure** (`src/common/`):
- `guards/` — `JwtAuthGuard`, `RolesGuard`, `SubscriptionGuard`
- `decorators/` — `@CurrentUser()`, `@Roles()`, `@Public()`
- `interceptors/` — `TimeoutInterceptor` (30s global timeout)

**Config services** (`src/config/`): `PrismaService` (with configurable pool size/timeout), `RedisService` (with command/connect timeouts), `EmailService` — each as global NestJS modules.

**API prefix:** All routes are prefixed with `/api`. Swagger docs at `/api/docs`.

**Path alias:** `@/*` maps to `src/*` (configured in tsconfig.json).

## Database

Prisma with PostgreSQL. Schema at `prisma/schema.prisma`. Key models: `User` (facebookId required), `Movie` (isFeatured, no genre/price), `Payment` (subscription-only, QPay + bank transfer, reconciliation tracking), `Subscription`, `SubscriptionPlan`, `BankAccount`, `QPayToken`, `AdminSettings`.

## Key Patterns

- DTOs use `class-validator` decorators with global `ValidationPipe` (whitelist + forbidNonWhitelisted + transform)
- Payment reconciliation uses exponential backoff (`reconcileAttempts`, `nextReconcileAt` fields)
- Worker locks use Redis SET NX EX with lock ownership verification (fenced tokens)
- Admin module uses `forwardRef` to resolve circular dependency with AuthModule
- CORS configured for `FRONTEND_URL` and `ADMIN_URL` environment variables
- Graceful shutdown hooks enabled for both API and worker processes
- Prisma connection pool size/timeout configurable via `DATABASE_POOL_SIZE` and `DATABASE_POOL_TIMEOUT` env vars
- Redis command/connect timeouts configurable via `REDIS_COMMAND_TIMEOUT` and `REDIS_CONNECT_TIMEOUT` env vars

## Environment Variables (Required)

- `DATABASE_URL` — PostgreSQL connection string
- `JWT_SECRET` — Secret for JWT signing
- `FACEBOOK_APP_ID`, `FACEBOOK_APP_SECRET`, `FACEBOOK_CALLBACK_URL` — Facebook OAuth
- `FRONTEND_URL` — Frontend URL for OAuth redirect and CORS
- `QPAY_USERNAME`, `QPAY_PASSWORD`, `QPAY_INVOICE_CODE`, `QPAY_CALLBACK_URL` — QPay integration
- `BUNNY_LIBRARY_ID`, `BUNNY_API_KEY`, `BUNNY_CDN_HOSTNAME` — Bunny CDN video

## Environment Variables (Optional — subtitles)

- `BUNNY_STREAM_API_KEY` — Bunny Stream **library API key** (Stream → library → API; not the CDN token key in `BUNNY_API_KEY`). Needed for admin subtitle routes (`/api/admin/movies/:id/subtitles`); 503 when missing.
- `ANTHROPIC_API_KEY` — enables AI subtitle translation (`/api/admin/subtitles/translate`); 503 when missing.
- `SUBTITLE_TRANSLATE_MODEL` — Claude model for translation (default `claude-sonnet-5-5`).

## Environment Variables (Optional — Kinescope web DRM)

- `KINESCOPE_API_TOKEN`, `KINESCOPE_PARENT_ID` — Kinescope API token (Settings → API) and the project/folder in the encrypted (DRM) project that copies are imported into. Unset = copying is refused and the web keeps playing Bunny.
- `KINESCOPE_AUTO_COPY` — `true` on the worker turns on the automatic copy job. The worker then also needs `KINESCOPE_API_TOKEN`, `KINESCOPE_PARENT_ID`, `BUNNY_LIBRARY_ID`, `BUNNY_STREAM_API_KEY`, `BUNNY_API_KEY` and `BUNNY_CDN_HOSTNAME`.
- `KINESCOPE_DRM_TOKEN_SECRET` — HMAC secret for the `drmauthtoken` on Kinescope embed URLs (API only). Unset = embed URLs carry no token, so with DRM + strict auth nothing plays.
- `KINESCOPE_DRM_AUTH_USER`, `KINESCOPE_DRM_AUTH_PASSWORD` — optional Basic credentials registered with Kinescope's `PUT /v1/drm/auth/{project}` and the webhook; when set, `/api/kinescope/drm-auth` and `/api/kinescope/webhook` reject calls without them.
