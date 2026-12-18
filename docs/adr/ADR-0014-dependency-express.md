# ADR-0014: Dependency — Direct express dependency for JSON body parsing

- Status: Accepted
- Date: 2026-12-17

## Context

`createMainApp` registers `express.json({ limit: '16kb', strict: true, type: 'application/json' })` explicitly so the 16 KB limit and body-parser error mapping are under our control (AC-6, AC-19). `express` was only a transitive dependency of `@nestjs/platform-express`. Under pnpm's strict `node_modules` layout, `require('express')` from compiled `dist/app.factory.js` failed in the pruned production container with `Cannot find module 'express'` during the Docker Compose verification of AC-S3.

## Decision

- Declare `express` 5.x directly in `dependencies` (resolved to the same 5.2.1 version already used by `@nestjs/platform-express`).
- Keep using `express.json` directly; do not rely on a transitively hoisted package at runtime.

## Consequences

- Positive: explicit runtime dependency; the pruned production image starts reliably; no version duplication because the range resolves to the platform-express version.
- Negative: one additional direct dependency line in `package.json`; `@types/express` remains a dev dependency used only for compile-time types.

## Alternatives considered

- `app.useBodyParser('json', { limit: '16kb' })` from `NestExpressApplication`: avoids the direct dependency but hides the exact parser/type configuration and pushes error mapping through Nest's wrapper; less transparent for the documented error envelope behavior.
- Keep transitive reliance and avoid pruning dev/prod: fails under pnpm's strict layout in Docker and makes the runtime resolution accidental.

## Verification

AC-6 (`test/bookings.e2e-spec.ts`), AC-19 (`test/platform.e2e-spec.ts`), and the Docker Compose smoke test for AC-S3.
