# ADR-0002: Unit of work — clone draft, commit atomically, discard on error

- Status: Accepted
- Date: 2026-12-17

## Context

Creating a booking touches six collections. A delivery attempt touches delivery and guest inbox, plus the delivery again on finalization. Every write must be all-or-nothing, and no code may mutate the stored state directly.

## Decision

- `UnitOfWork.run(work)` executes under a global in-process commit mutex:
  1. Read and validate the current state from disk.
  2. Deep-clone it into a draft.
  3. Run `work(draft)` (may be async, but must not perform network I/O; there is no network in this system).
  4. Validate the draft and write it with the atomic storage write.
  5. On any error, discard the draft and rethrow; the file is untouched.
- `UnitOfWork.read(reader)` is a read-only helper that validates and returns derived data without writing.
- Every mutation in the codebase goes through `UnitOfWork.run`: booking creation, ACK transitions, worker claim, worker finalization, guest inbox upsert.
- No lock or unit of work is held while `GuestChannel.deliver` runs. A worker attempt is three separate pieces: claim commit → deliver call → finalization commit.

## Consequences

- Positive: multi-entity invariants hold atomically; a crash before rename leaves the previous file byte-identical; concurrency cannot lose updates because read-modify-write is serialized at the commit mutex.
- Negative: all writers serialize, including unrelated bookings and ACKs; each transaction rewrites the file; an async callback that waits on external I/O would stall writers (programmer discipline, no network exists in callbacks).

## Alternatives considered

- Optimistic version check with retries: more parallelism but retry loops in every caller and no benefit at this scale.
- Mutating shared state then persisting: violates the never-mutate-stored-state rule and risks leak on error.

## Verification

AC-18 (failpoint before rename), AC-2 (50 parallel creates, no lost updates), AC-25, AC-15, AC-13.
