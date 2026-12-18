# ADR-0009: Logging and error envelope

- Status: Accepted
- Date: 2026-12-17

## Context

Operations need to correlate every log line and error with one request, in a machine-readable way. Responses must expose a stable error shape, with source locations only outside production, and must never leak secrets or stack traces to clients.

## Decision

- **Logger.** A custom `JsonLogger` writes one JSON object per line via an injectable writer (stdout in production, captured array/file in tests). Every line has `timestamp`, `level`, `message`, `requestId`, plus optional structured fields and `context`. No pino/winston dependency.
- **Request context.** An Express middleware assigns a request ID: a valid incoming `X-Request-Id` (`^[A-Za-z0-9._-]{8,64}$`) is reused, otherwise `req_<uuid>` is generated. It is stored in `AsyncLocalStorage`, attached to the request, and returned as the `X-Request-Id` response header on every response, including errors. HTTP completion logs record method, matched route pattern (not the raw URL with codes), status, and duration.
- **Background work.** Each worker tick and delivery attempt runs inside its own context with a generated `wrk_<uuid>` request ID. IDs generated for full attempts are reused by claim, channel, and finalize logs of that attempt. Startup/script logs use `requestId: "system"`.
- **Errors.** Services throw typed `AppError`s carrying a code, HTTP status, optional safe details, and an optional cause. `Error.captureStackTrace(this, new.target)` makes the first frame the raising call site. Unknown errors map to `INTERNAL_ERROR` with a generic message.
- **Envelope.** Every error, including framework 404s, body-parser errors, and storage failures, is rendered as `{ error: { code, message, requestId, file?, line?, details? } }`. `file`/`line` come from parsing the stack (first frame outside the error-handling plumbing, original cause preferred for wrapped errors), are relativized to the project root, and are omitted when `NODE_ENV=production`. Stack traces never appear in responses.
- **Error surfaces.** A global Nest exception filter handles route/guard/service errors. An Express error middleware placed after the JSON parser handles body-parser failures (`INVALID_JSON`, `PAYLOAD_TOO_LARGE`). Both use the same envelope builder.
- **Redaction.** Handlers never log headers, bodies, API keys, JWT secrets, JWTs, or guest emails. Log lines carry identifiers (request ID, booking ID, delivery ID, state, attempt, outcome) and error metadata. Tests assert secrets are absent from captured logs.

## Consequences

- Positive: every log and error is traceable to a request or worker attempt; no logging dependency; client-safe errors with developer source locations; consistent envelope across Nest and middleware errors.
- Negative: hand-rolled logger lacks transports/rotation; `requestId: "system"` is shared by startup lines; stack-derived locations for framework errors may point inside `node_modules`.

## Alternatives considered

- nestjs-pino/pino: better ecosystem but an extra dependency and configuration for a JSON line writer.
- Returning stack traces: leaks internals.
- Nest's default logger: text output without guaranteed requestId.

## Verification

AC-19, AC-20 in `test/platform.e2e-spec.ts`; all suites assert envelopes on their errors.
