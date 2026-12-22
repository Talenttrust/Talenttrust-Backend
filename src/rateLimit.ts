/**
 * Configurable fixed-window rate limiter for named policies.
 *
 * Each policy has its own request budget per window (default 60 s).
 * The client map is bounded to `maxClients` entries; when it fills, expired
 * buckets are reclaimed first (swept in chunks), and if still full, either
 * the lowest-count non-throttled bucket is evicted or new keys are denied
 * (configurable via `onFull`). Throttled buckets are never evicted before
 * their window expires.
 * Counters live in a pluggable async `RateLimitStore`. The default
 * `MemoryRateLimitStore` is per-process and bounded to `maxClients` entries
 * per policy; when a policy map fills, the oldest key (insertion order) is
 * evicted so memory stays constant. A shared store (e.g. Redis) makes the
 * same budget hold across multiple instances.
 *
 * An injectable clock makes the implementation unit-testable without
 * real timers.
 */

export type RateLimitPolicy = 'default' | 'auth' | 'tx' | 'chain';

export interface RateLimitStoreResult {
  /** Number of requests seen in the current window, including this one. */
  count: number;
  /** Epoch-millisecond timestamp when the current window started. */
  windowStarted: number;
}

/** Async counter backend shared by RateLimiter instances when needed. */
export interface RateLimitStore {
  increment(key: string, windowMs: number): Promise<RateLimitStoreResult>;
  /** Optional housekeeping hook for backends that retain expired buckets. */
  evictStale?(): void | Promise<void>;
  /** Optional synchronous client count per policy namespace (in-memory stores/tests). */
  clientCount?(namespace?: string): number;
}

export interface MemoryRateLimitStoreOptions {
  /** Maximum number of distinct client keys to track per policy (default 4096). */
  maxClients?: number;
  /** Monotonic clock in milliseconds (default Date.now). */
  now?: () => number;
}

interface ClientBucket {
  windowStarted: number;
  windowMs: number;
  count: number;
}

export class MemoryRateLimitStore implements RateLimitStore {
  private readonly namespaces = new Map<string, Map<string, ClientBucket>>();
  private readonly maxClients: number;
  private readonly now: () => number;

  constructor(options: MemoryRateLimitStoreOptions = {}) {
    this.maxClients = options.maxClients ?? 4096;
    this.now = options.now ?? Date.now;
  }

  private splitKey(key: string): { namespace: string; clientKey: string } {
    const separator = key.indexOf(':');
    if (separator === -1) return { namespace: '', clientKey: key };
    return { namespace: key.slice(0, separator), clientKey: key.slice(separator + 1) };
  }

  private namespaceFor(namespace: string): Map<string, ClientBucket> {
    let clients = this.namespaces.get(namespace);
    if (!clients) {
      clients = new Map();
      this.namespaces.set(namespace, clients);
    }
    return clients;
  }

  async increment(key: string, windowMs: number): Promise<RateLimitStoreResult> {
    const ts = this.now();
    const { namespace, clientKey } = this.splitKey(key);
    const clients = this.namespaceFor(namespace);

    let bucket = clients.get(clientKey);
    if (!bucket || ts - bucket.windowStarted >= windowMs) {
      // New window — evict oldest entry if this policy's map is at capacity.
      if (!bucket && clients.size >= this.maxClients) {
        clients.delete(clients.keys().next().value as string);
      }
      bucket = { windowStarted: ts, windowMs, count: 0 };
      clients.set(clientKey, bucket);
    }

    bucket.count += 1;
    return { count: bucket.count, windowStarted: bucket.windowStarted };
  }

  /** Evict all buckets whose window has fully expired (called by RateLimiter.evictStale). */
  evictStale(): void {
    const ts = this.now();
    for (const clients of this.namespaces.values()) {
      for (const [key, bucket] of clients) {
        if (ts - bucket.windowStarted >= bucket.windowMs) {
          clients.delete(key);
        }
      }
    }
  }

  clientCount(namespace?: string): number {
    if (namespace !== undefined) {
      return this.namespaces.get(namespace)?.size ?? 0;
    }
    let total = 0;
    for (const clients of this.namespaces.values()) total += clients.size;
    return total;
  }
}

/**
 * Minimal redis-compatible client surface required by `RedisRateLimitStore`.
 * No runtime dependency is added; wire an ioredis/node-redis client (or a
 * test fake) that exposes INCR / PEXPIRE.
 */
export interface RedisLikeRateLimitClient {
  incr(key: string): Promise<number>;
  pExpire(key: string, milliseconds: number): Promise<unknown>;
}

export interface RedisRateLimitStoreOptions {
  /** Key prefix so multiple apps/services can share one Redis database (default "rl"). */
  prefix?: string;
  /** Clock used to align the fixed window bucket (default Date.now). */
  now?: () => number;
}

/**
 * Shared-store adapter skeleton: fixed windows use a time-bucket suffix so
 * INCR is atomic and no distributed lock is needed. The first increment of a
 * bucket sets its expiry with PEXPIRE.
 */
export class RedisRateLimitStore implements RateLimitStore {
  private readonly prefix: string;
  private readonly now: () => number;

  constructor(
    private readonly client: RedisLikeRateLimitClient,
    options: RedisRateLimitStoreOptions = {},
  ) {
    this.prefix = options.prefix ?? 'rl';
    this.now = options.now ?? Date.now;
  }

  async increment(key: string, windowMs: number): Promise<RateLimitStoreResult> {
    const ts = this.now();
    const bucket = Math.floor(ts / windowMs);
    const windowStarted = bucket * windowMs;
    const redisKey = `${this.prefix}:${key}:${bucket}`;
    const count = await this.client.incr(redisKey);
    if (count === 1) {
      await this.client.pExpire(redisKey, windowMs);
    }
    return { count, windowStarted };
  }
}

export type RateLimitFullStrategy = 'evict-lowest' | 'deny';

export interface RateLimitConfig {
  /** Requests per window for each policy (0 or negative = unlimited). */
  limits: Record<RateLimitPolicy, number>;
  /** Window size in milliseconds (default 60 000). */
  windowMs?: number;
  /** Maximum number of distinct client keys to track per policy (default 4096). */
  maxClients?: number;
  /**
   * Strategy when the client map is full and no expired buckets can be reclaimed:
   * - `'evict-lowest'` (default): evict the active bucket with the lowest count
   *   strictly below the limit; if all tracked buckets are throttled, deny the new key.
   * - `'deny'`: deny the new key without evicting any active bucket.
   */
  onFull?: RateLimitFullStrategy;
  /** Monotonic clock in milliseconds (default Date.now). */
  now?: () => number;
  /** When false all checks pass regardless of counts (master on/off switch). */
  enabled?: boolean;
  /** Counter backend shared across instances (defaults to an in-memory store). */
  store?: RateLimitStore;
}

export interface RateLimitResult {
  allowed: boolean;
  /** Remaining requests in the current window (after this one is counted). */
  remaining: number;
  /** Total limit for the window. */
  limit: number;
  /** Epoch-second timestamp when the window resets. */
  resetAt: number;
  /** Seconds until the window resets (ceil). */
  retryAfter: number;
}

const EVICT_SWEEP_CHUNK = 64;

export class RateLimiter {
  private readonly enabled: boolean;
  private readonly windowMs: number;
  private readonly now: () => number;
  private readonly limits: Record<RateLimitPolicy, number>;
  private readonly store: RateLimitStore;

    private readonly onFull: RateLimitFullStrategy = 'evict-lowest',
  constructor(cfg: RateLimitConfig) {
    this.enabled = cfg.enabled ?? true;
    this.windowMs = cfg.windowMs ?? 60_000;
    this.now = cfg.now ?? Date.now;
    this.limits = cfg.limits;
    const maxClients = cfg.maxClients ?? 4096;
    this.store =
      cfg.store ??
      new MemoryRateLimitStore({
        maxClients,
        now: this.now,
      });
  }

  /**
   * Check whether `key` is within the budget for `policy`.
   * When the limiter is disabled every call returns `allowed: true`.
   * Store errors are allowed to propagate so the caller can fail open and
   * record observability signals.
   */
  async check(policy: RateLimitPolicy, key: string): Promise<RateLimitResult> {
    const ts = this.now();
    const resetAt = Math.ceil((ts + this.windowMs) / 1000); // epoch-s, pessimistic
    const maxRequests = this.limits[policy];

    if (!this.enabled || maxRequests <= 0) {
      return { allowed: true, remaining: Infinity, limit: Infinity, resetAt, retryAfter: 0 };
    }

      // New window — reclaim expired buckets first, then apply onFull strategy if still at capacity
        if (!this.makeRoom(ts)) {
          return {
            allowed: false,
            remaining: 0,
            limit: this.maxRequests,
            resetAt,
            retryAfter: Math.min(
              Math.ceil(this.windowMs / 1000),
              Math.max(1, resetAt - Math.floor(ts / 1000)),
            ),
          };
        }
    const { count, windowStarted } = await this.store.increment(`${policy}:${key}`, this.windowMs);
    const windowResetAt = Math.ceil((windowStarted + this.windowMs) / 1000);

    if (count > maxRequests) {
      return {
        allowed: false,
        remaining: 0,
        limit: maxRequests,
        resetAt: windowResetAt,
        // Clamp to windowMs / 1000 so the value never exceeds the configured window.
        retryAfter: Math.min(
          Math.ceil(this.windowMs / 1000),
          Math.max(1, windowResetAt - Math.floor(ts / 1000)),
        ),
      };
    }

    return {
      allowed: true,
      remaining: Math.max(0, maxRequests - count),
      limit: maxRequests,
      resetAt: windowResetAt,
      retryAfter: 0,
    };
  }

  /**
   * Free at least one slot in `this.clients`.
   * 1. Reclaim expired buckets in chunks (amortized) so expired entries are
   *    always removed before any live bucket.
   * 2. If still at capacity, apply `onFull`:
   *    - `'deny'`: refuse the new key.
   *    - `'evict-lowest'`: evict the active bucket with the lowest count
   *      strictly below `maxRequests`; never evict a throttled bucket.
   * Returns `true` if a slot is available, `false` if the new key must be denied.
   */
  private makeRoom(ts: number): boolean {
    let reclaimed = 0;
    let scanned = 0;
    for (const [k, b] of this.clients) {
      if (ts - b.windowStarted >= this.windowMs) {
        this.clients.delete(k);
        reclaimed += 1;
      }
      scanned += 1;
      if (reclaimed > 0 && scanned % EVICT_SWEEP_CHUNK === 0) {
        break;
      }
    }
    if (this.clients.size < this.maxClients) {
      return true;
    }

    if (this.onFull === 'deny') {
      return false;
    }

    let lowestKey: string | undefined;
    let lowestCount = this.maxRequests;
    for (const [k, b] of this.clients) {
      if (b.count < lowestCount) {
        lowestCount = b.count;
        lowestKey = k;
        if (lowestCount === 0) {
          break;
        }
      }
    }

    if (lowestKey !== undefined) {
      this.clients.delete(lowestKey);
      return true;
    }

    // Every tracked bucket is at or over its limit — never evict throttled keys.
    return false;
  }

    const onFull = cfg.onFull ?? 'evict-lowest';
        new PolicyLimiter(cfg.limits[name], this.windowMs, maxClients, this.now, onFull),
  /** Remove expired buckets across all policies (call periodically if desired). */
  evictStale(): void {
    void this.store.evictStale?.();
  }

  /** Number of tracked clients for a policy (useful in tests). */
  clientCount(policy: RateLimitPolicy): number {
    return this.store.clientCount?.(policy) ?? 0;
  }
}

/**
 * Build a RateLimiter from the application environment.
 *
 * Environment variables:
 *   RATE_LIMIT_ENABLED          "false" to disable globally (default true)
 *   RATE_LIMIT_DEFAULT_PER_MIN  default policy (default 120)
 *   RATE_LIMIT_AUTH_PER_MIN     auth/token policy (default 20)
 *   RATE_LIMIT_TX_PER_MIN       tx/build + tx/submit policy (default 60)
 *
 * The chain policy always reads from CHAIN_RATE_LIMIT_PER_MIN (default 60) so
 * the existing ChainRateLimiter behaviour is preserved.
 */
export function createRateLimiterFromEnv(overrides?: Partial<RateLimitConfig>): RateLimiter {
  const enabled = process.env.RATE_LIMIT_ENABLED !== 'false';
  const parseLimit = (name: string, fallback: number): number => {
    const raw = process.env[name];
    if (!raw || raw.trim() === '') return fallback;
    const n = Number(raw.trim());
    if (!Number.isInteger(n) || n < 0) throw new Error(`Invalid ${name}: "${raw}". Must be a non-negative integer.`);
    return n;
  };

  return new RateLimiter({
    enabled,
    windowMs: 60_000,
    maxClients: 4096,
    ...overrides,
    limits: {
      default: parseLimit('RATE_LIMIT_DEFAULT_PER_MIN', 120),
      auth: parseLimit('RATE_LIMIT_AUTH_PER_MIN', 20),
      tx: parseLimit('RATE_LIMIT_TX_PER_MIN', 60),
      chain: parseLimit('RATE_LIMIT_CHAIN_PER_MIN', 60),
      ...overrides?.limits,
    },
  });
}
