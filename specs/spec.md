# Booking Confirmation Delivery — Specification

Status: Accepted (Phase 0), revised after a literal challenge-contract audit (ADR-0015). Implementation follows this document; deviations are recorded in `docs/TIME_LOG.md` and the relevant ADR.

## 1. Problem statement

A booking system must issue a unique, human-readable confirmation code when a booking is created and reliably deliver `{ confirmationCode, reservationId, deliveryId }` to the guest **out-of-band, never through the `POST /bookings` response**, retrying until acknowledged. Creating the booking, issuing its code, queueing the outbox delivery, indexing the reservation, and (when an `Idempotency-Key` is supplied) recording the idempotent response must be one atomic operation. Delivery must survive a guest that is temporarily unavailable, a lost acknowledgement, duplicate deliveries, process restarts, and a crash mid-commit, without ever re-delivering an acknowledged delivery.

The system is a single NestJS HTTP API backed by one JSON file. The guest is represented in-process by a `GuestChannel` implementation; there is no separate guest server, no database, and no real push/email provider.

## 2. Assumptions

| # | Assumption |
|---|---|
| A1 | One API process with an embedded sequential delivery worker. No horizontal scaling, no cross-process file locking. |
| A2 | The storage file is the sole source of truth. It is initialized only by an explicit `pnpm storage:init`. A missing or corrupt file is always a hard error at startup and at runtime; it is never silently created or reset. |
| A3 | The whole state is one JSON document, cloned as a draft during a transaction. POSIX filesystem semantics are assumed (macOS/Linux/Docker). |
| A4 | Auth and idempotency are optional extras. By default the core API is open (`AUTH_ENABLED=false`, `IDEMPOTENCY_REQUIRED=false`, `RATE_LIMIT_ENABLED=false`). When `AUTH_ENABLED=true`, the API has one configured API key (`API_KEY`); idempotency keys are global across that key. |
| A5 | `Idempotency-Key` is optional by default and required when `IDEMPOTENCY_REQUIRED=true`; when present/required it is 1–128 chars from `[A-Za-z0-9._:-]`. Check order: optional auth → idempotency header when supplied/required → body schema → idempotency lookup → reservation uniqueness → create. |
| A6 | Canonical request body = Zod-validated, normalized values: `reservationId` trimmed; `guest` trimmed and lowercased. Same key + same canonical body = replay; same key + a different canonical body = 422. Headerless requests skip idempotency lookup/record storage. |
| A7 | Replays return the original status and body (`201`, public booking without `confirmationCode`). `X-Request-Id` and `Idempotency-Replayed: true` may differ. Only successful commits create idempotency records; a failed validation, conflict, or failed commit leaves nothing behind, so a retry executes fresh. |
| A8 | No TTL or cleanup for idempotency records. They live forever. |
| A9 | `reservationId` is unique across bookings (case-sensitive, trimmed, 1–64 chars from `[A-Za-z0-9._:-]`). A new idempotency key reusing a taken `reservationId` returns `409 RESERVATION_ALREADY_BOOKED` and persists nothing. |
| A10 | Codes are exactly 5 chars from `[a-z0-9]`, case-sensitive, never normalized on lookup, never reused (bookings are never deleted). Code space is 36^5 = 60,466,176 ≈ 60.5M. |
| A11 | Delivery is at-least-once inside the process. The guest inbox dedupes by `deliveryId`. |
| A12 | The guest payload is exactly `{ confirmationCode, reservationId, deliveryId }`, passed to `GuestChannel.deliver`. `'received'` means the message was stored or deduped in the guest inbox; `'failed'` means it was not stored. There is no network between worker and guest. |
| A13 | The guest inbox is persisted in the state file through the unit of work, so duplicate tolerance survives restarts. Failure-policy counters are in memory only. |
| A14 | ACK is unauthenticated; the random UUID `deliveryId` is the capability. An ACK is accepted only while the delivery is `SENT`. |
| A15 | A worker attempt marks the delivery `SENT` (attempts+1, attempt token, ACK deadline) *before* calling `GuestChannel.deliver`. `SENT` therefore also covers an in-flight attempt. An ACK during that window is accepted. |
| A16 | `ACKED` and `DEAD` are terminal. `DEAD` is reachable only when a finite `MAX_DELIVERY_ATTEMPTS` cap is configured. ACK on `DEAD` is rejected; ACK on `ACKED` is an idempotent no-op. |
| A17 | A single worker processes due deliveries sequentially. No lock or unit of work is held while `deliver` runs. Each delivery captures its `maxAttempts` at creation: `null` means unlimited retries by default (`MAX_DELIVERY_ATTEMPTS=0`), a positive value opts into a finite cap. |
| A18 | `GuestChannel` has `deliver(message): Promise<'received' | 'failed'>`. `InMemoryGuestChannel` is the default implementation. `GUEST_MODE=auto` emits an ACK immediately; `GUEST_MODE=manual` never emits one itself and waits for `POST /deliveries/:deliveryId/ack`. |
| A19 | Failure policy (`failNext(n)`, `dropNextAcks(n)`, `offlineFor(ms)`) is mutated directly on the injected channel instance in tests. There is no HTTP control endpoint. |
| A20 | Auth is an optional demo-grade extra (`AUTH_ENABLED=false` by default): static credentials from env when enabled. JWT is HS256, short-lived (900 s default), single scope `bookings:read`. No refresh or revocation. When auth is disabled `/auth/token` returns `404 AUTH_DISABLED` and guards allow requests through. |
| A21 | Body limit is 16 KB, JSON only. Timestamps are UTC ISO-8601. Timers are real; tests compress timings via config. No fake clock. |
| A22 | Logs go to stdout as single-line JSON. Only safe client-supplied `X-Request-Id` values are reused; otherwise one is generated. Logs contain no secrets or PII. |
| A23 | Node 22+ (development on Node 25), pnpm, global `fetch`, built-in `crypto`, Node's built-in `.env` loader. No dotenv, uuid, pino, class-validator, or `@nestjs/config`. |
| A24 | All three stretch items are implemented after core + tests were green and are documented in the README: opt-in per-API-key rate limiting (`@nestjs/throttler`, AC-S1), graceful SIGTERM shutdown (AC-S2), and Docker Compose (AC-S3). Rate limiting defaults to disabled so evaluation flows are not throttled; its suite enables it explicitly. Compose defaults to manual mode and the open core API while still generating persisted credentials for opt-in auth. |
| A25 | Prompt-compatibility contract defaults: the confirmation code is absent from `POST /bookings` responses and stored idempotency responses; `GET /:code` returns booking details flat at the top level; retries are unlimited until acknowledged by default; credentials and `Idempotency-Key` are optional by default. All stricter behaviors remain available through env flags (ADR-0015). |

### Architectural decisions and gaps covered

This is the plain-language bridge between the assumptions above, the implementation, and the tests: each bullet names an architectural decision, the gap or failure mode it closes, and how to verify it.

- **Single-process JSON document storage (`schemaVersion: 1`), no database or external queue server:** keeps the challenge runtime self-contained and the whole state inspectable in one file. Gap covered: avoids operational dependencies and split state across tables/services; makes every invariant checkable against one snapshot. Trade-off: one process/replica only; cross-process locking is excluded. Verify: AC-1, AC-17; ADR-0001.
- **Explicit storage initialization and fail-hard reads (`pnpm storage:init`, no auto-create/reset):** a missing, corrupt, or invariant-violating file is always a typed error, never silently overwritten. Gap covered: accidental data loss, starting on an empty state after a bad deploy, or hiding corruption behind automatic repair. Verify: AC-17; ADR-0001.
- **Atomic temp-file writes (write + file `fsync` + rename + best-effort directory `fsync`) with schema/invariant validation before write:** readers see either the old complete file or the new complete file, never a partial write. Gap covered: crash or failure mid-commit leaving truncated JSON or mixed collections; temp files are cleaned up on failure. Verify: AC-1, AC-18; ADR-0001.
- **Cloned-draft Unit of Work under a global commit mutex (`uow:commit`):** every mutation goes through `uow.run`; work happens on a deep clone and is persisted only if the whole callback succeeds. Gap covered: partial booking updates (booking + code index + reservation index + delivery outbox + idempotency record) or in-memory mutation leaking from a rejected/failed transaction. Verify: AC-1, AC-4, AC-18; ADR-0002.
- **Keyed mutexes with a fixed lock order (`idem:<hash>` → `uow:commit` → `confirmation-code`):** serializes same-key work, whole-state commits, and code selection in one consistent order. Gap covered: concurrent duplicate bookings, lost updates/race conditions under parallel requests, code collisions, and lock-order deadlocks. Verify: AC-2, AC-3, AC-25; ADR-0003.
- **Optional idempotent booking creation with SHA-256 key hash + canonical request hash, stored `201` replay, `422` on body mismatch, no TTL:** `Idempotency-Key` is optional by default (required only with `IDEMPOTENCY_REQUIRED=true`); when supplied it uses the full replay/conflict semantics. The canonical body trims/lowercases fields before hashing; only successful commits store records, so failed/conflicting attempts leave nothing behind and retry fresh. Gap covered: client retries/timeouts creating duplicate bookings, same key silently serving a different request, and keeping the headerless challenge example working. Verify: AC-3, AC-4, AC-5, AC-26; ADR-0004, ADR-0015.
- **Reservation uniqueness index checked inside the serialized booking commit:** `reservationId` is trimmed, case-sensitive, and globally unique; a new key reusing one gets `409 RESERVATION_ALREADY_BOOKED` with no persistence. Gap covered: double-booking the same reservation through different idempotency keys or parallel requests. Verify: AC-25; ADR-0002, ADR-0003.
- **CSPRNG 5-character `[a-z0-9]` confirmation codes with uniqueness check/retry and code mutex:** 36^5 = 60,466,176 possibilities; codes are case-sensitive, never normalized, and never reused (bookings are never deleted). Gap covered: predictable/sequential codes, collisions under concurrency, and ambiguous human-readable formats. Verify: AC-1, AC-2; ADR-0006.
- **Outbox delivery record committed atomically with the booking, processed by a sequential polling worker:** the booking and its `PENDING` delivery are created in the same UoW; the worker picks up due persisted deliveries after startup/restart. Gap covered: dual-write inconsistency where a booking exists without a delivery or a delivery exists without a booking, and loss of pending work across restarts. Verify: AC-1, AC-16; ADR-0005.
- **Delivery state machine `PENDING`/`SENT`/`ACKED`/`DEAD` with two-phase claim/finalize guarded by an attempt token:** the claim commit marks `SENT`, increments `attempts`, sets an attempt token and ACK deadline before calling the channel; the channel runs outside locks; finalization applies only if the delivery is still `SENT` with the same token. Gap covered: holding a lock during delivery I/O, worker-vs-ACK races overwriting terminal state, crash/in-flight ambiguity, and duplicate work after restart. Verify: AC-10, AC-13, AC-14, AC-15, AC-16, AC-23; ADR-0005.
- **Retry policy with exponential equal-jitter backoff, unlimited retries by default, and opt-in terminal `DEAD`:** failed attempts back off (`min(max, base·2^(a-1))`, delay in `[base/2, base]`); `MAX_DELIVERY_ATTEMPTS=0` (default) stores `maxAttempts: null` and keeps retrying across outages and restarts until ACKed. A positive `MAX_DELIVERY_ATTEMPTS` opts into a finite cap where exhaustion marks `DEAD`, stops delivery calls, rejects late ACK with `409 DELIVERY_DEAD`, and surfaces `dead` in health. Gap covered: transient guest outages, retry storms/thundering herd, the prompt requirement to keep trying until acknowledged, and optional operational handling of poison deliveries. Verify: AC-11, AC-15, AC-26; ADR-0005, ADR-0015.
- **In-process `GuestChannel` abstraction + `InMemoryGuestChannel` failure policy (`failNext`, `dropNextAcks`, `offlineFor`):** the only injected test difference is the channel instance/policy; there is no real push/email provider or network simulation. Gap covered: deterministic testing of guest offline, delivery failure, and lost ACKs without flaky sockets or external services. Verify: AC-10, AC-11, AC-13; ADR-0008.
- **Persisted guest inbox dedupe keyed by `deliveryId` (`receiptCount` increments on duplicates):** the message is stored through the UoW and survives restarts; the payload is exactly `{ confirmationCode, reservationId, deliveryId }` with no guest email on the delivery. Gap covered: at-least-once delivery inevitably producing duplicates; duplicate messages must not create duplicate guest-visible entries, including when a process restarts between delivery and ACK commit. Verify: AC-10, AC-12, AC-13; ADR-0008.
- **`GUEST_MODE=auto` vs `manual` and shared idempotent ACK handler:** in auto mode the channel invokes the same `DeliveryService.ack` handler bound by the worker; in manual mode the channel never self-ACKs and waits for `POST /deliveries/:deliveryId/ack`. Gap covered: simulating lost/delayed ACKs and letting an evaluator play the guest without a separate guest server or guest control endpoint. Verify: AC-10, AC-13, AC-23; ADR-0008.
- **Unauthenticated ACK capability via unguessable UUID `deliveryId`, with state-dependent HTTP results:** `SENT` → `ACKED` (`200`), `ACKED` → idempotent no-op (`200`, identical body), `PENDING` → `409 DELIVERY_NOT_SENT`, `DEAD` → `409 DELIVERY_DEAD`, unknown UUID → `404 DELIVERY_NOT_FOUND`, malformed → `400 VALIDATION_ERROR`. Gap covered: simple guest confirmation without a user/auth system while making retries safe and preventing premature/terminal-state ACKs. Verify: AC-14, AC-23; ADR-0007.
- **Optional separate write/read credentials (disabled by default): static API key (`X-API-Key`, constant-time digest comparison) for writes and short-lived HS256 JWT (`bookings:read`) for reads when `AUTH_ENABLED=true`:** `POST /auth/token` exchanges the API key for a JWT; API keys and JWTs are not interchangeable; when auth is disabled guards allow requests and `/auth/token` returns `404 AUTH_DISABLED`. Gap covered: keeping the prompt's headerless example working while still offering protected write/read credentials without long-lived bearers; signing/verifying uses explicit algorithm/issuer/audience/scope checks. Verify: AC-7, AC-8, AC-26; ADR-0007, ADR-0012, ADR-0015.
- **Zod validation for environment config and all request inputs, strict bodies, 16 KB JSON limit, and a direct `express` parser:** invalid configuration fails fast before serving; extra fields/invalid types/bad emails/oversized or malformed payloads return typed errors with no state change. Gap covered: unsafe/ambiguous input reaching domain logic, partial startup with bad settings, and body-parser errors bypassing the standard envelope. Verify: AC-5, AC-6, AC-19; unit tests in `src/config/app-config.spec.ts`; ADR-0010, ADR-0014.
- **Standard error envelope and catalog (`code`, `message`, `requestId`, dev-only `file`/`line`, optional value-free `details`, no stack traces):** maps domain `AppError`, validation, Nest `HttpException`, body-parser errors, and unknown routes consistently. Gap covered: inconsistent error shapes across layers, hard-to-trace failures in development, and source/PII leaks in production; each error shares its request's `X-Request-Id`. Verify: AC-6, AC-19, AC-24; ADR-0009.
- **Structured single-line JSON logging with `AsyncLocalStorage` request context (`req_*`, `wrk_*`, `system`):** logs carry timestamp/level/message/requestId plus safe event fields; safe incoming `X-Request-Id` is echoed, unsafe values are replaced; secrets, tokens, emails, and raw codes are not logged. Gap covered: correlating HTTP requests with worker attempts, debugging retries/ACKs in order, and preventing credential/PII leakage; `guest.message.stored` also exposes the delivery id for manual guest testing. Verify: AC-20, AC-23; ADR-0009.
- **Swagger UI at `/docs` and OpenAPI JSON at `/docs-json`:** documents every endpoint, both security schemes, request/response shapes, and error responses, with manual `Try it out` support. Gap covered: API discoverability and a no-extra-tooling way for an evaluator to exercise the manual guest flow and inspect the contract. Verify: AC-22; ADR-0011.
- **Opt-in per-API-key rate limiting on `POST /bookings` via `@nestjs/throttler` (when enabled: 10 requests / 60 s, hashed key tracker):** disabled by default so evaluator uniqueness batches are not throttled; when enabled, API-key auth runs before throttling so invalid keys get `401` and do not consume the valid bucket; excess returns `429 RATE_LIMITED`. Gap covered: burst/abuse protection for booking creation without a shared store; trade-off: in-memory per process and reset on restart. Verify: AC-S1; ADR-0013, ADR-0015.
- **Graceful `SIGTERM`/`SIGINT` shutdown with explicit `app.close()`:** stops new work, clears the worker timer, awaits any in-flight tick and its storage writes, logs `server.shutdown.signal` / `delivery.worker.stopped` / `server.shutdown.complete`, and exits naturally with code `0`. Gap covered: abrupt termination losing in-flight delivery/storage work or reporting a signal-terminated exit; a custom close handler avoids Nest's default signal re-raise. Verify: AC-S2; `test/shutdown.e2e-spec.ts`.
- **Docker Compose reproducible runtime with a multi-stage image, pinned `pnpm@10.24.0`, pruned production dependencies, and a first-run entrypoint:** generates optional credentials on the persisted `api-data` volume (`.env`, mode 600), initializes `state.json` only if absent, links `/app/.env`, and starts the API in manual guest mode with the open core API by default; `docker compose restart` preserves credentials and state. Gap covered: fresh-machine environment drift, missing/overwritten storage, lost credentials across restarts, and pnpm's strict production `node_modules` hiding transitive `express`. Verify: AC-S3; `pnpm test:compose`; ADR-0014, ADR-0015.
- **Real-app test harness instead of mocked layers:** e2e tests call `createMainApp` with the real storage adapter, UoW, locks, HTTP stack, auth guards, ACK endpoint, and temp storage file; only the DI channel policy, compressed timings, and test env differ. Gap covered: mocks hiding concurrency, persistence, or HTTP-error defects; suite-wide unhandled-rejection/exception listeners catch async leaks. Verify: `pnpm test` and `pnpm test:e2e`; coverage map in §6.
- **Prompt-compatible external contract (ADR-0015):** the confirmation code is never included in `POST /bookings` or stored idempotency replay responses; it is only delivered out-of-band and exposed by `GET /:code`; `GET /:code` returns booking details flat at the top level; retries default to unlimited; auth, idempotency enforcement, and throttling are opt-in. Gap covered: earlier audit findings that the implementation deviated from the literal take-home prompt examples (code leaking in POST, finite 8-attempt dead-letter default, mandatory headers, nested GET response, default rate limit). Verify: AC-1, AC-9, AC-11, AC-26 and the full suite; ADR-0015.
- **Dependency choices each have an ADR:** Zod (0010), `@nestjs/swagger` + `swagger-ui-express` (0011), `@nestjs/jwt` (0012), `@nestjs/throttler` (0013), direct `express` for the controlled 16 KB JSON parser (0014). Gap covered: avoid hand-rolling schema validation, JWT crypto, OpenAPI generation, and rate limiting, while keeping compatibility with Nest 11 and documenting why each package is trusted/needed. Verify: build/lint/unit/e2e/Compose.
- **Deliberate scope boundaries (non-goals):** no admin/requeue endpoints, no separate guest device server or guest HTTP inbox, no real push/email/SMS providers, no real network simulation, no database/Redis/external queue/multiple replicas, no multiple API keys/accounts/RBAC, no idempotency TTL, no booking listing/update/cancel, no public delivery-status endpoint, and no exactly-once claim. Gap covered: keeps the challenge focused on atomic local commitment, at-least-once delivery, dedupe, and ACK semantics; `DEAD` is terminal and delivery state is observable via ACK responses, `/health`, logs, storage, and test channel. Verify: AC-15, AC-23, §7 Out of scope.

## 3. Domain model

**Booking** — `id` (`bkg_<uuid>`), `reservationId`, `guest` (normalized email), `confirmationCode`, `createdAt`.

**ConfirmationCode** — value object, `^[a-z0-9]{5}$`. Persisted in the same commit as `codes[code] = bookingId` and on the booking.

**Delivery** — `id` (UUID v4), `bookingId`, `state`, `attempts`, `maxAttempts` (`number | null`; `null` = unlimited default), `nextAttemptAt`, `attemptToken`, `lastAttemptAt`, `lastError`, `createdAt`, `updatedAt`, `ackedAt`, `deadAt`. `confirmationCode` and `reservationId` are read from the booking when a delivery attempt is claimed. No guest email is stored on the delivery.

### Delivery state machine

| From | Trigger | Condition | To |
|---|---|---|---|
| — | booking commit | — | `PENDING` |
| `PENDING` | worker claims attempt, channel `failed` | unlimited or `attempts < maxAttempts` | `PENDING` (backoff) |
| `PENDING` | worker claims attempt, channel `failed` | finite cap and `attempts == maxAttempts` | `DEAD` |
| `PENDING` | worker claims attempt, channel `received` (no ACK) | — | `SENT` (await ACK until `nextAttemptAt`) |
| `PENDING` | ACK | always | no transition, `409 DELIVERY_NOT_SENT` |
| `SENT` | valid ACK | — | `ACKED` |
| `SENT` | ACK deadline passes, attempts remain | unlimited or `attempts < maxAttempts` | new attempt claimed and re-delivered |
| `SENT` | ACK deadline passes, budget exhausted | finite cap and `attempts == maxAttempts` | `DEAD` (no further deliver) |
| `SENT` | post-deliver channel `failed` | unlimited or attempts remain / cap exhausted | `PENDING` (backoff) / `DEAD` |
| `SENT` | channel `received` and auto-ACK emitted | — | `ACKED` during `deliver`; worker finalization is a no-op |
| `ACKED` | ACK | — | no-op, 200 with identical body |
| `DEAD` | ACK | — | no transition, `409 DELIVERY_DEAD` |

Attempt claim and post-deliver finalization are separate unit-of-work commits. Finalization applies only when the state is still `SENT` and `attemptToken` matches the claim token; an ACK or newer attempt that won the race is never overwritten.

Retry policy: after a failed attempt `a`, `base = min(DELIVERY_BACKOFF_MAX_MS, DELIVERY_BACKOFF_BASE_MS * 2^(a-1))`; the delay is equal jitter, `base/2 + rand(0, base/2)` milliseconds (floored). There is no backoff before a re-delivery caused by an ACK timeout. By default (`MAX_DELIVERY_ATTEMPTS=0`) there is no attempt cap: `maxAttempts` is persisted as `null` and the worker keeps retrying until acknowledged, including after restarts. A positive `MAX_DELIVERY_ATTEMPTS` opts into the finite cap and terminal `DEAD` path.

### Guest channel

```ts
interface GuestChannel {
  deliver(message: { confirmationCode: string; reservationId: string; deliveryId: string }): Promise<'received' | 'failed'>;
}
```

`InMemoryGuestChannel`:

- `deliver` first checks the in-memory failure policy. `offlineFor(ms)` active or `failNext(n) > 0` → `'failed'`, inbox untouched.
- Otherwise the inbox is updated through one unit-of-work commit: create `guestInbox[deliveryId]` or increment its `receiptCount`. Nothing else on an existing entry changes.
- In `auto` mode, unless `dropNextAcks(n) > 0`, the channel invokes the ACK handler bound by the worker at startup. That handler is the same idempotent `DeliveryService.ack(deliveryId)` used by the HTTP endpoint. An ACK-handler error is logged and treated as a dropped ACK; `deliver` still returns `'received'`.
- In `manual` mode the channel never invokes the ACK handler.
- Returns `'received'` once the inbox commit succeeds.

**GuestMessage** — persisted at `guestInbox[deliveryId]`: `deliveryId`, `confirmationCode`, `reservationId`, `receivedAt`, `receiptCount` (≥ 1). One entry per `deliveryId`; duplicates only increase `receiptCount`.

### IdempotencyRecord

Created only when an `Idempotency-Key` is supplied (optional by default). Keyed by `sha256(Idempotency-Key)`: `keyHash`, `requestHash` (SHA-256 of canonical JSON `{guest, reservationId}`), `responseStatus`, `responseBody` (public booking response without `confirmationCode`), `bookingId`, `createdAt`.

### Stored state

```json
{
  "schemaVersion": 1,
  "bookings": { "bkg_<uuid>": { "id": "bkg_<uuid>", "reservationId": "res-1", "guest": "g@example.com", "confirmationCode": "a9x2k", "createdAt": "..." } },
  "codes": { "a9x2k": "bkg_<uuid>" },
  "reservations": { "res-1": "bkg_<uuid>" },
  "deliveries": { "<uuid>": { "id": "<uuid>", "bookingId": "bkg_<uuid>", "state": "PENDING", "attempts": 0, "maxAttempts": null, "nextAttemptAt": "...", "attemptToken": null, "lastAttemptAt": null, "lastError": null, "createdAt": "...", "updatedAt": "...", "ackedAt": null, "deadAt": null } },
  "idempotency": { "<sha256>": { "keyHash": "<sha256>", "requestHash": "<sha256>", "responseStatus": 201, "responseBody": { "booking": { "id": "bkg_<uuid>", "reservationId": "res-1", "guest": "g@example.com", "createdAt": "..." } }, "bookingId": "bkg_<uuid>", "createdAt": "..." } },
  "guestInbox": { "<uuid>": { "deliveryId": "<uuid>", "confirmationCode": "a9x2k", "reservationId": "res-1", "receivedAt": "...", "receiptCount": 1 } }
}
```

Invariants checked on every read and before every write: valid JSON, `schemaVersion === 1`, schema-valid collections, each `bookings[id].id === id`, codes and bookings agree 1:1 on `confirmationCode`, reservations and bookings agree 1:1 on `reservationId`, every delivery references an existing booking, every idempotency record references an existing booking, every guest inbox entry references an existing delivery. Any failure on read → `STORAGE_CORRUPT`, never a rewrite.

## 4. API contract

Base URL: `http://localhost:3000`. Swagger UI at `/docs`, OpenAPI JSON at `/docs-json`. All bodies are JSON; all errors use the envelope in §4.7.

### 4.1 Auth matrix

| Endpoint | Default (`AUTH_ENABLED=false`) | When `AUTH_ENABLED=true` |
|---|---|---|
| `POST /bookings` | none (`Idempotency-Key` optional unless `IDEMPOTENCY_REQUIRED=true`) | `X-API-Key` header (`Idempotency-Key` optional unless `IDEMPOTENCY_REQUIRED=true`) |
| `GET /:code` | none | `Authorization: Bearer <JWT>`, scope `bookings:read` |
| `POST /deliveries/:deliveryId/ack` | none (`deliveryId` UUID is the capability) | none (`deliveryId` UUID is the capability) |
| `GET /health` | none | none |
| `POST /auth/token` | disabled: `404 AUTH_DISABLED` | none (`apiKey` in body) |
| `GET /docs`, `GET /docs-json` | none | none |

### 4.2 `POST /bookings`

Headers: `Content-Type: application/json`; `X-API-Key` optional unless `AUTH_ENABLED=true`; `Idempotency-Key` optional unless `IDEMPOTENCY_REQUIRED=true` (when supplied, 1–128 chars from `[A-Za-z0-9._:-]`).

Body (strict; extra fields rejected): `{ "reservationId": string, "guest": email }`

- `reservationId`: trimmed, 1–64 chars, `[A-Za-z0-9._:-]+`.
- `guest`: trimmed, lowercased, valid email, max 254 chars.
- Limit 16 KB; malformed JSON → `400 INVALID_JSON`; larger → `413 PAYLOAD_TOO_LARGE`.

`201`:

```json
{
  "booking": {
    "id": "bkg_...",
    "reservationId": "res-1",
    "guest": "guest@example.com",
    "createdAt": "2026-12-17T12:00:00.000Z"
  }
}
```

The confirmation code is delivered **only out-of-band** (guest channel + persisted guest inbox) and is never present in this response, any idempotency replay body, or delivery fields. No delivery id, delivery state, or guest channel data. A replay (when `Idempotency-Key` is supplied, or required) returns the stored `201` body with header `Idempotency-Replayed: true`. Errors: `400` (`VALIDATION_ERROR`, `INVALID_JSON`, `MISSING_IDEMPOTENCY_KEY` when required, `INVALID_IDEMPOTENCY_KEY` when supplied), `401` only when `AUTH_ENABLED=true` (`AUTH_MISSING`, `AUTH_INVALID_API_KEY`), `409` (`RESERVATION_ALREADY_BOOKED`), `413` (`PAYLOAD_TOO_LARGE`), `422` (`IDEMPOTENCY_KEY_CONFLICT`, when a key is supplied), `429` (`RATE_LIMITED`, only when opt-in stretch AC-S1 is enabled), `500` (`STORAGE_WRITE_FAILED`, `CODE_GENERATION_FAILED`, `INTERNAL_ERROR`), `503` (`STORAGE_NOT_INITIALIZED`, `STORAGE_CORRUPT`, `STORAGE_READ_FAILED`).

### 4.3 `POST /auth/token`

Optional auth extra. When `AUTH_ENABLED=false` (default) it returns `404 AUTH_DISABLED`. When `AUTH_ENABLED=true`, body (strict): `{ "apiKey": string }`. Wrong key → `401 AUTH_INVALID_API_KEY`.

`201`: `{ "accessToken": "<jwt>", "tokenType": "Bearer", "expiresIn": 900 }`

JWT HS256 claims: `iss: booking-confirmation-delivery`, `aud: booking-api`, `sub: api-client`, `scope: bookings:read`, `iat`, `exp`, `jti`. Verification enforces algorithm, signature, issuer, audience, expiry, and scope. Missing/non-Bearer header → `AUTH_MISSING`; expired → `AUTH_TOKEN_EXPIRED`; anything else → `AUTH_TOKEN_INVALID`.

### 4.4 `GET /:code`

JWT required only when `AUTH_ENABLED=true`; code format `^[a-z0-9]{5}$` is always validated before lookup.

- `200`: flat booking details `{ id, reservationId, guest, confirmationCode, createdAt }` (no `booking` wrapper)
- `400 INVALID_CODE_FORMAT`: wrong length, uppercase, symbols, spaces, SQL-like strings
- `404 BOOKING_NOT_FOUND`: well-formed but unknown
- `401` (only when `AUTH_ENABLED=true`): token errors

### 4.5 `POST /deliveries/:deliveryId/ack`

No body required; any body is ignored. `deliveryId` must be UUID format, else `400 VALIDATION_ERROR`. Unknown UUID → `404 DELIVERY_NOT_FOUND`.

- `SENT` → `ACKED`: sets `ackedAt`, clears `attemptToken`; `200`.
- `ACKED` → no-op `200` with identical body and unchanged `ackedAt`.
- `PENDING` → `409 DELIVERY_NOT_SENT`.
- `DEAD` → `409 DELIVERY_DEAD`.

`200`: `{ "deliveryId": "...", "state": "ACKED", "attempts": 2, "ackedAt": "..." }`

### 4.6 `GET /health`

No auth. `200`:

```json
{ "status": "ok", "uptimeSeconds": 12.3, "storage": { "readable": true }, "deliveries": { "pending": 1, "dead": 0 } }
```

Storage unreadable at runtime → `503` standard error envelope (`STORAGE_NOT_INITIALIZED`, `STORAGE_CORRUPT`, or `STORAGE_READ_FAILED`).

### 4.7 Error envelope and codes

Every error response:

```json
{ "error": { "code": "VALIDATION_ERROR", "message": "…", "file": "src/…", "line": 42, "requestId": "…" } }
```

`code`, `message`, `requestId` are always present. `file` and `line` are stack-derived (the frame where the error was raised, relative to the project root where possible) and present only when `NODE_ENV !== "production"`. Optional `details` carries field-level validation issues without echoing values. No stack traces in responses.

| HTTP | Codes |
|---|---|
| 400 | `VALIDATION_ERROR`, `INVALID_JSON`, `MISSING_IDEMPOTENCY_KEY`, `INVALID_IDEMPOTENCY_KEY`, `INVALID_CODE_FORMAT` |
| 401 | `AUTH_MISSING`, `AUTH_INVALID_API_KEY`, `AUTH_TOKEN_INVALID`, `AUTH_TOKEN_EXPIRED` |
| 404 | `AUTH_DISABLED` (`POST /auth/token` when `AUTH_ENABLED=false`), `BOOKING_NOT_FOUND`, `DELIVERY_NOT_FOUND`, `ROUTE_NOT_FOUND` |
| 409 | `RESERVATION_ALREADY_BOOKED`, `DELIVERY_NOT_SENT`, `DELIVERY_DEAD` |
| 413 | `PAYLOAD_TOO_LARGE` |
| 422 | `IDEMPOTENCY_KEY_CONFLICT` |
| 429 | `RATE_LIMITED` (stretch AC-S1, implemented) |
| 500 | `STORAGE_WRITE_FAILED`, `CODE_GENERATION_FAILED`, `INTERNAL_ERROR` |
| 503 | `STORAGE_NOT_INITIALIZED`, `STORAGE_CORRUPT`, `STORAGE_READ_FAILED` |

### 4.8 Configuration

Validated at startup (Zod), separate from calls. Invalid config fails fast. Tests build apps through `createMainApp(config, options)` with explicit config objects; environment parsing happens only in `main.ts` and scripts.

| Variable | Default | Rules |
|---|---|---|
| `NODE_ENV` | `development` | `development` \| `test` \| `production` |
| `PORT` | `3000` | integer 0–65535 |
| `STORAGE_FILE` | `./data/state.json` | non-empty |
| `AUTH_ENABLED` | `false` | `true` \| `false`; when `true` requires `API_KEY` + `JWT_SECRET` and enables API key/JWT guards and `/auth/token` |
| `IDEMPOTENCY_REQUIRED` | `false` | `true` \| `false`; when `true` missing `Idempotency-Key` on `POST /bookings` → `400 MISSING_IDEMPOTENCY_KEY` |
| `API_KEY` | unset | min 16 chars; required only when `AUTH_ENABLED=true` |
| `JWT_SECRET` | unset | min 32 chars; required only when `AUTH_ENABLED=true` |
| `JWT_TTL_SECONDS` | `900` | 1–86400 |
| `MAX_DELIVERY_ATTEMPTS` | `0` | 0 = unlimited retries until ACK (`maxAttempts: null`); 1–1000 = opt-in finite cap → terminal `DEAD` |
| `DELIVERY_BACKOFF_BASE_MS` | `500` | 1–600000 |
| `DELIVERY_BACKOFF_MAX_MS` | `30000` | ≥ base |
| `DELIVERY_ACK_TIMEOUT_MS` | `30000` | ≥ 1 |
| `DELIVERY_POLL_INTERVAL_MS` | `500` | ≥ 1 |
| `DELIVERY_WORKER_ENABLED` | `true` | `true` \| `false` |
| `GUEST_MODE` | `auto` | `auto` \| `manual` |
| `LOG_LEVEL` | `info` | `debug` \| `info` \| `warn` \| `error` |
| `RATE_LIMIT_ENABLED` | `false` | opt-in stretch AC-S1; test harness/master defaults disable it except the rate-limit suite |
| `RATE_LIMIT_LIMIT` | `10` | integer 1–100000 requests per TTL window for `POST /bookings` per API key |
| `RATE_LIMIT_TTL_MS` | `60000` | integer 1–3600000 |
| `STORAGE_FAILPOINT` | unset | `beforeRenameOnce`; rejected unless `NODE_ENV=test` |

## 5. Acceptance criteria

Each AC is covered by at least one automated test; the covering tests are listed in §6.

- **AC-1** A valid `POST /bookings` returns `201` with the public booking only: no `confirmationCode`, delivery id, or delivery state. One booking (with its code in storage), code index entry, reservation index entry, `PENDING` delivery (`maxAttempts: null` by default), and (when an `Idempotency-Key` is supplied) idempotency record storing the same code-free response are persisted in one commit.
- **AC-2** 50 concurrent `POST /bookings` with distinct keys produce 50 unique codes matching `^[a-z0-9]{5}$` (verified in persisted state), 50 bookings, 50 deliveries with unlimited retries, no code leaked in responses, no lost updates.
- **AC-3** 20 concurrent requests with the same key and canonical body produce exactly one booking/delivery/record; all 20 responses have status 201 and deeply equal bodies. A sequential replay behaves identically.
- **AC-4** Same key with a different canonical body returns `422 IDEMPOTENCY_KEY_CONFLICT`, leaves the state file byte-identical before/after the request except for nothing else, and the original response remains replayable.
- **AC-5** When `IDEMPOTENCY_REQUIRED=true`, missing `Idempotency-Key` returns `400 MISSING_IDEMPOTENCY_KEY`; a supplied malformed key always returns `400 INVALID_IDEMPOTENCY_KEY`; both persist nothing. By default the header is optional and omitted keys work (AC-26).
- **AC-6** Invalid bodies (missing fields, bad email, wrong types, extra fields, bad `reservationId`, non-object), malformed JSON, and bodies over 16 KB return `400`/`413` with the standard envelope and persist nothing.
- **AC-7** When `AUTH_ENABLED=true`, `POST /bookings` requires a valid `X-API-Key`; `POST /auth/token` exchanges the valid key for a JWT and rejects a wrong key; a JWT presented as `X-API-Key` is rejected. Missing/wrong key → `401`. When auth is disabled (default), the token endpoint returns `404 AUTH_DISABLED` and the header is ignored (AC-26).
- **AC-8** When `AUTH_ENABLED=true`, `GET /:code` rejects missing, malformed, wrong-secret, and expired JWTs with `401` and the matching code; API keys sent as `Authorization`/`X-API-Key` are rejected; a valid JWT succeeds. When auth is disabled (default), no token is required (AC-26).
- **AC-9** `GET /:code` returns booking details flat at the top level (`{id,reservationId,guest,confirmationCode,createdAt}`) for an existing code, `404 BOOKING_NOT_FOUND` for an unknown well-formed code, and `400 INVALID_CODE_FORMAT` for length 4 or 6, uppercase, symbols, spaces, and SQL-like strings.
- **AC-10** Auto mode: the worker claims an attempt, calls the channel with exactly `{confirmationCode, reservationId, deliveryId}`, the inbox stores one message and the emitted ACK leads to `ACKED`; the delivery is never delivered again.
- **AC-11** With `failNext(N)` the first N attempts return `'failed'` and store nothing; the next attempt is accepted, ACKed, and the guest has exactly one message. With `offlineFor(window)` deliveries fail while the window is active and succeed after it. With default config (no cap), retries continue past 8 failures (`maxAttempts: null`) and a restarted app continues the same persisted delivery past the old cap until ACKed.
- **AC-12** Duplicate delivery of the same `deliveryId` stores one `GuestMessage` with `receiptCount` incremented. The inbox is persisted: after an app restart following a stored delivery whose ACK never committed, re-delivery leaves exactly one inbox entry (persisted across restart) with `receiptCount: 2` and the delivery reaches `ACKED`.
- **AC-13** With `dropNextAcks(1)`, the first delivery is stored but not ACKed, leaving `SENT`; after the ACK deadline the worker re-delivers, the inbox dedupes, the ACK is emitted, and the delivery ends `ACKED` with attempts 2, receiptCount 2, one inbox entry.
- **AC-14** Double ACK returns `200` with identical body and unchanged `ackedAt`; ACK on a never-sent `PENDING` delivery → `409 DELIVERY_NOT_SENT`; ACK on `DEAD` → `409 DELIVERY_DEAD` with state unchanged; unknown UUID → `404 DELIVERY_NOT_FOUND`; malformed ID → `400 VALIDATION_ERROR`.
- **AC-15** With an opt-in finite `MAX_DELIVERY_ATTEMPTS` (e.g. 3), when every attempt fails, after exactly `MAX_DELIVERY_ATTEMPTS` the delivery is `DEAD`; it stays `DEAD`, no further delivery calls occur, late ACK is rejected, and `/health` reports it in `deliveries.dead` with `pending` excluding it.
- **AC-16** A `PENDING` delivery created while the worker was disabled is delivered and `ACKED` after a full app restart on the same storage file, with no duplicate booking or guest inbox entry.
- **AC-17** Missing or corrupt storage causes a clear startup failure without creating or overwriting the file; if storage becomes missing/corrupt at runtime, requests and `/health` return `503` with the matching storage code and the file is not reset.
- **AC-18** A failure after the temp file is staged but before rename returns `500 STORAGE_WRITE_FAILED`; the state file is byte-identical, no code/booking/delivery/record exists, the temp file is cleaned up, and a retry with the same key succeeds with a fresh code.
- **AC-19** Every error response conforms to the envelope; `file` and `line` are present and point at a raising source frame outside production and omitted in production; `requestId` equals the `X-Request-Id` response header.
- **AC-20** Every log line is valid JSON with timestamp, level, message, and non-empty `requestId`; HTTP logs share the response `X-Request-Id`; a safe incoming `X-Request-Id` is echoed, an unsafe one is replaced; logs contain no API key, JWT, `apiKey` value, or Authorization header.
- **AC-21** `/health` requires no auth and reports `ok`, `storage.readable: true`, and accurate `pending`/`dead` counts; with unreadable storage it returns `503`.
- **AC-22** `/docs` returns Swagger UI and `/docs-json` lists `/bookings`, `/auth/token`, `/health`, `/{code}`, `/deliveries/{deliveryId}/ack`, both security schemes, and the documented error responses.
- **AC-23** Manual mode: the worker delivers and the delivery stays `SENT` past poll cycles (one inbox message, no ACK) until `POST /deliveries/:deliveryId/ack` is called over HTTP; that ACK returns `200`, state becomes `ACKED`, and no further delivery occurs.
- **AC-24** Unknown routes return a `404 ROUTE_NOT_FOUND` envelope; invalid inputs never crash the process and the suite observes no unhandled rejections or uncaught exceptions.
- **AC-25** `reservationId` is unique: 20 parallel requests with different keys and the same `reservationId` yield one `201` and nineteen `409 RESERVATION_ALREADY_BOOKED` with one booking/code/delivery. Same key + same body still replays; same key + different body still returns 422.
- **AC-26** Default configuration with no credentials/env extras runs the literal prompt flow: headerless `POST /bookings` returns `201` without `confirmationCode`; the unique code is delivered to the guest channel/inbox; headerless `GET /:code` returns flat booking details; `/auth/token` returns `404 AUTH_DISABLED`; no idempotency record is stored for headerless requests; retries default to unlimited (`maxAttempts: null`); and more than 10 headerless bookings succeed (throttling off by default).

### Stretch criteria (implemented after core + tests were green)

- **AC-S1** When `RATE_LIMIT_ENABLED=true`, `POST /bookings` is limited to 10 requests/minute per API key, excess → `429 RATE_LIMITED`; throttling is off by default and overridden in tests except the rate-limit suite.
- **AC-S2** `SIGTERM` stops worker scheduling, drains the in-flight tick and storage writes, then exits 0.
- **AC-S3** `docker compose up` starts the API with generated credentials and initialized storage in manual mode/open defaults; headerless booking creates out-of-band delivery, flat GET/ACK work, and restart preserves credentials and state.

## 6. Test coverage map

Jest + supertest against the real app. No mocks of storage, unit of work, lock, HTTP layer, or ack endpoint. The only injected difference is `InMemoryGuestChannel` constructed with a failure policy/mode via DI. Each suite uses a fresh temp directory and storage file. Full test names carry `[AC-n]`.

| AC | Covering test(s) |
|---|---|
| AC-1 | `test/bookings.e2e-spec.ts` › `[AC-1] creates booking with code and pending delivery but returns no confirmation code or delivery payload` |
| AC-2 | `test/bookings.e2e-spec.ts` › `[AC-2] 50 parallel bookings with different keys produce 50 unique codes` |
| AC-3 | `test/bookings.e2e-spec.ts` › `[AC-3] 20 parallel requests with the same key create one booking and identical responses`; `[AC-3] sequential replay returns the stored response` |
| AC-4 | `test/bookings.e2e-spec.ts` › `[AC-4] same key with different body returns 422 and persists nothing` |
| AC-5 | `test/bookings.e2e-spec.ts` › `[AC-5] rejects missing and malformed Idempotency-Key when required` |
| AC-6 | `test/bookings.e2e-spec.ts` › `[AC-6] rejects invalid bodies, malformed JSON and oversized payloads` |
| AC-7 | `test/auth.e2e-spec.ts` › `[AC-7] enforces API key on POST /bookings`; `[AC-7] token endpoint exchanges the API key and rejects bad keys`; `[AC-7] rejects a JWT presented as an API key` |
| AC-8 | `test/auth.e2e-spec.ts` › `[AC-8] GET /:code rejects missing, malformed, wrong-secret and expired JWTs`; `[AC-8] rejects API key credentials on GET /:code and accepts a valid JWT` |
| AC-9 | `test/confirmations.e2e-spec.ts` › `[AC-9] returns booking details for a valid code`; `[AC-9] returns 404 for an unknown well-formed code`; `[AC-9] rejects malformed codes` |
| AC-10 | `test/delivery.e2e-spec.ts` › `[AC-10] auto mode delivers exact payload, stores one message, ACKs and never re-delivers` |
| AC-11 | `test/delivery.e2e-spec.ts` › `[AC-11] failNext(N) then accept results in exactly one delivery`; `[AC-11] offlineFor(window) fails during the window then delivers`; `[AC-11] default retries are unlimited past 8 failures and survive restart` |
| AC-12 | `test/delivery.e2e-spec.ts` › `[AC-12] duplicate deliveryId is stored once with receiptCount incremented`; `[AC-12] persisted inbox dedupes after restart between delivery and ACK commit` |
| AC-13 | `test/delivery.e2e-spec.ts` › `[AC-13] dropped ACK leads to re-delivery, dedupe and ACKED` |
| AC-14 | `test/delivery.e2e-spec.ts` › `[AC-14] double ACK is a no-op`; `[AC-14] ACK unknown or malformed deliveryId`; `[AC-14] ACK before SENT returns 409`; `[AC-14] ACK on DEAD returns 409` |
| AC-15 | `test/delivery.e2e-spec.ts` › `[AC-15] exhausting opt-in MAX_DELIVERY_ATTEMPTS moves to terminal DEAD and health dead count` |
| AC-16 | `test/delivery.e2e-spec.ts` › `[AC-16] pending delivery resumes after restart` |
| AC-17 | `test/storage-faults.e2e-spec.ts` › `[AC-17] startup fails clearly on missing or corrupt storage without resetting it`; `[AC-17] runtime corrupt or missing storage returns 503 without reset` |
| AC-18 | `test/storage-faults.e2e-spec.ts` › `[AC-18] failpoint before rename leaves file unchanged and retry succeeds` |
| AC-19 | `test/platform.e2e-spec.ts` › `[AC-19] error envelope includes source in non-production and omits it in production` |
| AC-20 | `test/platform.e2e-spec.ts` › `[AC-20] logs are structured JSON with requestId, X-Request-Id is echoed or generated, and no secrets are logged` |
| AC-21 | `test/platform.e2e-spec.ts` › `[AC-21] health reports storage readable and pending/dead counts`; `[AC-17] runtime corrupt or missing storage returns 503 without reset` also covers the degraded health path |
| AC-22 | `test/platform.e2e-spec.ts` › `[AC-22] Swagger UI and OpenAPI document cover all endpoints, auth schemes and errors` |
| AC-23 | `test/delivery.e2e-spec.ts` › `[AC-23] manual mode stays SENT until HTTP ACK then becomes ACKED` |
| AC-24 | `test/platform.e2e-spec.ts` › `[AC-24] unknown route returns ROUTE_NOT_FOUND envelope`; suite-wide `unhandledRejection`/`uncaughtException` listeners in `test/setup.ts` fail any test that produces one, exercised by `[AC-24] invalid traffic does not produce unhandled rejections` |
| AC-25 | `test/bookings.e2e-spec.ts` › `[AC-25] reservationId is unique including under parallel different keys` |
| AC-26 | `test/defaults.e2e-spec.ts` › `[AC-26] default config accepts the prompt flow without credentials/idempotency, keeps the code out of POST, and returns flat GET details` |
| AC-S1 | `test/rate-limit.e2e-spec.ts` › `[AC-S1] limits POST /bookings to 10 requests per minute per API key` (rate limiting enabled explicitly; disabled by default and in all other suites by the harness) |
| AC-S2 | `test/shutdown.e2e-spec.ts` › `[AC-S2] SIGTERM drains the worker and exits 0 with valid storage` (spawns the real `src/main.ts` process) |
| AC-S3 | `scripts/compose-smoke.sh` (`pnpm test:compose`): builds and starts `docker compose up`, waits for health, verifies generated credentials and initialized storage, creates a headerless booking (asserting no code in POST), waits for manual delivery, reads the code from persisted guest state, calls headerless flat GET, ACKs it, restarts the container preserving credentials/state, then tears down the compose project. Verified with Docker Desktop 29.0.1 / Compose v2.40.3 on 2026-12-17. |

**Uncovered ACs: none.** Every AC-1 through AC-26 and stretch AC-S1 through AC-S3 maps to named automated verification. Unit tests for pure config and backoff logic live under `src/**/*.spec.ts` (`pnpm test`).

## 7. Out of scope

- Admin endpoints of any kind: dead-letter inspection, requeue, retry-now, reset, storage repair. `DEAD` is terminal.
- A separate guest device server, guest control endpoint, guest inbox HTTP API, or supervisor process.
- Real push, email, or SMS providers.
- Real network simulation: no sockets, timeouts, packet loss, or connection failures between worker and guest. Only the `GuestChannel.deliver` result and failure policy model failures.
- Database servers, external queues, Redis, cross-process locking, or multiple API replicas.
- Multiple API keys, user accounts, registration, refresh tokens, revocation, or RBAC beyond the single read scope.
- Idempotency TTL/cleanup, booking listing/search/pagination, booking update/cancellation, and deletion of bookings or guest data.
- Public delivery-status endpoints. Delivery state is observable through ACK responses, the guest channel injected in tests, `/health` counts, logs, and the storage file.
- Metrics, tracing, alerting, log rotation/shipping, UI, HTTPS termination, and production deployment/HA.
- Exactly-once delivery.
