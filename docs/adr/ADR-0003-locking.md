# ADR-0003: Locking — in-process keyed async mutex

- Status: Accepted
- Date: 2026-12-17

## Context

Concurrent requests with the same idempotency key must not both create bookings. Code generation must not race. Concurrent commits with different keys must not overwrite each other. There is no database and no multi-process deployment.

## Decision

- Implement a small `KeyedMutex` with `runExclusive(key, fn)`: callers for the same key queue in FIFO order; different keys run independently.
- Lock usage and ordering:
  1. Booking creation: `idem:<sha256(idempotencyKey)>` → unit-of-work commit mutex → `confirmation-code` key inside the transaction.
  2. ACK, worker claim, worker finalize, inbox upsert: unit-of-work commit mutex only.
- The commit mutex is the same `KeyedMutex` with the reserved key `uow:commit`, which prevents lost updates between different idempotency keys.
- Code uniqueness does not rely on the mutex alone: inside the transaction the generated candidate is checked against the `codes` index and retried, and invariants are validated before writing.
- Lock ordering is acyclic (idempotency → commit → code generation), so deadlocks cannot occur.

## Consequences

- Positive: the 20-same-key case does work only once; replays observe the committed record; 50 different-key creates serialize cleanly.
- Negative: locks are process-local. Running two API processes against the same file would break correctness. All writers queue behind the commit mutex. The nested code-generation key is belt-and-braces at this scale.

## Alternatives considered

- Global mutex for everything including idempotency: simpler but makes same-key requests wait on unrelated work and hides the keyed semantics required by the brief.
- File locks: needed only for multi-process, which is out of scope.

## Verification

AC-2, AC-3, AC-25 (concurrency suites), every delivery suite (serialized worker/ACK commits).
