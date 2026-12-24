# Configuration

This document describes environment-variable configuration for the TalentTrust
backend. It covers the queue retry policy overrides, metrics histogram buckets,
and store snapshot persistence.

backend.

## Idempotency storage

The default in-memory idempotency store retains successful response snapshots
for retries. Configure its retention window and capacity with:

| Variable | Default | Description |
| -------- | ------- | ----------- |
| `IDEMPOTENCY_TTL_MS` | `86400000` (24 hours) | Positive integer TTL in milliseconds. Entries older than this are expired. |
| `IDEMPOTENCY_MAX_ENTRIES` | `10000` | Positive integer maximum number of response snapshots retained. The least-recently-used entry is evicted when the cap is exceeded. |

Both values must be positive integers. Invalid values fail fast when the app is
created. Setting `IDEMPOTENCY_MAX_ENTRIES` lower than the deployment's retry
volume reduces memory use but can allow retries to be applied again after older
keys are evicted.

## Retry policy overrides

Per-job-type retry/backoff behaviour can be overridden via environment
variables of the form:

```
RETRY_POLICY_{JOB_TYPE}_{PROPERTY}=value
```

`{JOB_TYPE}` is the upper-cased job-type name with hyphens replaced by
underscores, for example `EMAIL_NOTIFICATION`, `CONTRACT_PROCESSING`,
`REPUTATION_UPDATE`, `REPUTATION_RECOMPUTE`, `BLOCKCHAIN_SYNC`.

### Supported properties and bounds

All overrides are validated and clamped to safe bounds so that no environment
value can produce an unbounded backoff explosion. Out-of-range values are
clamped (not rejected) and a warning is emitted via the structured logger.

| Property     | Type    | Accepted range                                  | Notes |
| ------------ | ------- | ----------------------------------------------- | ----- |
| `ATTEMPTS`   | integer | `(0, MAX_RETRY_ATTEMPTS]` (max `10`)            | Coordinates with overall retry bounds. |
| `DELAY`      | integer | `[MIN_BACKOFF_DELAY, MAX_BACKOFF_DELAY]` (`1`–`300000` ms) | Base backoff delay in milliseconds. |
| `MULTIPLIER` | float   | `[MIN_BACKOFF_MULTIPLIER, MAX_BACKOFF_MULTIPLIER]` (`1`–`10`) | Only meaningful for `exponential` backoff. |
| `JITTER`     | float   | `[0, 1]`                                         | Values outside the range are ignored. |

### Validation rules

- Non-numeric, `NaN`, or non-positive values are ignored (the built-in default
  is kept).
- Values outside the accepted range are clamped to the nearest bound and a
  warning is logged.
- A `multiplier` is only meaningful for `exponential` backoff. If a resolved
  override declares a `fixed` backoff that still carries a `multiplier`, the
  multiplier is dropped so the resulting policy is internally consistent.
- Overrides are merged over the built-in `DEFAULT_RETRY_POLICIES`; the override
  precedence is preserved.

### Example

```dotenv
# Use a multiplier of 3 (valid, passes through)
RETRY_POLICY_EMAIL_NOTIFICATION_MULTIPLIER=3

# Requesting 100 is clamped to 10 (MAX_BACKOFF_MULTIPLIER) with a warning
RETRY_POLICY_BLOCKCHAIN_SYNC_MULTIPLIER=100

# Base delay in milliseconds (clamped to 300000 max)
RETRY_POLICY_CONTRACT_PROCESSING_DELAY=2000
```


## Store snapshot persistence

When `STORE_SNAPSHOT_PATH` is set, the server keeps the escrow store on disk and
reloads it on boot. The snapshot is written atomically (temporary file, then
rename), so a crash never leaves a half-written file.

| Variable | Default | Description |
| -------- | ------- | ----------- |
| `STORE_SNAPSHOT_PATH` | unset (no persistence) | File the store is saved to and loaded from. |
| `STORE_SNAPSHOT_INTERVAL_MS` | `30000` | How often the store is checked for unsaved changes, in milliseconds. Must be a positive integer. |

### When the file is written

The store keeps a change counter that goes up on every mutation. The periodic
timer compares that counter with the last successful write and only rewrites the
file when they differ. Idle intervals do not serialize the store and do not
touch the snapshot file.

The state loaded at startup counts as already saved, so an idle server does not
rewrite the file it just read.

A write that fails is reported through `onError` and is not recorded as saved,
so the next interval retries it. A graceful shutdown still flushes unsaved
changes.

### Example

```dotenv
STORE_SNAPSHOT_PATH=./data/store.json
STORE_SNAPSHOT_INTERVAL_MS=30000
```

## Histogram bucket boundaries

The `http_request_duration_seconds` Prometheus histogram uses configurable
bucket boundaries to record HTTP request latency. By default the boundaries
are chosen to cover the SLO thresholds defined in
`src/operations/service-objectives.ts`.

### Environment variable

| Variable | Default | Description |
| -------- | ------- | ----------- |
| `METRICS_HISTOGRAM_BUCKETS` | `0.005,0.01,0.05,0.1,0.25,0.5,1,2.5,5` | Comma-separated list of bucket upper bounds **in seconds**. |

### Validation rules

The supplied value must satisfy all of the following conditions or the
service will fall back to the built-in defaults and log a warning:

- Non-empty list.
- Every element is a finite, positive number.
- Elements are in **strictly increasing** order.

### Example

```dotenv
# Fine-grained low-latency service
METRICS_HISTOGRAM_BUCKETS=0.001,0.005,0.01,0.025,0.05,0.1,0.25,0.5,1

# High-latency batch API
METRICS_HISTOGRAM_BUCKETS=0.1,0.5,1,2,5,10,30
```

### SLO coverage

The default buckets cover all SLO thresholds out of the box:

| SLO objective | Threshold | Default bucket |
| ------------- | --------- | -------------- |
| healthCheck p95 | 50 ms (0.05 s) | `0.05` exact boundary |
| healthCheck p99 | 100 ms (0.1 s) | `0.1` exact boundary |
| contractsApi p95 | 200 ms (0.2 s) | interpolated between `0.1` and `0.25` |
| contractsApi p99 | 500 ms (0.5 s) | `0.5` exact boundary |

When supplying custom buckets, ensure that your SLO thresholds are either
exact bucket boundaries or can be linearly interpolated within your bucket
ranges. Buckets that are too coarse will reduce percentile precision.

### Runtime fallback

If `METRICS_HISTOGRAM_BUCKETS` is absent, empty, or fails validation, the
service silently uses the built-in defaults. A `console.warn` message is
emitted at startup listing the validation failure reason so operators can
diagnose misconfiguration without causing a service outage.

## Store snapshots

When `STORE_SNAPSHOT_PATH` is set, the backend periodically persists in-memory
state—contracts, templates, reputation, reviews, audit log, webhook
subscriptions, and pending webhook deliveries—to a JSON snapshot file and
restores it on startup.

| Variable | Default | Description |
| -------- | ------- | ----------- |
| `STORE_SNAPSHOT_PATH` | _(unset)_ | File path for atomic JSON store snapshots. |
| `STORE_SNAPSHOT_INTERVAL_MS` | `30000` | Periodic flush interval in milliseconds (positive integer). |

Both variables are optional and are read when `src/index.ts` starts. Leaving
`STORE_SNAPSHOT_PATH` unset keeps the service in its default in-memory mode;
setting it enables startup restore plus periodic and graceful-shutdown flushes.
`STORE_SNAPSHOT_INTERVAL_MS` must be a positive integer. The same names are
available as commented examples in [`.env.example`](../.env.example).

### Security warning

> **Warning:** Snapshot files (schema version 2+) contain **webhook signing
> secrets** (including active grace-period rotation secrets) and queued event
> payloads in plaintext JSON.

- Snapshots are written atomically with file mode `0600` (owner read/write only).
- Ensure the snapshot file and its parent directory remain restricted (`chmod 600`
  on the file) and are never committed to version control, served publicly, or
  stored on world-readable volumes.
- Schema version 1 snapshots (without a `webhooks` section) remain readable for
  backward compatibility and load with an empty webhook state.

## Rate limiting

The HTTP rate limiter uses a pluggable async `RateLimitStore`
(`src/rateLimit.ts`). By default it uses `MemoryRateLimitStore`, which keeps
fixed-window counters per process. For multi-instance deployments, inject a
shared `RedisRateLimitStore` (or another `RateLimitStore` implementation) via
the `store` option of `RateLimiter` / the `rateLimiter` dependency of
`createApp`; see `docs/request-limits-implementation.md` for the adapter
contract.

| Variable | Default | Description |
| -------- | ------- | ----------- |
| `RATE_LIMIT_ENABLED` | `true` | Set to `false` to disable all rate limits. |
| `RATE_LIMIT_DEFAULT_PER_MIN` | `120` | Requests per 60 s window for the default policy. |
| `RATE_LIMIT_AUTH_PER_MIN` | `20` | Requests per 60 s window for `POST /api/v1/auth/token`. |
| `RATE_LIMIT_TX_PER_MIN` | `60` | Requests per 60 s window for `/api/v1/tx/build` and `/api/v1/tx/submit`. |
| `RATE_LIMIT_CHAIN_PER_MIN` | `60` | Requests per 60 s window for chain read routes. |

A limit of `0` disables that policy. Limits must be non-negative integers;
invalid values fail application startup.

If the configured store throws, requests fail open (are allowed), the first
error per instance is logged once at `warn` level, and each error increments
`rate_limit_store_errors_total{policy}` on `/metrics`.

## Webhook retry runner

| Variable | Default | Description |
| -------- | ------- | ----------- |
| `WEBHOOK_RETRY_INTERVAL_MS` | `0` | How often, in milliseconds, the long-running server sends webhook retries that are due. `0` disables the in-process runner. Must be a non-negative integer. |

Failed webhook deliveries are queued for retry rather than retried inline. In the
long-running server (`npm start`), set `WEBHOOK_RETRY_INTERVAL_MS` (for example
`1000`) so queued retries are sent without an external trigger; the runner stops
during graceful shutdown. On Vercel leave it at `0`: the
`/api/cron/deliver-webhooks` cron in `vercel.json` sends due retries every minute.
See [webhooks.md](webhooks.md#failure-handling-retries--history).
