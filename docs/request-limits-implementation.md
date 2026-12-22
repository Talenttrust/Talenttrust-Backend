# Request Limits Implementation

## Queue Depth Management
To prevent memory exhaustion from unbounded waiter accumulation, we have introduced a **Hard Queue Cap**.

- **Policy**: When `queue.length >= maxQueueDepth`, the system rejects with `RateLimitQueueFullError`.
- **Error type**: `RateLimitQueueFullError` (`code: 'RATE_LIMIT_QUEUE_FULL'`) — an `Error` subclass carrying the `providerId` and the cap value. Callers should catch this error to route the request to the Dead Letter Queue (DLQ).
- **Config**: Set via `WEBHOOK_MAX_QUEUE_DEPTH` env var (default: `1000`), validated alongside `WEBHOOK_BUCKET_CAPACITY` and `WEBHOOK_REFILL_RATE_PER_SEC` in `loadWebhookTokenBucketConfig`. Must be a finite positive integer.
- **Monitoring**: Rejections are recorded via `recordQueueOverflow()` in `webhookMetrics.ts` (zero-label counter — no cardinality risk) to trigger alerts before service degradation occurs.
- **FIFO ordering**: Waiters already in the queue below the cap continue to drain in FIFO order. New acquisitions are accepted again once the queue drops below the cap.

## HTTP Rate Limit Store

The `POST/GET` API rate limiter (`src/rateLimit.ts`) stores fixed-window
counters behind an async `RateLimitStore` interface:

```ts
interface RateLimitStore {
  increment(key: string, windowMs: number): Promise<{ count: number; windowStarted: number }>;
}
```

- **Default — `MemoryRateLimitStore`**: preserves the original per-process
  behaviour, including `maxClients` eviction per policy. Suitable for local
  development and single-instance deployments, but each process keeps its own
  budget (`limit × instances`).
- **Shared — `RedisRateLimitStore`**: adapter skeleton for a multi-instance
  deployment. It takes an injected redis-compatible client exposing
  `incr(key)` and `pExpire(key, milliseconds)` (no new runtime dependency) and
  uses a time-bucket key suffix so `INCR` is atomic. Wire the same store
  instance into every `RateLimiter`/`createApp` instance:

```ts
const sharedStore = new RedisRateLimitStore(redisClient, { prefix: 'talenttrust' });
const rateLimiter = new RateLimiter({ limits, windowMs: 60_000, store: sharedStore });
```

- **Failure handling**: if `increment` rejects, the middleware fails open so
  the request is allowed. The first failure per app instance is logged once at
  `warn` level; every failure increments
  `rate_limit_store_errors_total{policy="..."}` exposed on `/metrics`.
- **Client contract**: `RateLimit-*` headers and `429 rate_limited` /
  `chain_rate_limited` responses are unchanged. Requests allowed because the
  store failed do not carry `RateLimit-*` headers.
