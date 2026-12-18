# ADR-0004: Idempotency — scoped key, canonical body hash, stored response

- Status: Accepted
- Date: 2026-12-17

## Context

Clients retry `POST /bookings` after timeouts and may send the same key twice concurrently. The API must return the original result for the same request and reject reusing a key for a different request, without creating duplicate bookings or deliveries. The challenge's minimal example sends no idempotency header, so this protection must not block headerless requests.

## Decision

- `Idempotency-Key` is an opt-in/optional extra: omitted by default (no idempotency record is stored); enforced as required only when `IDEMPOTENCY_REQUIRED=true` (missing → `400 MISSING_IDEMPOTENCY_KEY`). When supplied (or required), it must be 1–128 chars from `[A-Za-z0-9._:-]`; empty/undefined while required or malformed supplied values → `400` (`MISSING_IDEMPOTENCY_KEY` / `INVALID_IDEMPOTENCY_KEY`).
- Canonical body is the Zod-parsed, normalized request: `reservationId` trimmed, `guest` trimmed and lowercased. `requestHash = sha256(JSON.stringify({ guest, reservationId }))`; record key = `sha256(key)`.
- Headerless requests skip the idempotency mutex/lookup/record and still run reservation uniqueness, code generation, booking/delivery creation in one UoW commit. When a key is supplied, inside the UoW and under the per-key mutex:
  - record exists and hash matches → return the stored `201` status/body (replay);
  - record exists and hash differs → `422 IDEMPOTENCY_KEY_CONFLICT`, no record change;
  - no record → check reservation uniqueness, generate code, create booking/code/reservation/delivery/record in one commit.
- The stored response body is the public booking shape without `confirmationCode`, exactly matching the live `201` response (the code is only delivered out-of-band).
- Only committed creations create records. Validation failures, 409 reservation conflicts, 422 conflicts, and storage failures leave no record, so a later retry executes fresh.
- No TTL or cleanup: records live as long as the state file.
- Replay responses add `Idempotency-Replayed: true`; body and status are identical. `X-Request-Id` is per HTTP request.
- Idempotency keys are global for the single configured API key.

## Consequences

- Positive: retries and concurrent duplicates are safe even when the first response was lost after commit; same key with a different payload is unambiguous.
- Negative: unbounded growth; a single namespace would collide if multiple API keys were later added (would need a principal-scoped key); 4xx errors are not cached; headerless callers are not protected from duplicate submissions (use `Idempotency-Key` or enable `IDEMPOTENCY_REQUIRED=true` when retries are expected).

## Alternatives considered

- Store raw headers and compare bodies: fragile against JSON key order and email casing.
- Cache error responses too: complicates retry semantics and adds little value.

## Verification

AC-3, AC-4, AC-5, AC-25 in `test/bookings.e2e-spec.ts`; AC-26 in `test/defaults.e2e-spec.ts` (headerless default path).
