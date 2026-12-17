# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

ATM Locator Platform API (Malawi): a Fastify 5 + TypeScript (ESM) + PostgreSQL modular monolith. Base path is `/api/v1`, default port 3847.

## Commands

```bash
docker compose up -d     # Postgres 16 on host port 5433 (matches .env.example)
npm install
npm run db:setup         # migrate + seed (both also runnable separately)
npm run dev              # tsx watch
npm run build            # tsc to dist/; also the only type check (covers src and tests)
npm test                 # vitest run

npx vitest run tests/public-mapper.test.ts     # one file
npx vitest run -t "marks fresh/aging/stale"    # one test by name
```

Copy `.env.example` to `.env` first. Boot fails without `DATABASE_URL` and a `JWT_SECRET` of at least 32 characters (tests have fallbacks for both). No linter is configured.

- `tests/public-mapper.test.ts` needs no database.
- `tests/api.integration.test.ts` needs a migrated and seeded database. It uses `DATABASE_URL` from `.env`, so it writes to the dev database and does not clean up. It relies on the seed accounts and IDs (`seedIds` in `src/db/seed.ts`; logins are in the README).

## Architecture

Request flow: request-id → public rate limit → auth guard → role/tenant → handler. Code layers: `*/routes.ts` (zod validation, guards, HTTP mapping) → `services/` (business rules, transactions) → `db/queries/` (SQL) → Postgres. `src/app.ts` is the composition root.

The layering is only partly applied: bank and queue routes go through services, while `auth`, `public`, `platform`, `reports` and `integrations` routes run SQL directly. `src/atms/helpers.ts` and `src/users/index.ts` are only re-exports of `db/queries/atms` and `services/users`.

### Three credential types (`src/auth/guards.ts`)

| Routes | Guard | Sets on request |
| --- | --- | --- |
| `/bank/*`, `/platform/*` | `requireJwt` + `requireRoles` (bank adds `requireBankTenant`) | `req.authUser` |
| `/queue/*` | `requireReporterSession`: opaque token from check-in, bound to one ATM | `req.reporterSession` |
| `/integrations/*` | `requireApiKey` via `X-Api-Key`; the handler checks scopes | `req.apiKeyBank` |

Reporter sessions and JWTs both arrive as `Authorization: Bearer` but are not interchangeable. Session tokens and API keys are stored as SHA-256 hashes, passwords and PINs as argon2id.

### Invariants

- **Tenancy:** take the bank ID from the credential (`requireBankId(req.authUser!)`, `req.apiKeyBank.bankId`), never from client input, and filter every bank-scoped query by `bank_id`.
- **Public allow-list:** `/public/*` ATM responses must go through `mapPublicAtm`. A new public field has to be added to `ALLOWED_KEYS` in `src/public/mapper.ts` as well as the DTO. Public queries also exclude retired ATMs and suspended banks.
- **Wait honesty:** `recomputeWait` (`src/wait/engine.ts`) computes W = Q × T / N and upserts `wait_snapshots`. Freshness is re-evaluated from `observation_at` on every read, so never trust the stored `freshness` column. Stale data must not expose live wait values. Read snapshots through `waitSummaryFromRow`.
- **Queue idempotency:** each write carries a `clientEventId`, recorded in `processed_client_events` in the same transaction as the domain write and wait recompute. Duplicates return HTTP 200 with `duplicate` status. Preserve client timestamps (`observedAt`, `at`). `timerAction`/`submitObservation` and `syncEvents` in `src/services/queue.ts` implement the same rules separately, so change both.
- **Soft deletes:** ATMs are retired (`retired_at`), users are disabled, and reporter sessions are expired rather than deleted because observations reference them.

### API contract

`openapi/atm-locator-v1.yaml` is the source of truth for the wire format, and `docs/openapi/atm-locator-v1.yaml` is an identical copy; update both. `docs/Server-Implementation-Guide.md` holds the design rationale, formulas and deferred scope. The SDD/SRS/UX documents it cites are not in this repo.

### Not obvious from the code

- The rate limiter is in-process only. `REDIS_URL` is read into config but nothing uses it.
- Logout is a no-op; JWTs stay valid until they expire.
- Uploaded files go to `OBJECT_STORE_DIR` and are served at `/files/`, outside the `/api/v1` prefix.

## Conventions

- Relative imports need the `.js` extension (NodeNext ESM).
- Throw `AppError(code, message, details?)` from `src/http/errors.ts`; the error handler maps the code to a status and the `{ error: { code, message, details } }` body. Use zod `safeParse` and throw `validation_error`, because an uncaught `ZodError` becomes a 500.
- Query helpers take a `DbClient` first. Inside `withTransaction`, pass `tx` to every helper, not `pool`.
- Migrations are numbered SQL files in `migrations/`, applied once each in filename order and tracked in `schema_migrations`. Add a new file instead of editing an applied one. Each file already runs in a transaction, so omit `BEGIN`/`COMMIT`.
- Start files with a JSDoc header using `@module`, `@layer` (http | service | query | domain | infra | tenancy) and `@description`.
