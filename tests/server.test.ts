import express from 'express';
import fs from 'fs';
import path from 'path';
import http from 'http';
import net from 'net';
import { startServer, parsePort, resolveTimeouts, resolveShutdownGraceMs } from '../src/server';

const mockSeed = jest.fn();
jest.mock('../src/app', () => ({
  createApp: jest.fn(() => express()),
}));
jest.mock('../src/store', () => ({
  EscrowStore: jest.fn().mockImplementation(() => ({
    events: {},
    seed: mockSeed,
  })),
}));
jest.mock('../src/webhooks', () => ({
  WebhookManager: jest.fn().mockImplementation(() => ({})),
}));
jest.mock('../src/persistence', () => ({
  loadSnapshotFile: jest.fn(() => false),
  parseSnapshotIntervalMs: jest.fn((raw?: string) => (raw ? Number(raw) : 30_000)),
  startSnapshotPersistence: jest.fn(),
}));
jest.mock('../src/indexer/store', () => ({
  InMemoryEventStore: jest.fn().mockImplementation(() => ({})),
}));
jest.mock('../src/indexer/indexer', () => ({
  EventIndexer: jest.fn().mockImplementation(() => ({ runOnce: jest.fn() })),
  withBackoff: jest.fn((fn: () => Promise<unknown>) => fn()),
}));

import { buildServerOptions, main } from '../src/index';

describe('Server lifecycle', () => {
  it('parsePort defaults to 3001 and rejects invalid values', () => {
    expect(parsePort(undefined)).toBe(3001);
    expect(parsePort('3001')).toBe(3001);
    expect(() => parsePort('abc')).toThrow(/Invalid PORT/);
    expect(() => parsePort('0')).toThrow(/Invalid PORT/);
    expect(() => parsePort('65536')).toThrow(/Invalid PORT/);
    expect(() => parsePort('-1')).toThrow(/Invalid PORT/);
    expect(() => parsePort('3.5')).toThrow(/Invalid PORT/);
  });

  it('resolveTimeouts uses defaults and rejects headers <= keepAlive', () => {
    const defaults = resolveTimeouts({});
    expect(defaults.keepAliveTimeoutMs).toBe(65_000);
    expect(defaults.headersTimeoutMs).toBe(66_000);
    expect(defaults.requestTimeoutMs).toBe(30_000);

    expect(() =>
      resolveTimeouts({ KEEP_ALIVE_TIMEOUT_MS: '100', HEADERS_TIMEOUT_MS: '50' }),
    ).toThrow(/HEADERS_TIMEOUT_MS.*greater than.*KEEP_ALIVE_TIMEOUT_MS/);

    expect(() => resolveTimeouts({ KEEP_ALIVE_TIMEOUT_MS: 'abc' })).toThrow(/Invalid KEEP_ALIVE_TIMEOUT_MS/);
    expect(() => resolveTimeouts({ HEADERS_TIMEOUT_MS: 'abc' })).toThrow(/Invalid HEADERS_TIMEOUT_MS/);
    expect(resolveTimeouts({ REQUEST_TIMEOUT_MS: '1234' }).requestTimeoutMs).toBe(1234);
    expect(() => resolveTimeouts({ REQUEST_TIMEOUT_MS: 'abc' })).toThrow(/Invalid REQUEST_TIMEOUT_MS/);
  });

  it('resolveShutdownGraceMs uses default and rejects invalid values', () => {
    expect(resolveShutdownGraceMs({})).toBe(10_000);
    expect(resolveShutdownGraceMs({ SHUTDOWN_GRACE_MS: '2500' })).toBe(2_500);

    expect(() => resolveShutdownGraceMs({ SHUTDOWN_GRACE_MS: 'abc' })).toThrow(/Invalid SHUTDOWN_GRACE_MS/);
    expect(() => resolveShutdownGraceMs({ SHUTDOWN_GRACE_MS: '0' })).toThrow(/SHUTDOWN_GRACE_MS.*positive number/);
    expect(() => resolveShutdownGraceMs({ SHUTDOWN_GRACE_MS: '-1' })).toThrow(/Invalid SHUTDOWN_GRACE_MS/);
    expect(() => resolveShutdownGraceMs({ SHUTDOWN_GRACE_MS: 'Infinity' })).toThrow(/Invalid SHUTDOWN_GRACE_MS/);
  });

  it('startServer applies configured timeouts', async () => {
    const app = express();
    const { server, close } = startServer({
      app,
      port: 0,
      timeouts: { keepAliveTimeoutMs: 30_000, headersTimeoutMs: 31_000, requestTimeoutMs: 5_000 },
    });
    expect(server.keepAliveTimeout).toBe(30_000);
    expect(server.headersTimeout).toBe(31_000);
    expect(server.requestTimeout).toBe(5_000);
    await close();
  });

  it('stops the webhook retry runner on close', async () => {
    const app = express();
    const stopRunner = jest.fn();
    app.locals.stopWebhookRetryRunner = stopRunner;
    const { close } = startServer({ app, port: 0 });
    expect(stopRunner).not.toHaveBeenCalled();
    await close();
    expect(stopRunner).toHaveBeenCalledTimes(1);
  });

  it('closes registered SSE streams as graceful shutdown begins', async () => {
    const app = express();
    const closeStreams = jest.fn();
    app.locals.closeSseStreams = closeStreams;
    const { close } = startServer({ app, port: 0 });
    await close();
    expect(closeStreams).toHaveBeenCalledTimes(1);
  });

  it('waits for in-flight request to complete, refuses new connections', async () => {
    const app = express();
    app.get('/slow', (_req, res) => {
      setTimeout(() => res.json({ ok: true }), 200);
    });

    const { port, close } = startServer({ app, port: 0 });

    const slowPromise = new Promise<{ status: number; body: unknown }>((resolve, reject) => {
      const req = http.get(`http://localhost:${port}/slow`, (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(data || '{}') }));
      });
      req.on('error', reject);
    });

    // Ensure the request reaches the server before closing.
    await new Promise((r) => setTimeout(r, 100));

    const result = await close();
    const slow = await slowPromise;

    expect(result.forced).toBe(false);
    expect(slow.status).toBe(200);
    expect(slow.body).toEqual({ ok: true });

    // New connection should be refused
    await new Promise((resolve, reject) => {
      const socket = net.connect({ port }, () => {
        socket.destroy();
        reject(new Error('expected connection to be refused'));
      });
      socket.on('error', (err) => {
        expect((err as { code?: string }).code).toBe('ECONNREFUSED');
        resolve(void 0);
      });
    });
  });

  it('force-closes long-running request and resolves with forced: true', async () => {
    const app = express();
    app.get('/slow', (_req, res) => {
      setTimeout(() => res.json({ ok: true }), 500);
    });

    const { port, close } = startServer({ app, port: 0, shutdownGraceMs: 50 });

    const slowPromise = new Promise<{ status: number }>((resolve, reject) => {
      const req = http.get(`http://localhost:${port}/slow`, (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0 }));
      });
      req.on('error', reject);
    });

    // Ensure the request reaches the server before closing.
    await new Promise((r) => setTimeout(r, 100));

    const result = await close();

    // The slow request should have been force-closed, so it errors out.
    await slowPromise.catch((err) => {
      expect(err).toBeDefined();
    });

    expect(result.forced).toBe(true);
  });

  it('/health returns 503 while draining', async () => {
    const app = express();
    app.get('/health', (_req, res) => {
      if (app.get('draining')) {
        res.status(503).setHeader('Connection', 'close').json({ status: 'draining' });
        return;
      }
      res.json({ status: 'ok' });
    });

    const { port, close } = startServer({ app, port: 0, shutdownGraceMs: 5000 });

    // Trigger drain without waiting for close to resolve
    app.set('draining', true);

    const health = await new Promise<{ status: number; body: { status: string } }>((resolve, reject) => {
      const req = http.get(`http://localhost:${port}/health`, (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(data || '{}') }));
      });
      req.on('error', reject);
    });

    expect(health.status).toBe(503);
    expect(health.body.status).toBe('draining');

    await close();
  });
});

describe('Entrypoint startup (src/index.ts)', () => {
  beforeEach(() => {
    mockSeed.mockClear();
  });

  it('calls startServer once with the persisted store, timeouts, shutdownGraceMs, and snapshot onShutdown', () => {
    const fakeApp = express();
    const createAppFn = jest.fn().mockReturnValue(fakeApp);
    const fakeResult = { server: {} as http.Server, port: 4000, close: jest.fn() };
    const startServerFn = jest.fn().mockReturnValue(fakeResult);
    const loadSnapshotFileFn = jest.fn().mockReturnValue(true);
    const stopSnapshot = jest.fn();
    const fakeSnapshotController = {
      flush: jest.fn(),
      stop: stopSnapshot,
      status: jest.fn(),
    };
    const startSnapshotPersistenceFn = jest.fn().mockReturnValue(fakeSnapshotController);

    const env: NodeJS.ProcessEnv = {
      PORT: '4000',
      KEEP_ALIVE_TIMEOUT_MS: '45000',
      HEADERS_TIMEOUT_MS: '46000',
      REQUEST_TIMEOUT_MS: '15000',
      SHUTDOWN_GRACE_MS: '7500',
      STORE_SNAPSHOT_PATH: '/tmp/test-snapshot.json',
      STORE_SNAPSHOT_INTERVAL_MS: '5000',
    };

    const result = main({
      env,
      createAppFn,
      startServerFn,
      loadSnapshotFileFn,
      startSnapshotPersistenceFn,
      indexerIntervalMs: 0,
    });

    expect(result).toBe(fakeResult);
    expect(startServerFn).toHaveBeenCalledTimes(1);
    expect(createAppFn).toHaveBeenCalledTimes(1);
    expect(loadSnapshotFileFn).toHaveBeenCalledTimes(1);
    expect(startSnapshotPersistenceFn).toHaveBeenCalledTimes(1);

    const loadedStore = loadSnapshotFileFn.mock.calls[0][1];
    const createAppDeps = createAppFn.mock.calls[0][0];
    expect(createAppDeps.store).toBe(loadedStore);
    expect(createAppDeps.snapshot).toBe(fakeSnapshotController);
    expect(createAppDeps.eventStore).toBeDefined();
    expect(createAppDeps.eventIndexer).toBeDefined();
    expect(createAppDeps.webhooks).toBeDefined();

    const serverOpts = startServerFn.mock.calls[0][0];
    expect(serverOpts.app).toBe(fakeApp);
    expect(serverOpts.port).toBe(4000);
    expect(serverOpts.timeouts).toEqual({
      keepAliveTimeoutMs: 45_000,
      headersTimeoutMs: 46_000,
      requestTimeoutMs: 15_000,
    });
    expect(serverOpts.shutdownGraceMs).toBe(7_500);
    expect(typeof serverOpts.onShutdown).toBe('function');

    serverOpts.onShutdown?.();
    expect(stopSnapshot).toHaveBeenCalledTimes(1);
  });

  it('seeds the store and omits onShutdown when STORE_SNAPSHOT_PATH is unset', () => {
    const fakeApp = express();
    const createAppFn = jest.fn().mockReturnValue(fakeApp);
    const startServerFn = jest.fn().mockReturnValue({ server: {} as http.Server, port: 3001, close: jest.fn() });
    const loadSnapshotFileFn = jest.fn();
    const startSnapshotPersistenceFn = jest.fn();

    const { serverOptions, snapshotController } = buildServerOptions({
      env: {},
      createAppFn,
      loadSnapshotFileFn,
      startSnapshotPersistenceFn,
    });

    expect(loadSnapshotFileFn).not.toHaveBeenCalled();
    expect(startSnapshotPersistenceFn).not.toHaveBeenCalled();
    expect(snapshotController).toBeUndefined();
    expect(mockSeed).toHaveBeenCalledTimes(1);
    expect(serverOptions.port).toBe(3001);
    expect(serverOptions.timeouts).toEqual({
      keepAliveTimeoutMs: 65_000,
      headersTimeoutMs: 66_000,
      requestTimeoutMs: 30_000,
    });
    expect(serverOptions.shutdownGraceMs).toBe(10_000);
    expect(serverOptions.onShutdown).toBeUndefined();

    main({
      env: {},
      createAppFn,
      startServerFn,
      loadSnapshotFileFn,
      startSnapshotPersistenceFn,
      indexerIntervalMs: 0,
    });
    expect(startServerFn).toHaveBeenCalledTimes(1);
  });

  it('does not contain duplicate startServer calls in src/index.ts and guards direct execution', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'index.ts'), 'utf8');
    const directCalls = source.match(/\bstartServer\s*\(/g) ?? [];
    expect(directCalls.length).toBeLessThanOrEqual(1);
    expect(source).toMatch(/if\s*\(\s*require\.main\s*===\s*module\s*\)/);
  });
});
