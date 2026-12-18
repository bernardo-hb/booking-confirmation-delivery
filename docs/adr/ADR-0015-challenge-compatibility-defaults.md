# ADR-0015: Challenge-compatibility defaults and opt-in extras

- Status: Accepted
- Date: 2026-12-17

## Context

A requirements audit compared the running system against the literal take-home prompt. The core implementation and its own spec were strong, but several defaults/extras encoded stricter choices than the prompt examples: `POST /bookings` returned `confirmationCode` (the prompt requires delivery out-of-band, not through the POST response), retries stopped at 8 attempts with `DEAD`, the prompt's headerless examples failed because `X-API-Key` and `Idempotency-Key` were mandatory, JWT was required for `GET /:code`, a 10/min rate limit was enabled by default, and `GET /:code` nested booking fields under `{ booking: ... }`.

## Decision

Adopt challenge-first defaults while retaining stricter protections as opt-in env flags:

| Concern | Default | Opt-in / retained extra |
|---|---|---|
| Confirmation in `POST /bookings` | Never included in live or stored idempotency response; only out-of-band delivery + `GET /:code` | — |
| `GET /:code` shape | Flat booking object `{ id, reservationId, guest, confirmationCode, createdAt }` | — |
| Retry cap | `MAX_DELIVERY_ATTEMPTS=0` → `maxAttempts: null`, unlimited retries across outages/restarts until ACKed | Positive `MAX_DELIVERY_ATTEMPTS` (1–1000) → terminal `DEAD` |
| Auth | `AUTH_ENABLED=false`: open POST/GET; `/auth/token` → `404 AUTH_DISABLED`; credentials optional | `AUTH_ENABLED=true`: `X-API-Key` on POST, HS256 JWT on GET, `/auth/token` active |
| Idempotency | `Idempotency-Key` optional; omitted requests store no idempotency record | Supplying the header always activates replay/conflict semantics; `IDEMPOTENCY_REQUIRED=true` makes it mandatory |
| Rate limiting | `RATE_LIMIT_ENABLED=false` | `RATE_LIMIT_ENABLED=true` applies AC-S1 limits |
| Compose | Manual guest mode + open API; credentials still generated/persisted on volume | Override `AUTH_ENABLED=true`, `IDEMPOTENCY_REQUIRED=true`, `RATE_LIMIT_ENABLED=true`, `GUEST_MODE=auto` |

Test harnesses for the stricter suites explicitly set `AUTH_ENABLED=true` and `IDEMPOTENCY_REQUIRED=true`; a dedicated `test/defaults.e2e-spec.ts` (`AC-26`) exercises the real default headerless flow and verifies no code leaks, flat GET, auth-disabled token endpoint, no idempotency record, unlimited retries, and no throttling past 10 bookings.

## Consequences

- Positive: literal prompt examples work without setup; out-of-band delivery is provable; retries never incorrectly dead-letter while a guest is offline; strict behavior remains available for demos/tests.
- Negative: default deployments are open and unthrottled, and headerless callers are not protected against duplicate submissions; these are acceptable for the local take-home scope and documented prominently in the README. The state schema allows `maxAttempts: null` while remaining backward-compatible with existing positive integers.

## Alternatives considered

- Keep strict defaults and only document deviations: rejected because evaluator curl/tests using the prompt examples would fail.
- Remove auth/idempotency/throttling/dead-letter entirely: rejected; these extras are valuable, already tested, and can be enabled without affecting the default contract.
- Keep the code in POST to simplify manual testing: rejected; violates the explicit out-of-band requirement. Manual testers instead read the code from persisted guest inbox/log-delivery state.

## Verification

`test/defaults.e2e-spec.ts` (`AC-26`), updated `test/bookings.e2e-spec.ts` (`AC-1`, `AC-2`, `AC-5`), `test/auth.e2e-spec.ts`, `test/confirmations.e2e-spec.ts`, `test/delivery.e2e-spec.ts` (`AC-11`, `AC-15`), `test/storage-faults.e2e-spec.ts` (`AC-18`), `src/config/app-config.spec.ts`, and `scripts/compose-smoke.sh` (`pnpm test:compose`).
