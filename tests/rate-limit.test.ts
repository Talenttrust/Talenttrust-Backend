import request from 'supertest';
import { createApp } from '../src/app';
import { EscrowStore } from '../src/store';
import {
  RateLimiter,
  createRateLimiterFromEnv,
  RedisRateLimitStore,
  type RateLimitStore,
  type RedisLikeRateLimitClient,
} from '../src/rateLimit';
import type { Logger } from '../src/logger';
import { parseApiKeysConfig, sha256Hex } from '../src/auth/apiKeysConfig';
import { issueWalletToken } from '../src/auth/jwt';

// ---------------------------------------------------------------------------
// Unit tests: RateLimiter class
// ---------------------------------------------------------------------------

describe('RateLimiter unit', () => {
  it('allows requests up to the limit and blocks the next one', async () => {
    let t = 0;
    const limiter = new RateLimiter({ limits: { default: 3, auth: 3, tx: 3, chain: 3 }, windowMs: 60_000, now: () => t });

    for (let i = 0; i < 3; i++) {
      expect((await limiter.check('default', 'ip1')).allowed).toBe(true);
    }
    const blocked = await limiter.check('default', 'ip1');
    expect(blocked.allowed).toBe(false);
    expect(blocked.remaining).toBe(0);
    expect(blocked.retryAfter).toBeGreaterThan(0);
  });

  it('resets the window after windowMs', async () => {
    let t = 0;
    const limiter = new RateLimiter({ limits: { default: 2, auth: 2, tx: 2, chain: 2 }, windowMs: 1000, now: () => t });

    expect((await limiter.check('default', 'ip1')).allowed).toBe(true);
    expect((await limiter.check('default', 'ip1')).allowed).toBe(true);
    expect((await limiter.check('default', 'ip1')).allowed).toBe(false);

    // Advance past the window
    t = 1001;
    expect((await limiter.check('default', 'ip1')).allowed).toBe(true);
  });

  it('tracks different clients independently', async () => {
    const limiter = new RateLimiter({ limits: { default: 1, auth: 1, tx: 1, chain: 1 }, windowMs: 60_000 });
    expect((await limiter.check('default', 'ipA')).allowed).toBe(true);
    expect((await limiter.check('default', 'ipA')).allowed).toBe(false);
    // ipB still has its full budget
    expect((await limiter.check('default', 'ipB')).allowed).toBe(true);
  });

  it('tracks different policies independently', async () => {
    const limiter = new RateLimiter({ limits: { default: 1, auth: 5, tx: 5, chain: 5 }, windowMs: 60_000 });
    expect((await limiter.check('default', 'ip1')).allowed).toBe(true);
    expect((await limiter.check('default', 'ip1')).allowed).toBe(false);
    // auth policy still has budget for the same IP
    expect((await limiter.check('auth', 'ip1')).allowed).toBe(true);
  });

  it('unlimited when limit is 0', async () => {
    const limiter = new RateLimiter({ limits: { default: 0, auth: 0, tx: 0, chain: 0 }, windowMs: 60_000 });
    for (let i = 0; i < 200; i++) {
      expect((await limiter.check('default', 'ip1')).allowed).toBe(true);
    }
  });

  it('disabled: all checks pass regardless of counts', async () => {
    const limiter = new RateLimiter({ enabled: false, limits: { default: 1, auth: 1, tx: 1, chain: 1 }, windowMs: 60_000 });
    for (let i = 0; i < 100; i++) {
      expect((await limiter.check('default', 'ip1')).allowed).toBe(true);
    }
  });

  it('bounds client map size and evicts the oldest key', async () => {
    const limiter = new RateLimiter({ limits: { default: 100, auth: 100, tx: 100, chain: 100 }, windowMs: 60_000, maxClients: 3 });
    await limiter.check('default', 'a');
    await limiter.check('default', 'b');
    await limiter.check('default', 'c');
    expect(limiter.clientCount('default')).toBe(3);
    // Adding a 4th evicts 'a'
    await limiter.check('default', 'd');
    expect(limiter.clientCount('default')).toBe(3);
  });

  it('keeps a throttled key throttled after three new keys arrive with maxClients 3', () => {
    let t = 0;
    const limiter = new RateLimiter({
      limits: { default: 2, auth: 2, tx: 2, chain: 2 },
      windowMs: 60_000,
      maxClients: 3,
      now: () => t,
    });

    // Exhaust budget for 'throttled'
    expect(limiter.check('default', 'throttled').allowed).toBe(true);
    expect(limiter.check('default', 'throttled').allowed).toBe(true);
    expect(limiter.check('default', 'throttled').allowed).toBe(false);

    // Three new keys arrive, filling and overflowing the map
    expect(limiter.check('default', 'k1').allowed).toBe(true);
    expect(limiter.check('default', 'k2').allowed).toBe(true);
    expect(limiter.check('default', 'k3').allowed).toBe(true);
    expect(limiter.clientCount('default')).toBe(3);

    // The throttled key must still be throttled
    expect(limiter.check('default', 'throttled').allowed).toBe(false);
  });

  it('reclaims expired buckets before evicting any live bucket', () => {
    let t = 0;
    const limiter = new RateLimiter({
      limits: { default: 5, auth: 5, tx: 5, chain: 5 },
      windowMs: 1000,
      maxClients: 3,
      now: () => t,
    });

    // 'expired' starts at t=0
    limiter.check('default', 'expired');

    // 'live1' and 'live2' start at t=500 with higher counts
    t = 500;
    limiter.check('default', 'live1');
    limiter.check('default', 'live1');
    limiter.check('default', 'live2');
    limiter.check('default', 'live2');
    expect(limiter.clientCount('default')).toBe(3);

    // At t=1100, 'expired' is past its window while 'live1' and 'live2' are still active
    t = 1100;
    expect(limiter.check('default', 'newKey').allowed).toBe(true);
    expect(limiter.clientCount('default')).toBe(3);

    // 'live1' and 'live2' must have retained their counts (remaining should be 2, not 4)
    expect(limiter.check('default', 'live1').remaining).toBe(2);
    expect(limiter.check('default', 'live2').remaining).toBe(2);
  });

  it('evicts the lowest-count non-throttled bucket when full with no expired buckets', () => {
    let t = 0;
    const limiter = new RateLimiter({
      limits: { default: 5, auth: 5, tx: 5, chain: 5 },
      windowMs: 60_000,
      maxClients: 3,
      now: () => t,
    });

    // 'high' has count 4, 'low' has count 1, 'mid' has count 3
    for (let i = 0; i < 4; i++) limiter.check('default', 'high');
    limiter.check('default', 'low');
    for (let i = 0; i < 3; i++) limiter.check('default', 'mid');
    expect(limiter.clientCount('default')).toBe(3);

    // Inserting 'fourth' should evict 'low' (lowest count), preserving 'high' and 'mid'
    expect(limiter.check('default', 'fourth').allowed).toBe(true);
    expect(limiter.clientCount('default')).toBe(3);
    expect(limiter.check('default', 'high').remaining).toBe(0);
    expect(limiter.check('default', 'mid').remaining).toBe(1);
  });

  it('denies new keys when all tracked buckets are throttled', () => {
    let t = 0;
    const limiter = new RateLimiter({
      limits: { default: 1, auth: 1, tx: 1, chain: 1 },
      windowMs: 60_000,
      maxClients: 3,
      now: () => t,
    });

    limiter.check('default', 'a');
    limiter.check('default', 'b');
    limiter.check('default', 'c');
    expect(limiter.clientCount('default')).toBe(3);

    // All three keys are at their limit; a 4th key must be denied and map stays bounded
    const denied = limiter.check('default', 'd');
    expect(denied.allowed).toBe(false);
    expect(denied.retryAfter).toBeGreaterThan(0);
    expect(limiter.clientCount('default')).toBe(3);

    // Original keys remain throttled
    expect(limiter.check('default', 'a').allowed).toBe(false);
    expect(limiter.check('default', 'b').allowed).toBe(false);
    expect(limiter.check('default', 'c').allowed).toBe(false);
  });

  it('supports onFull: deny strategy without evicting active buckets', () => {
    let t = 0;
    const limiter = new RateLimiter({
      limits: { default: 5, auth: 5, tx: 5, chain: 5 },
      windowMs: 1000,
      maxClients: 2,
      onFull: 'deny',
      now: () => t,
    });

    expect(limiter.check('default', 'a').allowed).toBe(true);
    expect(limiter.check('default', 'b').allowed).toBe(true);
    expect(limiter.clientCount('default')).toBe(2);

    // Map is full and no buckets are expired -> 'c' is denied
    const denied = limiter.check('default', 'c');
    expect(denied.allowed).toBe(false);
    expect(limiter.clientCount('default')).toBe(2);

    // Once buckets expire, 'c' is allowed and expired entries are reclaimed
    t = 1001;
    expect(limiter.check('default', 'c').allowed).toBe(true);
    expect(limiter.clientCount('default')).toBe(1);
  });

  it('evictStale removes expired buckets', async () => {
    let t = 0;
    const limiter = new RateLimiter({ limits: { default: 5, auth: 5, tx: 5, chain: 5 }, windowMs: 1000, now: () => t });
    await limiter.check('default', 'x');
    await limiter.check('default', 'y');
    expect(limiter.clientCount('default')).toBe(2);
    t = 2000;
    limiter.evictStale();
    expect(limiter.clientCount('default')).toBe(0);
  });

  it('returns correct RateLimit-* header values', async () => {
    let t = 0;
    const limiter = new RateLimiter({ limits: { default: 5, auth: 5, tx: 5, chain: 5 }, windowMs: 60_000, now: () => t });
    const r1 = await limiter.check('default', 'ip1');
    expect(r1.limit).toBe(5);
    expect(r1.remaining).toBe(4);
    const r2 = await limiter.check('default', 'ip1');
    expect(r2.remaining).toBe(3);
  });

  it('createRateLimiterFromEnv reads env vars', async () => {
    process.env.RATE_LIMIT_AUTH_PER_MIN = '3';
    process.env.RATE_LIMIT_ENABLED = 'true';
    const limiter = createRateLimiterFromEnv();
    for (let i = 0; i < 3; i++) await limiter.check('auth', 'ip1');
    expect((await limiter.check('auth', 'ip1')).allowed).toBe(false);
    delete process.env.RATE_LIMIT_AUTH_PER_MIN;
    delete process.env.RATE_LIMIT_ENABLED;
  });

  it('createRateLimiterFromEnv disabled when RATE_LIMIT_ENABLED=false', async () => {
    process.env.RATE_LIMIT_ENABLED = 'false';
    const limiter = createRateLimiterFromEnv();
    for (let i = 0; i < 50; i++) {
      expect((await limiter.check('default', 'ip1')).allowed).toBe(true);
    }
    delete process.env.RATE_LIMIT_ENABLED;
  });

  it('RedisRateLimitStore increments with INCR, aligns windows and sets PEXPIRE once', async () => {
    let t = 65_000;
    const counts = new Map<string, number>();
    const expiries = new Map<string, number>();
    const client: RedisLikeRateLimitClient = {
      async incr(key) {
        const next = (counts.get(key) ?? 0) + 1;
        counts.set(key, next);
        return next;
      },
      async pExpire(key, ms) {
        expiries.set(key, ms);
      },
    };
    const store = new RedisRateLimitStore(client, { prefix: 'talenttrust', now: () => t });

    expect(await store.increment('default:ip1', 60_000)).toEqual({ count: 1, windowStarted: 60_000 });
    expect(await store.increment('default:ip1', 60_000)).toEqual({ count: 2, windowStarted: 60_000 });
    expect(expiries.get('talenttrust:default:ip1:1')).toBe(60_000);
    expect(expiries.size).toBe(1);

    // Next time bucket starts a fresh Redis key and expiry.
    t = 125_000;
    expect(await store.increment('default:ip1', 60_000)).toEqual({ count: 1, windowStarted: 120_000 });
    expect(expiries.get('talenttrust:default:ip1:2')).toBe(60_000);
    expect(expiries.size).toBe(2);
  });

  it('propagates store errors from check so callers can fail open', async () => {
    const failingStore: RateLimitStore = {
      async increment() {
        throw new Error('store offline');
      },
    };
    const limiter = new RateLimiter({
      limits: { default: 5, auth: 5, tx: 5, chain: 5 },
      windowMs: 60_000,
      store: failingStore,
    });
    await expect(limiter.check('default', 'ip1')).rejects.toThrow('store offline');
  });
});

// ---------------------------------------------------------------------------
// Integration tests: rate limit middleware via HTTP
// ---------------------------------------------------------------------------

/** Build an app with tight, test-scoped limits injected via AppDeps. */
function makeApp(limits: { default?: number; auth?: number; tx?: number; chain?: number }) {
  const rateLimiter = new RateLimiter({
    limits: { default: limits.default ?? 1000, auth: limits.auth ?? 1000, tx: limits.tx ?? 1000, chain: limits.chain ?? 1000 },
    windowMs: 60_000,
  });
  return createApp({ store: new EscrowStore(), rateLimiter });
}

describe('Rate limit middleware integration', () => {
  // --- default policy ---
  it('returns 429 rate_limited with Retry-After and RateLimit headers on default policy breach', async () => {
    const app = makeApp({ default: 2 });

    // First two requests succeed
    await request(app).get('/api/v1/stats').expect(200);
    await request(app).get('/api/v1/stats').expect(200);

    const limited = await request(app).get('/api/v1/stats').expect(429);
    expect(limited.body.error).toBe('rate_limited');
    expect(limited.headers['retry-after']).toBeDefined();
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    expect(limited.headers['ratelimit-limit']).toBe('2');
    expect(limited.headers['ratelimit-remaining']).toBe('0');
    expect(limited.headers['ratelimit-reset']).toBeDefined();
    expect(limited.body.requestId).toEqual(expect.any(String));
  });

  it('sets RateLimit-Remaining on allowed requests', async () => {
    const app = makeApp({ default: 5 });
    const r1 = await request(app).get('/api/v1/stats').expect(200);
    expect(r1.headers['ratelimit-limit']).toBe('5');
    expect(Number(r1.headers['ratelimit-remaining'])).toBe(4);
    const r2 = await request(app).get('/api/v1/stats').expect(200);
    expect(Number(r2.headers['ratelimit-remaining'])).toBe(3);
  });

  // --- auth policy ---
  it('applies auth policy to POST /api/v1/auth/token', async () => {
    const app = makeApp({ auth: 2 });

    // Send two (they 400/401 due to bad payload, but middleware runs first)
    await request(app).post('/api/v1/auth/token').send({ address: 'bad', challenge: 'x', signature: 'y' });
    await request(app).post('/api/v1/auth/token').send({ address: 'bad', challenge: 'x', signature: 'y' });

    const limited = await request(app)
      .post('/api/v1/auth/token')
      .send({ address: 'bad', challenge: 'x', signature: 'y' })
      .expect(429);
    expect(limited.body.error).toBe('rate_limited');
    expect(limited.headers['ratelimit-limit']).toBe('2');
  });

  it('applies auth policy to POST /api/v1/auth/refresh', async () => {
    const app = makeApp({ auth: 2 });
    await request(app).post('/api/v1/auth/refresh').send({ refreshToken: 'bad' });
    await request(app).post('/api/v1/auth/refresh').send({ refreshToken: 'bad' });
    const limited = await request(app).post('/api/v1/auth/refresh').send({ refreshToken: 'bad' }).expect(429);
    expect(limited.body.error).toBe('rate_limited');
    expect(limited.headers['ratelimit-limit']).toBe('2');
  });

  // --- tx policy ---
  it('applies tx policy to POST /api/v1/tx/build', async () => {
    const app = makeApp({ tx: 2 });

    await request(app).post('/api/v1/tx/build').send({});
    await request(app).post('/api/v1/tx/build').send({});

    const limited = await request(app).post('/api/v1/tx/build').send({}).expect(429);
    expect(limited.body.error).toBe('rate_limited');
    expect(limited.headers['ratelimit-limit']).toBe('2');
  });

  it('applies tx policy to POST /api/v1/tx/submit', async () => {
    const app = makeApp({ tx: 2 });

    await request(app).post('/api/v1/tx/submit').send({ xdr: 'bad' });
    await request(app).post('/api/v1/tx/submit').send({ xdr: 'bad' });

    const limited = await request(app).post('/api/v1/tx/submit').send({ xdr: 'bad' }).expect(429);
    expect(limited.body.error).toBe('rate_limited');
    expect(limited.headers['ratelimit-limit']).toBe('2');
  });

  // --- default policy on contract mutations ---
  it('applies default policy to contract mutations', async () => {
    const app = makeApp({ default: 2 });

    await request(app)
      .post('/api/v1/contracts')
      .send({ client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGR5QI', freelancer: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGTVYY', milestones: [{ amount: 100 }] });
    await request(app)
      .post('/api/v1/contracts')
      .send({ client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGR5QI', freelancer: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGTVYY', milestones: [{ amount: 100 }] });

    const limited = await request(app)
      .post('/api/v1/contracts')
      .send({ client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGR5QI', freelancer: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGTVYY', milestones: [{ amount: 100 }] })
      .expect(429);
    expect(limited.body.error).toBe('rate_limited');
  });

  // --- exempt routes ---
  it('exempts /health/live from rate limiting', async () => {
    const app = makeApp({ default: 1 });

    // Exhaust the default budget
    await request(app).get('/api/v1/stats').expect(200);
    await request(app).get('/api/v1/stats').expect(429);

    // Health probes are on the top-level app, not the v1 router — always pass
    await request(app).get('/health/live').expect(200);
    // /health/ready may return 503 when the Soroban RPC is unreachable in tests,
    // but it must NOT return 429 (it is exempt from rate limiting).
    const readyRes = await request(app).get('/health/ready');
    expect(readyRes.status).not.toBe(429);
  });

  it('exempts /metrics from rate limiting', async () => {
    const app = makeApp({ default: 1 });
    await request(app).get('/api/v1/stats').expect(200);
    await request(app).get('/api/v1/stats').expect(429);

    // /metrics is mounted outside /api/v1
    const metricsRes = await request(app).get('/metrics');
    expect(metricsRes.status).not.toBe(429);
  });

  // --- RATE_LIMIT_ENABLED=false master switch ---
  it('RATE_LIMIT_ENABLED=false passes all requests', async () => {
    const rateLimiter = new RateLimiter({
      enabled: false,
      limits: { default: 1, auth: 1, tx: 1, chain: 1 },
      windowMs: 60_000,
    });
    const app = createApp({ store: new EscrowStore(), rateLimiter });

    for (let i = 0; i < 10; i++) {
      await request(app).get('/api/v1/stats').expect(200);
    }
  });
});

// ---------------------------------------------------------------------------
// Shared store and fail-open behaviour
// ---------------------------------------------------------------------------

describe('Rate limit store sharing and failure handling', () => {
  afterEach(() => {
    delete process.env.METRICS_TOKEN;
  });

  it('two app instances sharing one store enforce a single combined limit', async () => {
    let t = 1_000_000;
    const counts = new Map<string, number>();
    const expiries = new Map<string, number>();
    const redisClient: RedisLikeRateLimitClient = {
      async incr(key) {
        const next = (counts.get(key) ?? 0) + 1;
        counts.set(key, next);
        return next;
      },
      async pExpire(key, ms) {
        expiries.set(key, ms);
      },
    };
    const sharedStore = new RedisRateLimitStore(redisClient, { prefix: 'shared', now: () => t });
    const makeLimiter = () =>
      new RateLimiter({
        limits: { default: 2, auth: 1000, tx: 1000, chain: 1000 },
        windowMs: 60_000,
        now: () => t,
        store: sharedStore,
      });
    const app1 = createApp({ store: new EscrowStore(), rateLimiter: makeLimiter() });
    const app2 = createApp({ store: new EscrowStore(), rateLimiter: makeLimiter() });

    // First request lands on app1, second on app2 — one shared budget of 2.
    const r1 = await request(app1).get('/api/v1/stats').expect(200);
    expect(r1.headers['ratelimit-limit']).toBe('2');
    expect(r1.headers['ratelimit-remaining']).toBe('1');

    const r2 = await request(app2).get('/api/v1/stats').expect(200);
    expect(r2.headers['ratelimit-limit']).toBe('2');
    expect(r2.headers['ratelimit-remaining']).toBe('0');

    const r3 = await request(app1).get('/api/v1/stats').expect(429);
    expect(r3.body.error).toBe('rate_limited');
    expect(r3.headers['ratelimit-limit']).toBe('2');
    expect(r3.headers['ratelimit-remaining']).toBe('0');

    const r4 = await request(app2).get('/api/v1/stats').expect(429);
    expect(r4.body.error).toBe('rate_limited');
    expect(r4.headers['retry-after']).toBeDefined();
    expect(expiries.size).toBe(1);
  });

  it('fails open, logs once, and counts store failures in /metrics', async () => {
    process.env.METRICS_TOKEN = 'test-token';
    let increments = 0;
    const failingStore: RateLimitStore = {
      async increment() {
        increments += 1;
        throw new Error('redis unavailable');
      },
    };
    const logger: Logger = {
      debug: jest.fn(),
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    };
    const rateLimiter = new RateLimiter({
      limits: { default: 1, auth: 1, tx: 1, chain: 1 },
      windowMs: 60_000,
      store: failingStore,
    });
    const app = createApp({ store: new EscrowStore(), rateLimiter, logger });

    for (let i = 0; i < 3; i++) {
      const res = await request(app).get('/api/v1/stats').expect(200);
      expect(res.headers['ratelimit-limit']).toBeUndefined();
      expect(res.headers['ratelimit-remaining']).toBeUndefined();
    }

    expect(increments).toBe(3);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect((logger.warn as jest.Mock).mock.calls[0][1]).toEqual(
      expect.objectContaining({ policy: 'default', error: 'redis unavailable' }),
    );

    const metrics = await request(app).get('/metrics').set('authorization', 'Bearer test-token').expect(200);
    expect(metrics.text).toContain('# TYPE rate_limit_store_errors_total counter');
    const line = metrics.text
      .split('\n')
      .find((l) => l.startsWith('rate_limit_store_errors_total{policy="default"} '));
    expect(line).toBeDefined();
    expect(parseFloat(line!.trim().split(/\s+/).pop()!)).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// chain policy (existing behaviour preserved)
// ---------------------------------------------------------------------------

describe('chain rate-limit policy (existing behaviour)', () => {
  it('returns 429 chain_rate_limited (not rate_limited) after exceeding chain budget', async () => {
    const rateLimiter = new RateLimiter({
      limits: { default: 1000, auth: 1000, tx: 1000, chain: 2 },
      windowMs: 60_000,
    });
    const app = createApp({ store: new EscrowStore(), rateLimiter });

    await request(app).get('/api/v1/chain/contracts/1').expect((r) => expect([200, 404, 502, 503]).toContain(r.status));
    await request(app).get('/api/v1/chain/contracts/2').expect((r) => expect([200, 404, 502, 503]).toContain(r.status));

    const limited = await request(app).get('/api/v1/chain/contracts/3').expect(429);
    expect(limited.body.error).toBe('chain_rate_limited');
    expect(limited.headers['retry-after']).toBeDefined();
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    expect(limited.headers['ratelimit-limit']).toBe('2');
    expect(limited.headers['ratelimit-remaining']).toBe('0');
  });

  it('chain_rate_limited response includes requestId', async () => {
    const rateLimiter = new RateLimiter({
      limits: { default: 1000, auth: 1000, tx: 1000, chain: 1 },
      windowMs: 60_000,
    });
    const app = createApp({ store: new EscrowStore(), rateLimiter });

    await request(app).get('/api/v1/chain/contracts/1');
    const limited = await request(app).get('/api/v1/chain/contracts/2').expect(429);
    expect(limited.body.requestId).toEqual(expect.any(String));
  });
});

// ---------------------------------------------------------------------------
// Principal-keyed rate limiting (API keys, wallet tokens, IP fallback)
// ---------------------------------------------------------------------------

describe('Principal-keyed rate limiting', () => {
  const AUTH_SECRET = 'test-rate-limit-principal-secret-32b!';
  const KEY_A = 'secret-key-alpha';
  const KEY_B = 'secret-key-beta';
  const KEY_EXPIRED = 'secret-key-expired';

  function makePrincipalApp(limits: { default?: number; chain?: number }, nowMs = Date.UTC(2026, 0, 1)) {
    const apiKeys = parseApiKeysConfig(
      JSON.stringify([
        { id: 'key-a', hash: `sha256:${sha256Hex(KEY_A)}`, scopes: ['admin:read'] },
        { id: 'key-b', hash: `sha256:${sha256Hex(KEY_B)}`, scopes: ['admin:read'] },
        { id: 'key-expired', hash: `sha256:${sha256Hex(KEY_EXPIRED)}`, scopes: ['admin:read'], expiresAt: new Date(nowMs - 1000).toISOString() },
      ]),
    );
    const rateLimiter = new RateLimiter({
      limits: { default: limits.default ?? 1000, auth: 1000, tx: 1000, chain: limits.chain ?? 1000 },
      windowMs: 60_000,
    });
    return createApp({
      store: new EscrowStore(),
      rateLimiter,
      authSecret: AUTH_SECRET,
      authRequired: false,
      now: () => nowMs,
      apiKeys,
      apiKeyClock: () => nowMs,
    });
  }

  it('gives two API keys behind the same IP separate budgets', async () => {
    const app = makePrincipalApp({ default: 2 });

    // Exhaust key-a's budget from 203.0.113.10
    await request(app).get('/api/v1/stats').set('X-Forwarded-For', '203.0.113.10').set('X-API-Key', KEY_A).expect(200);
    await request(app).get('/api/v1/stats').set('X-Forwarded-For', '203.0.113.10').set('X-API-Key', KEY_A).expect(200);
    await request(app).get('/api/v1/stats').set('X-Forwarded-For', '203.0.113.10').set('X-API-Key', KEY_A).expect(429);

    // key-b from the exact same IP still has its full budget of 2
    await request(app).get('/api/v1/stats').set('X-Forwarded-For', '203.0.113.10').set('X-API-Key', KEY_B).expect(200);
    await request(app)
      .get('/api/v1/stats')
      .set('X-Forwarded-For', '203.0.113.10')
      .set('Authorization', `ApiKey ${KEY_B}`)
      .expect(200);
    await request(app).get('/api/v1/stats').set('X-Forwarded-For', '203.0.113.10').set('X-API-Key', KEY_B).expect(429);
  });

  it('gives two API keys behind the same IP separate chain-read budgets', async () => {
    const app = makePrincipalApp({ chain: 1 });

    await request(app)
      .get('/api/v1/chain/contracts/1')
      .set('X-Forwarded-For', '203.0.113.20')
      .set('X-API-Key', KEY_A)
      .expect((r) => expect(r.status).not.toBe(429));
    await request(app)
      .get('/api/v1/chain/contracts/2')
      .set('X-Forwarded-For', '203.0.113.20')
      .set('X-API-Key', KEY_A)
      .expect(429);

    // key-b from the same IP still has its chain-read budget
    await request(app)
      .get('/api/v1/chain/contracts/3')
      .set('X-Forwarded-For', '203.0.113.20')
      .set('X-API-Key', KEY_B)
      .expect((r) => expect(r.status).not.toBe(429));
  });

  it('shares one budget for a single wallet token used from two IPs', async () => {
    const nowMs = Date.UTC(2026, 0, 1);
    const app = makePrincipalApp({ default: 2 }, nowMs);
    const { token } = issueWalletToken('GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF', AUTH_SECRET, () => nowMs);

    await request(app)
      .get('/api/v1/stats')
      .set('X-Forwarded-For', '198.51.100.1')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    await request(app)
      .get('/api/v1/stats')
      .set('X-Forwarded-For', '198.51.100.2')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);

    // Third request from yet another IP is blocked because the wallet budget is exhausted
    const limited = await request(app)
      .get('/api/v1/stats')
      .set('X-Forwarded-For', '198.51.100.3')
      .set('Authorization', `Bearer ${token}`)
      .expect(429);
    expect(limited.body.error).toBe('rate_limited');
  });

  it('falls back to IP keying for unauthenticated, invalid, or expired credentials', async () => {
    const app = makePrincipalApp({ default: 3 });

    // All three requests come from the same IP with no/invalid/expired credentials -> share one IP budget of 3
    await request(app).get('/api/v1/stats').set('X-Forwarded-For', '192.0.2.50').expect(200);
    await request(app)
      .get('/api/v1/stats')
      .set('X-Forwarded-For', '192.0.2.50')
      .set('X-API-Key', 'not-a-valid-key')
      .expect(200);
    await request(app)
      .get('/api/v1/stats')
      .set('X-Forwarded-For', '192.0.2.50')
      .set('X-API-Key', KEY_EXPIRED)
      .expect(200);

    // Fourth request with an invalid Bearer token from the same IP hits the exhausted IP budget
    await request(app)
      .get('/api/v1/stats')
      .set('X-Forwarded-For', '192.0.2.50')
      .set('Authorization', 'Bearer invalid.jwt.token')
      .expect(429);

    // A different IP still has its own unauthenticated budget
    await request(app).get('/api/v1/stats').set('X-Forwarded-For', '192.0.2.51').expect(200);
  });
});
