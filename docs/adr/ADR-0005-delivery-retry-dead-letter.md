# ADR-0005: Delivery — outbox, retries, ACK timeout, dead-letter

- Status: Accepted
- Date: 2026-12-17

## Context

A committed booking must eventually be delivered even if the guest is temporarily failing, the process crashes, an ACK is dropped, or the same message is delivered twice. An acknowledged delivery must never be delivered again. The challenge prompt says to keep trying until the guest acknowledges; an optional terminal dead-letter path is useful for operators but must not prevent the default from retrying indefinitely.

## Decision

- **Transactional outbox.** Booking creation writes a `PENDING` delivery with `maxAttempts` captured from config: `null` when `MAX_DELIVERY_ATTEMPTS=0` (default, unlimited retries until ACK), or a positive integer when a finite cap is explicitly configured. `nextAttemptAt = now` is written in the same commit as the booking.
- **Worker.** A sequential polling loop (`DELIVERY_POLL_INTERVAL_MS`) picks deliveries in `PENDING` or `SENT` with `nextAttemptAt <= now`, ordered by `nextAttemptAt`, `createdAt`.
- **Claim before deliver.** In one UoW the worker:
  - when `maxAttempts !== null`, moves a due `SENT` delivery with `attempts >= maxAttempts` to `DEAD` without delivering;
  - otherwise increments `attempts`, sets `state = SENT`, generates a new `attemptToken`, sets `nextAttemptAt = now + DELIVERY_ACK_TIMEOUT_MS`, commits.
  It then calls `GuestChannel.deliver({confirmationCode, reservationId, deliveryId})` outside any lock/UoW.
- **Finalize.** In a second UoW, only if the delivery is still `SENT` with the same `attemptToken`:
  - `'failed'`: finite cap exhausted (`maxAttempts !== null && attempts >= maxAttempts`) → `DEAD`; otherwise (including `maxAttempts === null`) → `PENDING` with `nextAttemptAt = now + backoff`.
  - `'received'` without an ACK: stays `SENT`, `nextAttemptAt = now + ACK timeout` (waiting for a manual ACK or a re-delivery).
  - If an ACK (auto via channel callback or manual via HTTP) won the race, state is `ACKED` and finalization is a no-op.
- **Backoff.** Equal jitter: after failed attempt `a`, `base = min(backoffMax, backoffBase * 2^(a-1))`, delay = `floor(base/2 + rand(0, base/2))`.
- **ACK deadline.** A `SENT` delivery whose `nextAttemptAt` passes is re-claimed. With unlimited retries, or when a finite cap still has attempts remaining, it is re-delivered (the guest inbox dedupes and may ACK again); with a finite cap and exhausted budget, it becomes `DEAD`.
- **Terminal states.** `ACKED`: no worker path selects it; ACK endpoint is a no-op. `DEAD` (reachable only with an opt-in finite cap): never selected again; ACK returns `409 DELIVERY_DEAD`. No requeue path exists.
- **Crash semantics.** A crash after claim but before deliver leaves `SENT`; after restart the worker waits for the deadline and re-delivers, consuming that attempt. A crash after inbox commit but before ACK commit leaves a persisted inbox entry; re-delivery increments `receiptCount` and ACKs. With default unlimited retries, restarts never turn transient failures into permanent loss.

## Consequences

- Positive: at-least-once delivery without holding locks across channel calls; default unlimited retries satisfy "keep trying until acknowledged" and persist across restarts; ACK/retry races are resolved by the attempt token; opt-in dead-letter is deterministic and observable in `/health`; crash between delivery and ACK is covered by the durable inbox.
- Negative: duplicate deliveries are expected; unlimited retries mean a permanently broken guest delivery stays `PENDING`/`SENT` forever unless a finite cap is enabled; single sequential worker limits throughput; the stale `lastError` is informational only.

## Alternatives considered

- Finitely capped retries by default (earlier 8): rejected during the challenge-contract audit because the prompt says retries continue until acknowledged; retained as opt-in via `MAX_DELIVERY_ATTEMPTS`.
- Mark `SENT` only after a successful deliver: an ACK arriving before that write would be rejected or overwritten; more race handling.
- Per-attempt lock held across deliver: unnecessary in-process and fragile if the channel changes.

## Verification

AC-10 to AC-16 and AC-23 in `test/delivery.e2e-spec.ts`; AC-26 in `test/defaults.e2e-spec.ts`.
