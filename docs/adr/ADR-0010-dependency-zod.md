# ADR-0010: Dependency — Zod for runtime validation

- Status: Accepted
- Date: 2026-12-17

## Context

Inputs arrive at several trust boundaries: HTTP bodies, headers, path parameters, the persisted state file, and environment variables. TypeScript types are erased at runtime, and invalid persisted state must be detected as corruption rather than trusted.

## Decision

- Add `zod` (3.25.x) as a runtime dependency.
- Use strict object schemas (extra keys rejected) for `POST /bookings`, `POST /auth/token`, query-free path params, the full persisted state document, and environment configuration.
- Normalization (trim, lowercase) is part of the booking schema so validation and the idempotency canonical hash share one source of truth.
- Zod issues are mapped to safe `details: [{ path, message }]` entries; raw input values are never echoed.
- Swagger schemas are written manually next to controllers; Zod-to-OpenAPI generation is not added.

## Consequences

- Positive: one small, typed validation library covers requests, storage, and env; parsers are easy to unit test; no decorator/class-transformer plumbing.
- Negative: an added dependency; manual Swagger schemas can drift from Zod rules (mitigated by contract tests and colocated definitions); Zod 3 is pinned while Zod 4 is current.

## Alternatives considered

- class-validator + class-transformer: heavier, decorator-based, still needs a separate approach for env/storage schemas.
- Hand-written validators: error-prone across five boundaries, especially persisted state invariants.

## Verification

AC-6, AC-17, AC-25 and all validation-related tests.
