# ADR-0007: Auth — API key for writes, short-lived JWT for reads

- Status: Accepted
- Date: 2026-12-17

## Context

Creating bookings is a trusted integration action, and protected environments may want API keys and short-lived read tokens. However, the literal challenge prompt shows headerless `POST /bookings` / `GET /:code` examples and never requires auth. Auth is therefore an opt-in extra (`AUTH_ENABLED=false` by default) rather than a gate on the core API.

## Decision

- `AUTH_ENABLED` defaults to `false`. When disabled, `ApiKeyGuard` and `JwtAuthGuard` allow requests through, and `POST /auth/token` returns `404 AUTH_DISABLED`. `API_KEY` and `JWT_SECRET` are optional in this mode.
- When `AUTH_ENABLED=true` (validation requires both credentials):
  - Single static API key in `API_KEY` (min 16 chars), presented in `X-API-Key`. Comparison is constant-time via SHA-256 digests and `timingSafeEqual` of equal-length buffers. Missing → `AUTH_MISSING`; mismatch → `AUTH_INVALID_API_KEY`.
  - `POST /auth/token` accepts `{ apiKey }` in a strict JSON body, validates it the same way, and issues a JWT. Wrong key → `401 AUTH_INVALID_API_KEY`; invalid body → `400 VALIDATION_ERROR`.
  - JWT: HS256 with `JWT_SECRET` (min 32 chars); `iss=booking-confirmation-delivery`, `aud=booking-api`, `sub=api-client`, `scope=bookings:read`, `iat`, `exp=iat+JWT_TTL_SECONDS` (default 900), `jti` random UUID. Response `201 { accessToken, tokenType: "Bearer", expiresIn }`.
  - `GET /:code` uses `JwtAuthGuard`: requires `Authorization: Bearer <token>`, verifies signature, algorithm allow-list `HS256`, issuer, audience, expiry, and the `bookings:read` scope. Missing/non-Bearer → `AUTH_MISSING`; expired → `AUTH_TOKEN_EXPIRED`; anything else → `AUTH_TOKEN_INVALID`.
  - Credentials are not interchangeable: an API key on `GET /:code` has no Bearer token → 401; a JWT sent as `X-API-Key` fails the API key comparison → 401.
- `POST /deliveries/:deliveryId/ack` and `GET /health` are unauthenticated in both modes. The ack capability is the random UUIDv4 `deliveryId` (122 random bits); manual-mode evaluators call it from Swagger. Health exposes only counts and storage readability.
- Swagger registers two schemes: `apiKey` (`X-API-Key`) and `bearer` (HTTP bearer, JWT), and notes they are enforced only when `AUTH_ENABLED=true`.

## Consequences

- Positive: simple, dependency-light, distinct credentials per direction, short-lived read tokens, both schemes demonstrable in Swagger.
- Negative: static key and single scope, no revocation/refresh/key rotation, and a leaked `deliveryId` allows a premature or forged ACK. In production the ACK would use a signed per-delivery token and the API key would be per-client/rotatable. Tokens are not invalidated by restart unless the secret changes.

## Alternatives considered

- Passport + strategies: extra dependencies and indirection for two simple guards.
- Opaque random tokens stored in state: needs cleanup and storage writes per token; JWT avoids state.
- Rate limiting token issuance: not implemented; the stretch rate limit applies only to booking creation (see ADR-0013).

## Verification

AC-7, AC-8 in `test/auth.e2e-spec.ts` (auth explicitly enabled); AC-14 for unauthenticated ACK capability in `test/delivery.e2e-spec.ts`; AC-26 for auth-disabled defaults in `test/defaults.e2e-spec.ts`.
