# Contracts Operations Runbook

## Overview

This runbook covers the escrow contracts subsystem implemented in this repository:

- HTTP contract routes in [`src/routes/contracts.ts`](../src/routes/contracts.ts) and [`src/app.ts`](../src/app.ts)
- Contract state machine and transition guards in [`src/stateMachine.ts`](../src/stateMachine.ts)
- In-memory contract storage and listing in [`src/store/contracts.ts`](../src/store/contracts.ts) and [`src/store/listing.ts`](../src/store/listing.ts)
- Optional atomic JSON snapshot persistence in [`src/persistence.ts`](../src/persistence.ts)
- On-chain Soroban reads, transaction building, and event indexing in [`src/stellar/client.ts`](../src/stellar/client.ts), [`src/stellar/escrowTxBuilder.ts`](../src/stellar/escrowTxBuilder.ts), and [`src/indexer/indexer.ts`](../src/indexer/indexer.ts)

## Architecture

### Storage & Persistence

`EscrowStore` ([`src/store.ts`](../src/store.ts)) stores contracts, revisions, milestones, disputes, reputation, templates, and the hash-chained audit log in memory. For self-hosted deployments (`src/index.ts`), setting `STORE_SNAPSHOT_PATH` enables atomic JSON snapshot persistence via [`src/persistence.ts`](../src/persistence.ts).

### Request Flow

1. Request validation schemas in [`src/validation/schemas.ts`](../src/validation/schemas.ts) and [`src/validation/middleware.ts`](../src/validation/middleware.ts) validate inputs.
2. Authentication and party enforcement run via [`src/auth/middleware.ts`](../src/auth/middleware.ts) (wallet JWT) and [`src/auth/scopedApiKeyMiddleware.ts`](../src/auth/scopedApiKeyMiddleware.ts) (scoped API keys).
3. Contract mutations are guarded by [`src/pauseGuard.ts`](../src/pauseGuard.ts) and [`src/stateMachine.ts`](../src/stateMachine.ts).
4. Optional idempotency replay is handled by [`src/idempotency.ts`](../src/idempotency.ts).
5. Successful transitions append to [`src/audit.ts`](../src/audit.ts), emit events via [`src/events.ts`](../src/events.ts), and enqueue signed deliveries in [`src/webhooks.ts`](../src/webhooks.ts).

### On-Chain Parity & Indexing

- `POST /api/v1/contracts/:id/link` associates an off-chain contract with an on-chain Soroban escrow ID.
- `GET /api/v1/contracts/:id/parity` compares local state against on-chain state read via [`src/stellar/client.ts`](../src/stellar/client.ts).
- `GET/POST /api/cron/reconcile-parity` reconciles all linked contracts within a bounded concurrency and time budget, emitting `contract.drift_detected` on drift.
- `GET/POST /api/cron/index-events` indexes Soroban contract events via [`src/indexer/indexer.ts`](../src/indexer/indexer.ts) into [`src/indexer/store.ts`](../src/indexer/store.ts).

## Common Operations

### Check Service Health and Chain Status

```bash
curl -s http://localhost:3001/health/ready | jq
curl -s http://localhost:3001/api/v1/chain | jq
curl -s http://localhost:3001/api/v1/chain/indexer | jq
```

### Trigger Contract Expiry or Parity Reconciliation

```bash
curl -X POST http://localhost:3001/api/cron/expire-contracts \
  -H "Authorization: Bearer $CRON_SECRET"

curl -X POST http://localhost:3001/api/cron/reconcile-parity \
  -H "Authorization: Bearer $CRON_SECRET"
```

### Emergency Pause Override

Set `API_PAUSED=true` to reject pause-gated contract mutations (`create`, `deposit`, `release`, `dispute`, `cancel`) with `503 Service Unavailable` while keeping reads, dispute resolution, and reputation active.

## Troubleshooting

- **503 Paused on mutations**: Check `GET /api/v1/chain` (`paused`, `pauseSource`) and `API_PAUSED` in [`src/config.ts`](../src/config.ts).
- **412 / 428 Precondition errors**: Ensure the client sends the current `ETag` in `If-Match` when `REQUIRE_IF_MATCH=true` or when using optimistic concurrency.
- **Indexer lag or RPC errors**: Inspect `GET /api/v1/chain/indexer` and verify `STELLAR_RPC_URL`, `ESCROW_CONTRACT_ID`, and `STELLAR_NETWORK_PASSPHRASE`.
- **Snapshot startup failure**: Verify the JSON file at `STORE_SNAPSHOT_PATH` is valid and matches the supported `schemaVersion` in [`src/persistence.ts`](../src/persistence.ts).

## Related Documentation

- [Contracts API](contracts.md)
- [Health Probes Runbook](runbook-health.md)
- [Environment Variables](backend/environment-variables.md)
- [SLA / SLO](backend/SLA_SLO.md)
- [Structured Logging](backend/structured-logging.md)
- [Contract Indexer Cursors](backend/contract-indexer-cursors.md)
- [Contract Event Processing](backend/contract-event-processing.md)
