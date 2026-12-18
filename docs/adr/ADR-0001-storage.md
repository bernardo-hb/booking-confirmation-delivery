# ADR-0001: Storage — one JSON document with atomic temp-file rename

- Status: Accepted
- Date: 2026-12-17

## Context

The challenge forbids a database server. State spans bookings, confirmation codes, reservations, deliveries, idempotency records, and the guest inbox. A crash during a write must not leave a partially applied booking, and a corrupt or missing file must never be silently replaced by an empty one.

## Decision

- All state lives in one JSON file (`STORAGE_FILE`, default `./data/state.json`) with a `schemaVersion` and six collections: `bookings`, `codes`, `reservations`, `deliveries`, `idempotency`, `guestInbox`.
- Writes serialize the validated draft to a temp file in the same directory, `fsync` it, then atomically `rename` it over the state file, followed by a best-effort directory fsync. Rename is the commit point.
- Reads parse and validate the file with Zod and check referential invariants before use. Failures map to typed errors: missing → `STORAGE_NOT_INITIALIZED`, invalid/corrupt → `STORAGE_CORRUPT`, other read errors → `STORAGE_READ_FAILED`.
- The file is created only by the explicit `pnpm storage:init` script (exclusive create, refuses to overwrite). The application never creates or resets storage.
- On startup the storage is read once; failure aborts startup with a clear error and non-zero exit. Runtime read failures surface as `503` from requests and `/health`, leaving the file untouched.
- A one-shot `beforeRenameOnce` failpoint is supported only when `NODE_ENV=test`, so tests can exercise the crash window through the real storage code.

## Consequences

- Positive: atomic, crash-safe commits with no external service; trivial inspection and backups; no silent data loss.
- Negative: every write rewrites the whole document and the state must fit in memory; throughput is bounded by serialized writes; single-process only (no lock file); POSIX filesystem assumed; orphan temp files from a hard kill are ignored and never read.

## Alternatives considered

- SQLite: transactional and fast but adds a native dependency and feels like a database server for this exercise.
- File per entity: partial writes across booking/code/delivery/idempotency require a multi-file journal to stay atomic.
- In-memory store: loses data on restart, contradicts the restart scenarios.

## Verification

`test/storage-faults.e2e-spec.ts` (AC-17, AC-18), all booking and delivery suites (persistence and restart).
