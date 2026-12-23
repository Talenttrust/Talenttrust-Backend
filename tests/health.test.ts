import request from 'supertest';
import { createApp } from '../src/app';
import { EscrowStore } from '../src/store';
import { HealthService, type HealthRpcClient } from '../src/health';
import { NETWORK_PASSPHRASES } from '../src/config';

type Rpc = HealthRpcClient & { calls: Record<string, number> };

function fakeRpc(overrides: Partial<HealthRpcClient> = {}): Rpc {
  const calls = { getHealth: 0, getNetworkPassphrase: 0, hasContractInstance: 0 };
  return {
    calls,
    getHealth: async () => {
      calls.getHealth += 1;
      return 'healthy';
    },
    getNetworkPassphrase: async () => {
      calls.getNetworkPassphrase += 1;
      return NETWORK_PASSPHRASES.testnet;
    },
    hasContractInstance: async () => {
      calls.hasContractInstance += 1;
      return true;
    },
    ...overrides,
  };
}

const appWith = (rpc: HealthRpcClient, health?: { timeoutMs?: number; cacheMs?: number }) =>
  createApp({
    store: new EscrowStore(),
    health: { rpc, ...health },
  });

describe('liveness and readiness probes', () => {
  it('GET /health/live is 200 without touching any dependency', async () => {
    const rpc = fakeRpc({
      getHealth: async () => {
        throw new Error('must not be called');
      },
    });
    const res = await request(appWith(rpc)).get('/health/live');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
    expect(rpc.calls).toEqual({ getHealth: 0, getNetworkPassphrase: 0, hasContractInstance: 0 });
  });

  it('GET /health/ready is 200 ready when every check passes', async () => {
    const res = await request(appWith(fakeRpc())).get('/health/ready');

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ready');
    expect(Object.keys(res.body.checks).sort()).toEqual(['contract', 'network', 'rpc', 'storage']);
    for (const check of Object.values(res.body.checks) as { status: string; latencyMs: number }[]) {
      expect(check.status).toBe('pass');
      expect(check.latencyMs).toBeGreaterThanOrEqual(0);
    }
    expect(typeof res.body.checkedAt).toBe('string');
  });

  it('GET /health/ready is 503 when the RPC reports unhealthy', async () => {
    const res = await request(appWith(fakeRpc({ getHealth: async () => 'unhealthy' }))).get(
      '/health/ready',
    );

    expect(res.status).toBe(503);
    expect(res.body.status).toBe('unready');
    expect(res.body.checks.rpc).toMatchObject({ status: 'fail', detail: "rpc reported 'unhealthy'" });
  });

  it('names both networks when the passphrase does not match', async () => {
    const res = await request(
      appWith(
        fakeRpc({
          getNetworkPassphrase: async () => NETWORK_PASSPHRASES.public,
        }),
      ),
    ).get('/health/ready');

    expect(res.status).toBe(503);
    expect(res.body.checks.network.detail).toBe(
      "passphrase mismatch: configured 'testnet', rpc reported 'Public Global Stellar Network ; September 2015'",
    );
  });

  it('is 503 when the contract ledger entry is missing', async () => {
    const res = await request(
      appWith(fakeRpc({ hasContractInstance: async () => false })),
    ).get('/health/ready');

    expect(res.status).toBe(503);
    expect(res.body.checks.contract).toMatchObject({
      status: 'fail',
      detail: 'contract instance ledger entry not found',
    });
  });

  it('times out a slow RPC check and still answers within the timeout budget', async () => {
    const rpc = fakeRpc({
      getHealth: () => new Promise((resolve) => setTimeout(() => resolve('healthy'), 500)),
    });
    const started = Date.now();
    const res = await request(appWith(rpc, { timeoutMs: 50 })).get('/health/ready');
    const elapsed = Date.now() - started;

    expect(res.status).toBe(503);
    expect(res.body.checks.rpc).toMatchObject({ status: 'fail', detail: 'timeout' });
    expect(res.body.checks.storage.status).toBe('pass');
    expect(elapsed).toBeLessThan(400);
  });

  it('serves concurrent probes from a single flight of RPC calls', async () => {
    const rpc = fakeRpc();
    const app = appWith(rpc, { cacheMs: 60_000 });

    const responses = await Promise.all(
      Array.from({ length: 20 }, () => request(app).get('/health/ready')),
    );

    for (const res of responses) expect(res.status).toBe(200);
    expect(rpc.calls).toEqual({ getHealth: 1, getNetworkPassphrase: 1, hasContractInstance: 1 });

    await request(app).get('/health/ready');
    expect(rpc.calls.getHealth).toBe(1);
  });

  it('re-runs the checks after the cache expires', async () => {
    const rpc = fakeRpc();
    const app = appWith(rpc, { cacheMs: 20 });

    await request(app).get('/health/ready');
    await new Promise((resolve) => setTimeout(resolve, 40));
    await request(app).get('/health/ready');

    expect(rpc.calls.getHealth).toBe(2);
  });

  it('GET /health keeps every existing field and gains the last checks summary', async () => {
    const app = appWith(fakeRpc());

    const before = await request(app).get('/health');
    expect(before.status).toBe(200);
    expect(before.body).toMatchObject({
      status: 'ok',
      storage: 'in-memory',
      version: expect.any(String),
      timestamp: expect.any(String),
    });
    expect(before.body.uptimeSeconds).toBeGreaterThanOrEqual(0);
    expect(before.body.checks).toBeUndefined();

    await request(app).get('/health/ready');

    const after = await request(app).get('/health');
    expect(after.status).toBe(200);
    expect(after.body).toMatchObject({
      status: 'ok',
      storage: 'in-memory',
      version: expect.any(String),
      timestamp: expect.any(String),
    });
    expect(Object.keys(after.body.checks).sort()).toEqual(['contract', 'network', 'rpc', 'storage']);
  });

  it('never leaks the RPC URL or raw error text in failure details', async () => {
    const secretUrl = 'https://soroban-testnet.stellar.org/secret-project';
    const rpc = fakeRpc({
      getHealth: async () => {
        throw new Error(`connect ECONNREFUSED ${secretUrl}`);
      },
      hasContractInstance: async () => {
        throw new Error(`getaddrinfo ENOTFOUND ${secretUrl}`);
      },
    });

    const res = await request(appWith(rpc, { timeoutMs: 50 })).get('/health/ready');

    expect(res.status).toBe(503);
    const serialized = JSON.stringify(res.body);
    expect(serialized).not.toContain('soroban');
    expect(serialized).not.toContain('secret-project');
    expect(res.body.checks.rpc.detail).toBe('check raised');
  });

  describe('HealthService network passphrase from config', () => {
    const originalNetwork = process.env.STELLAR_NETWORK;
    const originalPassphrase = process.env.STELLAR_NETWORK_PASSPHRASE;

    afterEach(() => {
      if (originalNetwork === undefined) delete process.env.STELLAR_NETWORK;
      else process.env.STELLAR_NETWORK = originalNetwork;
      if (originalPassphrase === undefined) delete process.env.STELLAR_NETWORK_PASSPHRASE;
      else process.env.STELLAR_NETWORK_PASSPHRASE = originalPassphrase;
    });

    it('matches futurenet passphrase when STELLAR_NETWORK=futurenet', async () => {
      process.env.STELLAR_NETWORK = 'futurenet';
      delete process.env.STELLAR_NETWORK_PASSPHRASE;

      const rpc = fakeRpc({
        getNetworkPassphrase: async () => 'Test SDF Future Network ; October 2022',
      });
      const res = await request(appWith(rpc)).get('/health/ready');
      expect(res.status).toBe(200);
      expect(res.body.checks.network.status).toBe('pass');
    });

    it('matches public passphrase when STELLAR_NETWORK=public', async () => {
      process.env.STELLAR_NETWORK = 'public';
      delete process.env.STELLAR_NETWORK_PASSPHRASE;

      const rpc = fakeRpc({
        getNetworkPassphrase: async () => 'Public Global Stellar Network ; September 2015',
      });
      const res = await request(appWith(rpc)).get('/health/ready');
      expect(res.status).toBe(200);
      expect(res.body.checks.network.status).toBe('pass');
    });

    it('honours STELLAR_NETWORK_PASSPHRASE override', async () => {
      process.env.STELLAR_NETWORK = 'public';
      process.env.STELLAR_NETWORK_PASSPHRASE = 'Custom Health Passphrase ; 2026';

      const rpc = fakeRpc({
        getNetworkPassphrase: async () => 'Custom Health Passphrase ; 2026',
      });
      const res = await request(appWith(rpc)).get('/health/ready');
      expect(res.status).toBe(200);
      expect(res.body.checks.network.status).toBe('pass');
    });

    it('honours explicit networkPassphrase option in HealthServiceOptions', async () => {
      const store = new EscrowStore();
      const rpc = fakeRpc({
        getNetworkPassphrase: async () => 'Explicit Health Passphrase',
      });
      const health = new HealthService({
        store,
        rpc,
        networkPassphrase: 'Explicit Health Passphrase',
      });
      const res = await health.ready();
      expect(res.httpStatus).toBe(200);
      expect(res.report.checks.network.status).toBe('pass');
    });
  });
});

describe('snapshot persistence status in health probes', () => {
  const controllerWith = (status: {
    lastSuccessAt: string | null;
    lastErrorAt: string | null;
    lastError: string | null;
    consecutiveFailures: number;
  }) => ({ flush: () => undefined, stop: () => undefined, status: () => status });

  const appWithSnapshot = (
    status: Parameters<typeof controllerWith>[0],
    options: { rpc?: HealthRpcClient; snapshotFailureThreshold?: number } = {},
  ) =>
    createApp({
      store: new EscrowStore(),
      snapshot: controllerWith(status),
      snapshotFailureThreshold: options.snapshotFailureThreshold,
      health: { rpc: options.rpc ?? fakeRpc() },
    });

  const healthyStatus = {
    lastSuccessAt: '2026-12-23T10:00:00.000Z',
    lastErrorAt: null,
    lastError: null,
    consecutiveFailures: 0,
  };

  it('reports storage snapshot and the last success on GET /health', async () => {
    const res = await request(appWithSnapshot(healthyStatus)).get('/health');

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      status: 'ok',
      storage: 'snapshot',
      snapshot: {
        lastSuccessAt: '2026-12-23T10:00:00.000Z',
        lastErrorAt: null,
        lastError: null,
        consecutiveFailures: 0,
      },
    });
  });

  it('adds a passing snapshot check to /health/ready', async () => {
    const res = await request(appWithSnapshot(healthyStatus)).get('/health/ready');

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ready');
    expect(Object.keys(res.body.checks).sort()).toEqual(['contract', 'network', 'rpc', 'snapshot', 'storage']);
    expect(res.body.checks.snapshot).toMatchObject({ status: 'pass' });
  });

  it('warns after one failed write and fails after the default threshold of three', async () => {
    const warn = await request(
      appWithSnapshot({
        ...healthyStatus,
        lastErrorAt: '2026-12-23T10:01:00.000Z',
        lastError: 'ENOSPC: no space left on device',
        consecutiveFailures: 1,
      }),
    ).get('/health/ready');
    expect(warn.status).toBe(200);
    expect(warn.body.status).toBe('degraded');
    expect(warn.body.checks.snapshot).toMatchObject({
      status: 'warn',
      detail: '1 consecutive snapshot write failure(s)',
    });
    // Fixed detail: the raw error and file path never reach the probe.
    expect(JSON.stringify(warn.body)).not.toContain('ENOSPC');

    const fail = await request(
      appWithSnapshot({
        ...healthyStatus,
        lastErrorAt: '2026-12-23T10:02:00.000Z',
        lastError: 'ENOSPC: no space left on device',
        consecutiveFailures: 3,
      }),
    ).get('/health/ready');
    expect(fail.status).toBe(503);
    expect(fail.body.status).toBe('unready');
    expect(fail.body.checks.snapshot).toMatchObject({
      status: 'fail',
      detail: '3 consecutive snapshot write failure(s)',
    });
  });

  it('honours a lower snapshot failure threshold', async () => {
    const res = await request(
      appWithSnapshot(
        { ...healthyStatus, lastErrorAt: '2026-12-23T10:01:00.000Z', lastError: 'EACCES', consecutiveFailures: 1 },
        { snapshotFailureThreshold: 1 },
      ),
    ).get('/health/ready');

    expect(res.status).toBe(503);
    expect(res.body.checks.snapshot.status).toBe('fail');
  });

  it('keeps the output unchanged without snapshot persistence', async () => {
    const app = appWith(fakeRpc());
    const health = await request(app).get('/health');
    expect(health.body.storage).toBe('in-memory');
    expect(health.body.snapshot).toBeUndefined();

    const ready = await request(app).get('/health/ready');
    expect(ready.status).toBe(200);
    expect(Object.keys(ready.body.checks).sort()).toEqual(['contract', 'network', 'rpc', 'storage']);
  });
});
