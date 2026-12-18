# ADR-0006: Confirmation code generation

- Status: Accepted
- Date: 2026-12-17

## Context

Every booking needs a short code that is easy to read aloud, unique, and safe to expose as a lookup key (lookup itself is protected by JWT). The rules require exactly 5 characters from `[a-z0-9]`.

## Decision

- Alphabet: `abcdefghijklmnopqrstuvwxyz0123456789` (36 chars). Code space: 36^5 = 60,466,176 ≈ **60.5M** possible codes.
- Generate each character with `crypto.randomInt(36)` (CSPRNG, unbiased).
- Generation runs inside the booking transaction under the `confirmation-code` keyed mutex. The candidate is checked against the `codes` index; on collision (including a concurrent one) generate another candidate, up to 50 attempts, then throw `500 CODE_GENERATION_FAILED` and discard the draft.
- The `codes` index (`code → bookingId`) is the uniqueness authority across all bookings; codes are never reused because bookings are never deleted.
- Codes are stored and compared exactly, case-sensitive. `GET /:code` validates `^[a-z0-9]{5}$` and never normalizes; uppercase input is `400 INVALID_CODE_FORMAT`.
- The code is persisted on the booking/code index and included in the out-of-band guest payload and flat `GET /:code` response; it is deliberately never included in the `POST /bookings` response or stored idempotency response body (ADR-0015).

## Consequences

- Positive: short and readable; 60.5M space makes collisions rare at demo scale; collisions and races are still handled atomically; unpredictable enough that codes cannot be enumerated by guessing.
- Negative: 5 chars are not a secret (≈ 25.9 bits); access control relies on the JWT on `GET /:code` and on not logging codes. At very large booking counts the birthday collision rate rises; 50 retries is ample for this scope.

## Alternatives considered

- `Math.random()`: not cryptographically strong.
- UUID or longer code: violates the 5-char requirement.
- Pre-generated pool: more state for no benefit.

## Verification

AC-2 (50 unique codes under concurrency), AC-9 (format enforcement), AC-1.
