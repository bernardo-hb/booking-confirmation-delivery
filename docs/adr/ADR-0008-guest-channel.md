# ADR-0008: Guest channel — in-process InMemoryGuestChannel

- Status: Accepted
- Date: 2026-12-17

## Context

The worker must hand a message to a guest, learn whether it was received or failed, and support the guest side of ACK semantics: immediate ACK, manual ACK via HTTP, lost ACK, transient failures, an offline window, and dedupe. The updated challenge scope explicitly excludes a separate guest device server, a control HTTP API, and real network simulation.

## Decision

- Define `GuestChannel` with one method: `deliver({ confirmationCode, reservationId, deliveryId }): Promise<'received' | 'failed'>`. No HTTP is involved between worker and guest.
- Default implementation: `InMemoryGuestChannel`, selected by `GUEST_MODE` (`auto` default, `manual`).
- **Inbox persistence.** The guest inbox is persisted in the state file at `guestInbox[deliveryId]` through a unit-of-work commit before any ACK is emitted. A duplicate delivery of the same `deliveryId` increments `receiptCount` on the existing entry and changes nothing else. The "InMemory" name refers to the in-process channel and its failure policy; the inbox itself deliberately survives restarts per an explicit scope decision.
- **Auto mode.** After storing the message, unless `dropNextAcks(n) > 0`, the channel invokes the ACK handler bound by the worker at startup. That handler calls the same `DeliveryService.ack(deliveryId)` used by the HTTP endpoint, so the state machine has one ACK implementation. ACK-handler errors are logged and treated as a dropped ACK; `deliver` still returns `'received'`.
- **Manual mode.** The channel stores the message and never emits an ACK. The delivery remains `SENT` until `POST /deliveries/:deliveryId/ack` is called over HTTP. If the ACK deadline passes first, the worker re-delivers (dedupe) and keeps retrying until ACKed by default (unlimited retries); only if an opt-in finite `MAX_DELIVERY_ATTEMPTS` is configured and exhausted does it become `DEAD`.
- **Failure policy.** Plain methods on the injected instance, used directly by tests through DI: `failNext(n)` (next n calls return `'failed'` without storing), `dropNextAcks(n)` (next n accepted messages in auto mode emit no ACK), `offlineFor(ms)` (calls return `'failed'` until the window ends). Counters are in-memory only and reset on process restart.
- **Network-simulation trade-off.** Because there is no socket, the system does not exercise connection errors, HTTP status codes, timeouts, partial responses, or a real guest process failing independently. Those branches collapse into the `'failed'` result and the dropped-ACK policy at the channel boundary. The worker's claim/finalize/ACK state machine is the same regardless of transport, so a future HTTP channel could implement `GuestChannel` without touching the worker; ACK over HTTP is still genuinely exercised by the manual-mode endpoint. Real push/email/network simulation is out of scope.
- No HTTP control endpoints and no guest inbox API are exposed. Tests inspect the channel directly; manual-mode evaluators read `deliveryId` from worker logs or the state file, read the confirmation code from persisted guest inbox/booking state, and ACK through Swagger.

## Consequences

- Positive: one process, no ports or control protocol, deterministic failure tests, durable dedupe across restarts, single ACK implementation.
- Negative: no transport-level realism; the inbox and policy share the API's storage and process lifetime (a restart resets policy); guest inbox reads by tests are in-process only.

## Alternatives considered

- Separate simulator HTTP server (the original challenge draft): removed from scope by the updated brief; more moving parts and a second deployable for no product value here.
- Non-persistent inbox: rejected after review because an ACK-loss crash could produce a second guest-visible message after restart.
- Channel writing state directly: rejected; all writes go through the unit of work.

## Verification

AC-10 to AC-13, AC-16, AC-23 in `test/delivery.e2e-spec.ts`.
