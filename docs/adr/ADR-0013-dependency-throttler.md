# ADR-0013: Dependency — @nestjs/throttler for per-API-key rate limiting

- Status: Accepted
- Date: 2026-12-17

## Context

Stretch requirement AC-S1: when rate limiting is enabled, `POST /bookings` must allow 10 requests per minute per API key and return the standard error envelope with `code: RATE_LIMITED` (HTTP 429) for excess requests. The core challenge flow must not be throttled by default, and tests outside the rate-limit suite must not be affected.

## Decision

- Add `@nestjs/throttler` 6.x (compatible with Nest 11), configured through `ThrottlerModule.forRootAsync` with `RATE_LIMIT_LIMIT` (default 10), `RATE_LIMIT_TTL_MS` (default 60000), and `RATE_LIMIT_ENABLED` defaulting to `false` so the headerless challenge flow/evaluator batches are not throttled.
- `ApiKeyThrottlerGuard` extends `ThrottlerGuard`:
  - `RATE_LIMIT_ENABLED=false` (default, and set explicitly by the test harness outside `rate-limit.e2e-spec.ts`) skips throttling entirely.
  - When enabled, the tracker is `apikey:<sha256(X-API-Key)>` so buckets are per API key and the raw key is never used as a storage key; absent headers fall back to the client IP.
- Guard order on `POST /bookings` is `ApiKeyGuard` then `ApiKeyThrottlerGuard`, so when auth is enabled invalid credentials return 401 and do not consume the valid key's bucket. With `AUTH_ENABLED=false` the API key guard is a pass-through and the tracker hashes the supplied header or uses IP.
- Swift default in-memory `ThrottlerStorageService` (no shared store/Redis; single process, resets on restart). This matches the in-process state file design and the challenge scope.
- `ThrottlerException` (HTTP 429) is mapped by the existing error filter to `RATE_LIMITED` with the standard envelope; Swagger documents the 429 response.

## Consequences

- Positive: only booking creation is limited; another endpoint or invalid credential cannot exhaust the bucket; keys are hashed in storage; disable/override is clean for tests.
- Negative: limits are per process and reset on restart; multiple API keys are not configurable (single static `API_KEY`); in-memory counters are lost on restart. A production deployment would use a shared store and per-client keys.

## Alternatives considered

- Hand-rolled in-memory map in a guard: no dependency, but reimplements window/header semantics and is easy to get wrong.
- `express-rate-limit` middleware: bypasses Nest guard ordering and DI config; harder to integrate with our envelope and API key guard.
- Redis-backed throttler storage: out of scope (requires a DB server, explicitly excluded).

## Verification

AC-S1 in `test/rate-limit.e2e-spec.ts`; disabled by default in config and in all other suites via `test/helpers/test-app.ts`; AC-26 verifies default-off behavior. `pnpm build` and full e2e suite pass.
