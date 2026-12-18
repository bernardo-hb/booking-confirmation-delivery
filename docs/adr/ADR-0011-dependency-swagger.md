# ADR-0011: Dependency — @nestjs/swagger and swagger-ui-express

- Status: Accepted
- Date: 2026-12-17

## Context

The challenge requires Swagger at `/docs`, Authorize support for both the API key and JWT schemes, and documented error responses. Evaluators also use Swagger to call the ACK endpoint in manual guest mode.

## Decision

- Add `@nestjs/swagger` 11.x (matching Nest 11) and `swagger-ui-express` (with `@types/swagger-ui-express` as a dev dependency).
- Build the OpenAPI document with `DocumentBuilder`: title, description, version, `apiKey` scheme (`X-API-Key` header) and `bearer` scheme (HTTP bearer, JWT). Mount UI at `/docs` and JSON at `/docs-json`.
- Controllers declare `@ApiTags`, `@ApiOperation`, `@ApiParam`, `@ApiBody`, `@ApiResponse` (including the shared error envelope schema for every documented error status), and `@ApiSecurity('apiKey')` or `@ApiSecurity('bearer')` for the opt-in auth schemes, with operation descriptions noting they are enforced only when `AUTH_ENABLED=true`.
- Request/response schemas are written manually to mirror the Zod definitions; the platform test checks paths, security schemes, and error responses in `/docs-json` to catch drift.

## Consequences

- Positive: first-class Nest integration, interactive Authorize for both schemes, generated OpenAPI JSON for contract checks, no separate OpenAPI YAML to maintain.
- Negative: two added packages (Swagger 12 was avoided because it requires Nest 12); manual schema maintenance; docs are publicly reachable (acceptable for the challenge).

## Alternatives considered

- Static `openapi.yaml` plus a generic UI: less integration with controllers and easy to let rot.
- `@nestjs/swagger` without `swagger-ui-express`: not reliably self-contained for Nest 11 on Express.

## Verification

AC-22 in `test/platform.e2e-spec.ts`; manual-mode walkthrough in README.
