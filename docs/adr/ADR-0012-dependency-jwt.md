# ADR-0012: Dependency — @nestjs/jwt for token signing and verification

- Status: Accepted
- Date: 2026-12-17

## Context

`POST /auth/token` must issue a signed, expiring JWT and `GET /:code` must verify it strictly (algorithm, signature, issuer, audience, expiry, scope). Hand-rolling JWT parsing and signature checks is easy to get subtly wrong.

## Decision

- Add `@nestjs/jwt` 11.x, registered with the configured `JWT_SECRET`.
- Sign with explicit HS256, issuer, audience, subject, JWT ID, and TTL from config. Verify with an explicit secret, `algorithms: ['HS256']`, issuer, and audience; additionally require `scope` to contain `bookings:read`.
- Translate verification failures to typed errors: `TokenExpiredError` → `AUTH_TOKEN_EXPIRED`, everything else → `AUTH_TOKEN_INVALID`, absent/non-Bearer header → `AUTH_MISSING`.
- Do not add Passport or passport-jwt; a single `CanActivate` guard handles bearer verification.

## Consequences

- Positive: standard, maintained JWT implementation with algorithm allow-listing; small API surface; works with the manual Swagger Authorize flow.
- Negative: transitive `jsonwebtoken` dependency; symmetric HS256 means any verifier also holds the signing secret (fine for a single service); no key rotation or revocation.

## Alternatives considered

- Hand-rolled HMAC-SHA256 tokens with `node:crypto`: fewer dependencies but more security-sensitive code (base64url, JSON claims, timing-safe signature comparison, `exp` handling).
- `jsonwebtoken` directly: essentially the same library without Nest ergonomics.

## Verification

AC-7, AC-8 in `test/auth.e2e-spec.ts`.
