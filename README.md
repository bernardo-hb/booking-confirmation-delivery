# Booking Confirmation Delivery

A single-process NestJS API that creates bookings with a unique 5-character confirmation code, records an outbox delivery, and reliably delivers `{ confirmationCode, reservationId, deliveryId }` to an in-process guest channel until the guest acknowledges it. The confirmation code is **never returned by `POST /bookings`**: it is delivered out-of-band, deduplicated in the persisted guest inbox, and readable via `GET /:code`.

Core API works out of the box with no credentials or extra headers. Retries are unlimited by default, storage is one crash-safe asynchronous JSON document (no database), and optional extras (API key + JWT auth, idempotency keys, per-API-key rate limiting, graceful shutdown, Docker Compose, Swagger) are opt-in.

The full agreed contract lives in [`specs/spec.md`](specs/spec.md); architecture decisions are recorded in [`docs/adr/`](docs/adr/); actual timings are in [`docs/TIME_LOG.md`](docs/TIME_LOG.md).

## Quick start (local)

Requirements: Node 22+ (developed on Node 25), pnpm 10 (`packageManager` pins `pnpm@10.24.0`).

```bash
pnpm install
pnpm storage:init       # explicitly creates ./data/state.json; refuses to overwrite an existing file
pnpm start:dev          # http://localhost:3000, Swagger UI at /docs
```

No `.env` is required by default. Try the challenge flow immediately:

```bash
curl -s -X POST http://localhost:3000/bookings \
  -H 'Content-Type: application/json' \
  -d '{"reservationId":"R123","guest":"ana@example.com"}'
# 201 {"booking":{"id":"bkg_...","reservationId":"R123","guest":"ana@example.com","createdAt":"..."}}
```

The confirmation code is delivered to the simulated guest channel (persisted in `guestInbox` and visible in `data/state.json`); see the [manual guest walkthrough](#playing-the-guest-in-manual-mode-swagger) to play the guest yourself.

Startup is deliberately strict: a missing, corrupt, or invariant-violating `STORAGE_FILE` fails startup (and runtime requests/`/health` return `503`) without ever recreating or resetting the file. There is no automatic reset.

Other commands:

| Command | Purpose |
|---|---|
| `pnpm build` | Compile to `dist/` |
| `pnpm start:prod` | Run compiled `dist/main.js` (after `pnpm build`) |
| `pnpm lint` | ESLint with `--fix` |
| `pnpm test` | Unit tests (`src/**/*.spec.ts`: backoff, config) |
| `pnpm test:e2e` | All Jest + supertest e2e suites (`test/*.e2e-spec.ts`) |
| `pnpm test:compose` | Automated Docker Compose smoke test (requires a running Docker daemon) |
| `pnpm seed:credentials` | Optional: write `.env` with generated `API_KEY` + `JWT_SECRET` for enabling auth; `-- --force` overwrites |
| `pnpm storage:init` | Create the empty state document if absent |

## Step-by-step testing guide

Use this walkthrough to verify the project from a clean checkout. Choose **A** for the fastest automated verification, then **B/C/D** to test the running API manually (curl, Swagger, Docker). Every acceptance criterion is mapped to a named test in [`specs/spec.md`](specs/spec.md) §6, and the plain-language reason behind each design choice is in the “Architectural decisions and gaps covered” list in §2.

### A. Automated verification (recommended first)

1. Install dependencies:

   ```bash
   pnpm install
   ```

2. Run static checks, compilation and unit tests:

   ```bash
   pnpm lint
   pnpm build
   pnpm test
   ```

   Expected: lint and build succeed; Jest reports **2 suites / 9 tests passed** (config validation and backoff).

3. Run the full end-to-end suite:

   ```bash
   pnpm test:e2e
   ```

   Expected: **9 suites / 42 tests passed** (roughly 15–20 s). The suite starts the real Nest application with real storage/UoW/locks/HTTP/ACK endpoints, creates a fresh temp storage directory per harness, and uses the strict extras (auth/idempotency) for those suites while the defaults suite exercises the headerless challenge flow. It does not need `.env` or `data/state.json`, and test names carry `[AC-1]`…`[AC-26]`, `[AC-S1]`, `[AC-S2]`.

   Run one criterion on demand (examples):

   ```bash
   pnpm exec jest --config ./test/jest-e2e.json -t 'AC-13'
   pnpm exec jest --config ./test/jest-e2e.json -t 'AC-17'
   pnpm exec jest --config ./test/jest-e2e.json -t 'AC-26'
   pnpm exec jest --config ./test/jest-e2e.json -t 'AC-S2'
   ```

4. If Docker is installed and its daemon is running, run the Compose smoke test:

   ```bash
   docker info >/dev/null && pnpm test:compose
   ```

   Expected: ends with `Compose smoke test passed.` It builds/starts the container on host port `3100`, verifies generated credentials + initialized storage, creates a headerless booking, confirms the POST response has no confirmation code, waits for the manual-mode guest delivery, reads the code from persisted guest state, calls headerless flat `GET /:code`, sends HTTP ACK, restarts the container checking credentials/state persistence, then removes the compose project and volume. If `3100` is busy: `API_PORT=3200 pnpm test:compose`.

### B. Manual walkthrough — auto mode with curl

This verifies the default open API, out-of-band delivery, auto ACK, flat GET, optional idempotency extras, health, and graceful shutdown.

1. In **Terminal 1**, prepare a clean local demo state and start the API:

   ```bash
   pnpm install
   rm -f .env data/state.json   # only for a clean local demo; never delete state while the server is running
   pnpm storage:init
   pnpm start:dev               # keep running; Swagger at http://localhost:3000/docs
   ```

2. In **Terminal 2**, set the base URL and check health:

   ```bash
   export BASE=http://localhost:3000
   curl -s "$BASE/health"
   ```

   Expected: `200` JSON with `"status":"ok"`, `"storage":{"readable":true}`, `"deliveries":{"pending":0,"dead":0}`.

3. Create a booking exactly like the challenge example (no auth or idempotency header):

   ```bash
   CREATE="$(curl -s -X POST "$BASE/bookings" \
     -H 'Content-Type: application/json' \
     -d '{"reservationId":"R123","guest":"Ana@Example.COM"}')"
   printf '%s\n' "$CREATE"
   ```

   Expected: `201` body `{"booking":{"id":"bkg_...","reservationId":"R123","guest":"ana@example.com","createdAt":"..."}}` — note the guest is trimmed/lowercased and **there is no `confirmationCode`, delivery id, or delivery state in the response**.

4. Wait one worker poll (~1 s), then verify the out-of-band guest delivery and read the code from the persisted guest channel output:

   ```bash
   sleep 1
   node -e "const s=require('./data/state.json'); const d=Object.values(s.deliveries)[0]; const b=s.bookings[d.bookingId]; console.log(JSON.stringify({confirmationCode:b.confirmationCode,deliveryId:d.id,state:d.state,attempts:d.attempts,maxAttempts:d.maxAttempts,inbox:s.guestInbox[d.id]},null,2))"
   CODE="$(node -e "const s=require('./data/state.json'); const d=Object.values(s.deliveries)[0]; console.log(s.bookings[d.bookingId].confirmationCode)")"
   ```

   Expected: `confirmationCode` matches `^[a-z0-9]{5}$`, `maxAttempts: null` (unlimited default), `state: "ACKED"`, `attempts: 1`, and one `guestInbox` entry with `receiptCount: 1`. The server logs (Terminal 1) show `guest.message.stored`, `delivery.attempt.finished` (`state: "ACKED"`), and `http.request.completed` JSON lines with no guest email or raw code.

5. Read the booking using the flat `GET /:code` response (no auth by default):

   ```bash
   curl -s "$BASE/$CODE"
   ```

   Expected: `200` JSON flat at the top level: `{ "id": "bkg_...", "reservationId": "R123", "guest": "ana@example.com", "confirmationCode": "<code>", "createdAt": "..." }`.

6. Optional idempotency/conflict checks (only send `Idempotency-Key` when you want this extra):

   ```bash
   # Same key + same canonical body -> replay (Idempotency-Replayed: true)
   curl -s -i -X POST "$BASE/bookings" \
     -H 'Idempotency-Key: idem-manual-1' \
     -H 'Content-Type: application/json' \
     -d '{"reservationId":"R124","guest":"guest@example.com"}'
   curl -s -i -X POST "$BASE/bookings" \
     -H 'Idempotency-Key: idem-manual-1' \
     -H 'Content-Type: application/json' \
     -d '{"reservationId":" R124 ","guest":"GUEST@EXAMPLE.COM"}'

   # Same key + different canonical body -> 422 IDEMPOTENCY_KEY_CONFLICT
   curl -s -o /dev/null -w 'conflict body: %{http_code}\n' -X POST "$BASE/bookings" \
     -H 'Idempotency-Key: idem-manual-1' \
     -H 'Content-Type: application/json' \
     -d '{"reservationId":"R124","guest":"other@example.com"}'

   # Already-taken reservationId without a key -> 409 RESERVATION_ALREADY_BOOKED
   curl -s -o /dev/null -w 'taken reservation: %{http_code}\n' -X POST "$BASE/bookings" \
     -H 'Content-Type: application/json' \
     -d '{"reservationId":"R123","guest":"other@example.com"}'
   ```

   Expected: replay returns the identical body plus header `Idempotency-Replayed: true`; conflicts return `422` and `409`; failed requests persist nothing.

7. Verify auto-ACK health and stop the server with `Ctrl+C` in **Terminal 1**. Expected logs: `server.shutdown.signal`, `delivery.worker.stopped`, `server.shutdown.complete`; the process exits with code `0`; `/health` reports `pending: 0, dead: 0`.

### C. Manual walkthrough — play the guest in manual mode

The detailed click-by-click Swagger version is in [Playing the guest in manual mode (Swagger)](#playing-the-guest-in-manual-mode-swagger). Quick CLI version:

1. Stop the auto-mode server, then start in manual mode (existing state is reused; or repeat B-1 with `GUEST_MODE=manual pnpm start:dev`):

   ```bash
   GUEST_MODE=manual pnpm start:dev
   ```

2. In **Terminal 2** (re-export `BASE` if you opened a new terminal), create another booking with a new `reservationId`:

   ```bash
   curl -s -X POST "$BASE/bookings" \
     -H 'Content-Type: application/json' \
     -d '{"reservationId":"R200","guest":"manual@example.com"}'
   ```

3. Wait one poll (~1 s), then find the `SENT` delivery and its code in the persisted guest inbox (or copy the `deliveryId` from the `guest.message.stored` log line in Terminal 1):

   ```bash
   sleep 1
   DELIVERY_ID="$(node -e "const s=require('./data/state.json'); const d=Object.values(s.deliveries).find((x)=>x.state==='SENT'); if(!d) process.exit(1); console.log(d.id)")"
   CODE="$(node -e "const s=require('./data/state.json'); const d=s.deliveries['$DELIVERY_ID']; console.log(s.bookings[d.bookingId].confirmationCode)")"
   echo "delivery=$DELIVERY_ID code=$CODE"
   node -e "const s=require('./data/state.json'); const d=s.deliveries['$DELIVERY_ID']; console.log(JSON.stringify({state:d.state,attempts:d.attempts,ackedAt:d.ackedAt,inbox:s.guestInbox['$DELIVERY_ID']},null,2))"
   ```

   Expected: `state: "SENT"`, `attempts: 1`, `ackedAt: null`, and one inbox entry with `confirmationCode` and `receiptCount: 1`. Wait another poll interval and re-run: it stays `SENT` because manual mode waits for your HTTP ACK. `GET /$CODE` works now (flat booking) without auth.

4. Send the guest ACK over HTTP, then send it a second time:

   ```bash
   curl -s -X POST "$BASE/deliveries/$DELIVERY_ID/ack"
   curl -s -X POST "$BASE/deliveries/$DELIVERY_ID/ack"
   ```

   Expected both calls: `200` with the identical body `{"deliveryId":"<uuid>","state":"ACKED","attempts":1,"ackedAt":"<same timestamp>"}`; storage shows `state: "ACKED"` and the inbox `receiptCount` still `1`.

### D. Docker Compose manual check

1. Start the stack and wait for health:

   ```bash
   docker compose up --build -d
   docker compose ps          # wait until STATUS is "Up ... (healthy)"
   docker compose logs api    # first start prints generation/storage messages
   ```

   If host port `3000` is busy: `API_PORT=3100 docker compose up --build -d` and use `http://localhost:3100`.

2. Create a headerless booking and smoke-check health/docs:

   ```bash
   curl -s -X POST http://localhost:3000/bookings \
     -H 'Content-Type: application/json' \
     -d '{"reservationId":"R123","guest":"ana@example.com"}'
   curl -s http://localhost:3000/health
   curl -s -o /dev/null -w 'docs HTTP %{http_code}\n' http://localhost:3000/docs
   ```

   Expected: `201` with no confirmation code; health `status: ok`, `storage.readable: true`; docs `200`. Compose defaults to `GUEST_MODE=manual`, open `http://localhost:3000/docs` and follow the Swagger guest flow (no auth needed by default). To read the delivered code/delivery id from the container:

   ```bash
   docker compose exec -T api node -e 'const s=require("/app/data/state.json"); const b=Object.values(s.bookings)[0]; const d=Object.values(s.deliveries).find((x)=>x.bookingId===b.id); console.log(JSON.stringify({confirmationCode:b.confirmationCode,deliveryId:d.id,state:d.state}))'
   ```

   Then `GET http://localhost:3000/<code>` returns the flat booking, and `curl -s -X POST http://localhost:3000/deliveries/<deliveryId>/ack` acknowledges it. Credentials are still generated and persisted on the `api-data` volume for optional strict mode (`AUTH_ENABLED=true`):

   ```bash
   docker compose exec -T api sh -c 'grep ^API_KEY= /app/data/.env | cut -d= -f2'
   ```

3. Verify restart persistence and tear down:

   ```bash
   docker compose restart
   curl -s http://localhost:3000/health
   docker compose down -v     # -v removes the api-data volume (credentials + state); omit -v to keep them
   ```

   Expected: after restart generated credentials are unchanged and previous bookings/deliveries remain. `pnpm test:compose` automates all of section D, including a headerless booking → manual delivery → code from state → flat GET → ACK → restart check.

### E. Optional edge-case checks

The e2e suites cover these deterministically; you can also reproduce them manually with curl against the local server. Use `-s -w '\nHTTP %{http_code}\n'` to see both body and status.

| Check | How to trigger | Expected |
|---|---|---|
| Idempotency header | Supply an invalid `Idempotency-Key` (`has space`), or omit it with `IDEMPOTENCY_REQUIRED=true` | `400 INVALID_IDEMPOTENCY_KEY` / `400 MISSING_IDEMPOTENCY_KEY`, state unchanged |
| Invalid body / malformed JSON / oversized body | Missing `guest`; invalid JSON; body >16 KB | `400 VALIDATION_ERROR` / `400 INVALID_JSON` / `413 PAYLOAD_TOO_LARGE` |
| API key protection (`AUTH_ENABLED=true`) | `POST /bookings` without/with wrong `X-API-Key` | `401 AUTH_MISSING` / `401 AUTH_INVALID_API_KEY` |
| Auth disabled default | `POST /auth/token` while `AUTH_ENABLED=false` | `404 AUTH_DISABLED`; booking/read endpoints work without credentials |
| JWT errors (`AUTH_ENABLED=true`) | `GET /abc12` without bearer, with malformed/expired/other-secret token | `401 AUTH_MISSING` / `AUTH_TOKEN_INVALID` / `AUTH_TOKEN_EXPIRED` |
| Confirmation code validation | `GET /ABCDE`, `GET /abcd`, `GET /zzzzz` | `400 INVALID_CODE_FORMAT` (first two) / `404 BOOKING_NOT_FOUND` (unknown well-formed) |
| ACK validation | `POST /deliveries/not-a-uuid/ack`; `POST /deliveries/<random-uuid>/ack`; ACK on `PENDING` (`DELIVERY_WORKER_ENABLED=false`); ACK on `DEAD` (set `MAX_DELIVERY_ATTEMPTS=3` and fail deliveries in tests) | `400 VALIDATION_ERROR` / `404 DELIVERY_NOT_FOUND` / `409 DELIVERY_NOT_SENT` / `409 DELIVERY_DEAD` |
| Retry cap (opt-in) | Start with `MAX_DELIVERY_ATTEMPTS=3`; if every delivery attempt fails, after 3 attempts the delivery becomes `DEAD` | `DEAD` is terminal, late ACK returns `409 DELIVERY_DEAD`, `/health` counts it in `dead`; default `0` means unlimited |
| Storage faults | With worker disabled, externally corrupt or delete `data/state.json` while running, then call `/health` or `POST /bookings` | `503 STORAGE_CORRUPT` / `503 STORAGE_NOT_INITIALIZED`; the file is not reset or recreated |
| Unknown route | `GET /does-not-exist` | `404 ROUTE_NOT_FOUND` envelope with `error.requestId` matching `X-Request-Id` |
| Rate limit (AC-S1, opt-in) | Start with `AUTH_ENABLED=true RATE_LIMIT_ENABLED=true RATE_LIMIT_LIMIT=3 pnpm start:dev` and send 4 `POST /bookings` with the same valid key | first 3 succeed; 4th returns `429 RATE_LIMITED`; other endpoints remain usable; invalid API keys still return `401` |
| Graceful shutdown (AC-S2) | Send `SIGTERM` to the server process (`Ctrl+C` is `SIGINT`) | clean `SIGINT`/`SIGTERM` logs, worker stopped, exit code `0` |

To restore a broken local demo state after stopping the server: `rm -f data/state.json && pnpm storage:init` (this intentionally starts fresh; the production code itself never resets storage). Tests use temp directories and ephemeral ports, so they do not depend on your local `.env`, `data/state.json`, or Docker stack.

## Optional extras: auth, tokens, and idempotency

**Defaults:** `AUTH_ENABLED=false`, `IDEMPOTENCY_REQUIRED=false`, `RATE_LIMIT_ENABLED=false`. With these defaults:

- `POST /bookings` needs only `Content-Type: application/json` and `{ "reservationId", "guest" }`.
- `GET /:code` needs no token and returns the booking object flat at the top level.
- `Idempotency-Key` is optional. When you send it (or set `IDEMPOTENCY_REQUIRED=true`), the full replay/conflict semantics apply exactly as documented below.
- `POST /auth/token` returns `404 AUTH_DISABLED`.

To enable the strict extras, generate credentials and set the flags in `.env`:

```bash
pnpm seed:credentials
# Edit .env and set (optional):
#   AUTH_ENABLED=true
#   IDEMPOTENCY_REQUIRED=true
#   RATE_LIMIT_ENABLED=true
```

With `AUTH_ENABLED=true`:

- `POST /bookings` requires `X-API-Key: <API_KEY>`.
- `GET /:code` requires a short-lived HS256 JWT with scope `bookings:read`, obtained from `POST /auth/token` with the same API key in a JSON body.
- `POST /deliveries/:deliveryId/ack`, `GET /health`, `GET /docs`, `GET /docs-json` remain unauthenticated (`deliveryId` is an unguessable UUID capability).

```bash
curl -s -X POST http://localhost:3000/auth/token \
  -H 'Content-Type: application/json' \
  -d '{"apiKey":"<your API key>"}'
# 201 {"accessToken":"<jwt>","tokenType":"Bearer","expiresIn":900}

curl -s http://localhost:3000/<code> \
  -H "Authorization: Bearer <jwt>"
# 200 {"id":"bkg_...","reservationId":"...","guest":"...","confirmationCode":"...","createdAt":"..."}
```

The JWT is signed with `JWT_SECRET`, `iss=booking-confirmation-delivery`, `aud=booking-api`, `sub=api-client`, `scope=bookings:read`, and expires after `JWT_TTL_SECONDS` (default 900 s). `API_KEY` (min 16 chars) and `JWT_SECRET` (min 32 chars) are required only when `AUTH_ENABLED=true`.

Idempotency semantics (when `Idempotency-Key` is supplied, 1–128 chars from `[A-Za-z0-9._:-]`):

- Same key + same canonical body (fields trimmed/lowercased) → stored `201` body replay with header `Idempotency-Replayed: true`.
- Same key + different canonical body → `422 IDEMPOTENCY_KEY_CONFLICT`.
- New key + already-taken `reservationId` → `409 RESERVATION_ALREADY_BOOKED`.
- Only committed creations store records; failed validation/conflict/commit attempts leave nothing. Headerless requests do not create idempotency records.

```bash
curl -s -X POST http://localhost:3000/bookings \
  -H "X-API-Key: <your API key>" \
  -H "Idempotency-Key: idem-1" \
  -H 'Content-Type: application/json' \
  -d '{"reservationId":"res-1","guest":"guest@example.com"}'
# 201 {"booking":{"id":"bkg_...","reservationId":"res-1","guest":"guest@example.com","createdAt":"..."}}
```

The POST response never includes the confirmation code, delivery id, delivery state, or guest channel data.

## Playing the guest in manual mode (Swagger)

Default mode is `GUEST_MODE=auto`: the worker stores the message in the persisted guest inbox and the channel immediately ACKs it. To play the guest yourself, switch to manual mode (`GUEST_MODE=manual` in `.env` or as an env override):

```bash
pnpm storage:init
GUEST_MODE=manual pnpm start:dev
```

1. Open **http://localhost:3000/docs**.
2. Expand **`POST /bookings`**. Provide a body such as `{"reservationId":"res-1","guest":"guest@example.com"}` and **Execute** (no auth header is required by default; if you enabled `AUTH_ENABLED=true`, first **Authorize** `apiKey` with the generated key from `.env`). Observe `201` with `booking.id` etc., and **no confirmation code**.
3. The worker picks up the delivery within `DELIVERY_POLL_INTERVAL_MS`. Find the `deliveryId` and confirmation code either:
   - in the server logs, on the `guest.message.stored` JSON line: `{"event":"guest.message.stored","deliveryId":"<uuid>",...}` (the raw code is not logged; read the code from persisted state), or
   - in `data/state.json` under `bookings` / `deliveries` / `guestInbox` (the persisted inbox entry is keyed by `deliveryId` and contains `confirmationCode` and `reservationId`).
4. Expand **`POST /deliveries/{deliveryId}/ack`**. Enter the `deliveryId`, **Execute**. The response is `200 {"deliveryId":"<uuid>","state":"ACKED","attempts":1,"ackedAt":"..."}` and the delivery is terminal; calling ACK again is an idempotent `200` no-op with the same body.
5. Check **`GET /health`**: `deliveries.pending` is now `0`.
6. Read the booking: expand **`GET /{code}`** and enter the 5-char code in `guestInbox`. With auth disabled (default) execute directly; if you enabled `AUTH_ENABLED=true`, first exchange the API key at **`POST /auth/token`**, **Authorize** with the returned bearer token, then execute. The response is flat booking details.

Manual mode keeps the delivery `SENT` across poll cycles without an inbound HTTP ACK. Because there is no separate guest device or guest HTTP API (out of scope), the persisted `guestInbox` entry and logs are the guest-observable output.

Useful states and ACK outcomes:

| Delivery state | `POST /deliveries/{id}/ack` |
|---|---|
| `PENDING` (never sent) | `409 DELIVERY_NOT_SENT` |
| `SENT` | `200`, becomes `ACKED` (sets `ackedAt`, clears attempt token) |
| `ACKED` | `200` no-op, identical body, unchanged `ackedAt` |
| `DEAD` | `409 DELIVERY_DEAD` |

Unknown UUID → `404 DELIVERY_NOT_FOUND`; malformed UUID → `400 VALIDATION_ERROR`.

## Delivery semantics

- Booking creation commits booking, 5-char code index (`36^5 = 60,466,176` space), reservation uniqueness index, `PENDING` delivery outbox, and (when an `Idempotency-Key` is supplied) the idempotency record through one unit-of-work commit.
- The sequential polling worker claims due `PENDING`/`SENT` deliveries in one UoW (marking `SENT`, incrementing attempts, setting an attempt token and ACK deadline), calls `GuestChannel.deliver` outside any lock, then finalizes in a second token-guarded UoW. An ACK that wins the race is never overwritten.
- Retries use exponential backoff with equal jitter (`min(max, base * 2^(attempt-1))`, delay in `[base/2, base]`). **By default retries are unlimited until the guest acknowledges** (`MAX_DELIVERY_ATTEMPTS=0` stores `maxAttempts: null`); persisted deliveries resume after restart. Setting `MAX_DELIVERY_ATTEMPTS` to a positive value opts into a cap where exhausting attempts moves the delivery to terminal `DEAD` and late ACK is rejected.
- `InMemoryGuestChannel` models failures via `GUEST_MODE` and in-memory policy (`failNext(n)`, `dropNextAcks(n)`, `offlineFor(ms)`) used by tests. The persisted `guestInbox[deliveryId]` dedupes duplicates by incrementing `receiptCount` and keeps one guest-visible message per delivery; it survives restarts. After restart a stored-but-unACKed delivery is re-delivered and ACKed, leaving one inbox entry with `receiptCount: 2`.
- Storage is a single JSON document (`schemaVersion: 1`) written with temp file + fsync + rename under a global commit mutex. Reads validate schema and referential invariants. `STORAGE_FAILPOINT=beforeRenameOnce` is accepted only when `NODE_ENV=test` and injects a one-shot failure after staging to verify byte-identical rollback and temp cleanup.
- Errors always use `{ "error": { "code", "message", "requestId", "file"?, "line"?, "details"? } }`. `file`/`line` are stack-derived source locations present only when `NODE_ENV !== "production"`; no stack traces or secret/PII values are returned. Success/error responses share `X-Request-Id`; safe incoming ids are echoed, unsafe ones replaced.
- Logs are single-line JSON with `timestamp`, `level`, `message`, `requestId` (HTTP `req_<uuid>`, worker attempt `wrk_<uuid>`, or `system`), and structured `event` fields. API keys, JWT secrets, tokens, Authorization headers, guest emails, and raw confirmation codes are not logged.

## Rate limiting (opt-in)

`RATE_LIMIT_ENABLED` defaults to **false** so the core API is not accidentally throttled during evaluation. When enabled (`RATE_LIMIT_ENABLED=true`), `POST /bookings` is limited to `RATE_LIMIT_LIMIT` requests (default 10) per `RATE_LIMIT_TTL_MS` (default 60 s) per `sha256(X-API-Key)` bucket using `@nestjs/throttler` (falling back to client IP when no API key header is present). Excess requests receive `429` with the standard error envelope and `code: RATE_LIMITED`; with `AUTH_ENABLED=true`, auth runs before throttling so invalid keys still get `401` and do not consume the bucket. Counters are in-memory per process and reset on restart. The dedicated rate-limit suite enables it explicitly with a limit of 10.

## Graceful shutdown

`SIGTERM` (and `SIGINT`) trigger a logged shutdown: the app stops accepting requests, the worker clears its timer, waits for any in-flight tick to finish (including its storage writes), and the process exits naturally with code `0`. Look for `server.shutdown.signal`, `delivery.worker.stopped`, and `server.shutdown.complete` in the JSON logs. `test/shutdown.e2e-spec.ts` spawns the real `src/main.ts` process and verifies the drained state file.

## Docker Compose

```bash
docker compose up --build -d          # API on http://localhost:3000 (set API_PORT to change host port)
docker compose logs -f api            # first start logs credential/storage initialization
docker compose down                   # keep the api-data volume; add -v to wipe credentials + state
```

On first start the entrypoint generates `API_KEY`/`JWT_SECRET` into `.env` on the `api-data` volume (`/app/data/.env`, mode 600), initializes `/app/data/state.json` if missing, links `/app/.env`, and starts the production build. It never resets existing storage. Compose defaults to `GUEST_MODE=manual` and the open core API (`AUTH_ENABLED=false`, `IDEMPOTENCY_REQUIRED=false`, `RATE_LIMIT_ENABLED=false`) so the Swagger guest flow works without headers; override with `AUTH_ENABLED=true`, `IDEMPOTENCY_REQUIRED=true`, `RATE_LIMIT_ENABLED=true`, or `GUEST_MODE=auto`. A container restart preserves both credentials and state.

`pnpm test:compose` runs the automated AC-S3 smoke test: build + start, health check, credential/storage discovery, headerless booking creation (asserting no code in the POST response), manual delivery → code from persisted guest state → headerless flat `GET /:code` → HTTP ACK, restart with persisted credentials and ACKED state, and cleanup. Verified with Docker Desktop 29.0.1 / Compose v2.40.3.

## Configuration

Validated with Zod at startup; invalid config fails fast with a clear error and exit code 1. `main.ts` loads `.env` via Node's built-in `process.loadEnvFile` only at process entry; tests construct config directly.

| Variable | Default | Notes |
|---|---|---|
| `NODE_ENV` | `development` | `development` / `test` / `production` (production omits error `file`/`line`) |
| `PORT` | `3000` | 0–65535 |
| `STORAGE_FILE` | `./data/state.json` | Must exist; never auto-created |
| `AUTH_ENABLED` | `false` | When `true`, requires `X-API-Key` on POST and JWT on GET; `/auth/token` enabled |
| `IDEMPOTENCY_REQUIRED` | `false` | When `true`, missing `Idempotency-Key` returns `400 MISSING_IDEMPOTENCY_KEY` |
| `API_KEY` | unset | Min 16 chars; required only when `AUTH_ENABLED=true` |
| `JWT_SECRET` | unset | Min 32 chars; required only when `AUTH_ENABLED=true` |
| `JWT_TTL_SECONDS` | `900` | 1–86400 |
| `MAX_DELIVERY_ATTEMPTS` | `0` | 0 = unlimited retries until ACK (default); 1–1000 = opt-in terminal `DEAD` cap, captured per delivery |
| `DELIVERY_BACKOFF_BASE_MS` | `500` | 1–600000 |
| `DELIVERY_BACKOFF_MAX_MS` | `30000` | ≥ base |
| `DELIVERY_ACK_TIMEOUT_MS` | `30000` | ≥ 1; re-delivery deadline after `SENT` |
| `DELIVERY_POLL_INTERVAL_MS` | `500` | ≥ 1 |
| `DELIVERY_WORKER_ENABLED` | `true` | Set `false` for deterministic booked-only tests |
| `GUEST_MODE` | `auto` | `auto` or `manual` |
| `LOG_LEVEL` | `info` | `debug` / `info` / `warn` / `error` |
| `RATE_LIMIT_ENABLED` | `false` | Opt-in stretch AC-S1 |
| `RATE_LIMIT_LIMIT` | `10` | 1–100000 |
| `RATE_LIMIT_TTL_MS` | `60000` | 1–3600000 |
| `STORAGE_FAILPOINT` | unset | `beforeRenameOnce`; rejected unless `NODE_ENV=test` |

## API summary

| Endpoint | Auth (default / `AUTH_ENABLED=true`) | Purpose |
|---|---|---|
| `POST /bookings` | none / `X-API-Key` | Create booking, code, outbox delivery; response omits code; optional `Idempotency-Key` |
| `POST /auth/token` | disabled (`404 AUTH_DISABLED`) / `apiKey` body | Exchange API key for short-lived read JWT when auth is enabled |
| `GET /:code` | none / Bearer JWT (`bookings:read`) | Read flat booking details by 5-char confirmation code |
| `POST /deliveries/:deliveryId/ack` | none (UUID capability) | Idempotent guest ACK |
| `GET /health` | none | Storage readability and `pending`/`dead` delivery counts |
| `GET /docs`, `GET /docs-json` | none | Swagger UI and OpenAPI 3 document |

## Tests

```bash
pnpm build
pnpm test          # pure unit tests: backoff + config (9 tests)
pnpm test:e2e      # full real-app e2e suite (9 suites / 42 tests: AC-1…AC-26 + AC-S1/AC-S2)
pnpm test:compose  # Docker Compose AC-S3 smoke test (needs Docker daemon)
```

E2E tests run Jest + supertest against the real application (real storage adapter/unit of work/locks/HTTP/ACK endpoint; no mocks of those layers). The only test-injected difference is the `InMemoryGuestChannel` failure policy/mode constructed via DI, plus compressed timing env vars and a fresh temp storage file per harness. Test names carry `[AC-n]` and the mapping for every criterion is in `specs/spec.md` §6. Suite-wide `unhandledRejection`/`uncaughtException` listeners fail any test that leaks one.

## Project layout

```
src/
  app.factory.ts, app.module.ts, main.ts   bootstrap, middleware order, Swagger, SIGTERM handling
  bookings/                                 POST /bookings, validation, idempotency-reservation-code orchestration, API-key throttler
  confirmations/                            GET /:code
  auth/                                     optional API key guard, JWT issue/verify guard, POST /auth/token
  delivery/                                 DeliveryService ACK, polling worker, backoff, controller
  guest-channel/                            GuestChannel contract, InMemoryGuestChannel, policy
  idempotency/                              canonical hash + replay service
  storage/                                  schema/invariants, atomic JSON adapter, unit of work, KeyedMutex
  common/                                   error catalog/filter, JSON logger, request context, Zod helper, Swagger error schema
  health/                                   GET /health
  config/                                   env schema + AppConfig
  scripts/                                  seed-credentials, init-storage
test/                                       e2e suites + real-app harness (helpers/test-app.ts)
scripts/compose-smoke.sh                    AC-S3 automated Compose check
docs/adr/ADR-0001…ADR-0015                  architecture + one ADR per dependency/feature decision
specs/spec.md                               problem, assumptions, domain, API contract, ACs, coverage map
```

## Design notes and documentation

- Prompt compatibility defaults: open core API, headerless POST/GET, no code in POST response, flat GET details, unlimited retries by default — ADR-0015.
- Storage: atomic temp+fsync+rename, schema `schemaVersion: 1`, fail-hard on missing/corrupt/invariant violations — ADR-0001.
- Concurrency: cloned-draft unit of work under a global commit mutex; keyed mutex order `idem:<hash>` → `uow:commit` → `confirmation-code` — ADR-0002, ADR-0003.
- Idempotency (optional extra): SHA-256 key hash + canonical request hash, stored `201` replay, no TTL — ADR-0004.
- Delivery: two-phase claim/finalize, token-guarded, exponential equal-jitter backoff, unlimited retries by default, opt-in terminal `DEAD` — ADR-0005.
- Code generation: CSPRNG 5-char `[a-z0-9]`, uniqueness check/retry under code mutex — ADR-0006.
- Auth (optional extra): static API key + HS256 JWT guard — ADR-0007.
- Guest channel: in-process channel with persisted inbox dedupe and auto/manual ACK — ADR-0008.
- Logging and errors: structured JSON request-scoped logs, standard envelope with dev-only source location — ADR-0009.
- Dependencies each have an ADR: Zod (0010), Swagger (0011), JWT (0012), `@nestjs/throttler` (0013), direct `express` (0014); compatibility defaults in 0015.

Out of scope: admin/requeue endpoints, a separate guest device server or guest HTTP inbox, real push/email/SMS providers, real network simulation, database servers/Redis/multiple replicas, multiple API keys/accounts, idempotency cleanup, booking listing/update/cancel, public delivery-status endpoints, metrics/tracing/UI/HTTPS, exactly-once delivery.
