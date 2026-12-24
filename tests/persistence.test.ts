import fs from 'fs';
import os from 'os';
import path from 'path';
import { EscrowStore } from '../src/store';
import { WebhookManager, verifyWebhookSignature } from '../src/webhooks';
import { AuditStore } from '../src/audit';
import { InMemoryEventStore } from '../src/indexer/store';
import type { IndexedEvent } from '../src/indexer/types';
import {
  SNAPSHOT_SCHEMA_VERSION,
  DEFAULT_SNAPSHOT_INTERVAL_MS,
  serializeStore,
  restoreStore,
  writeSnapshotAtomic,
  loadSnapshotFile,
  parseSnapshotIntervalMs,
  startSnapshotPersistence,
} from '../src/persistence';

const CLIENT_A = 'GCLIENTAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const CLIENT_B = 'GCLIENTBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
const FREELANCER_A = 'GFREELANCERAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const FREELANCER_B = 'GFREELANCERBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
const TOKEN = 'CTOKENAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

const BIG_AMOUNT_1 = '9007199254740993'; // 2^53 + 1
const BIG_AMOUNT_2 = '123456789012345678901234'; // well above 2^53
const BIG_TOTAL = (BigInt(BIG_AMOUNT_1) + BigInt(BIG_AMOUNT_2)).toString();

function buildPopulatedStore(): EscrowStore {
  let tick = Date.parse('2026-01-01T00:00:00.000Z');
  const clock = () => new Date((tick += 60_000));
  const store = new EscrowStore(clock);

  // Templates (fixed with bigint > 2^53 and percent)
  const fixedTpl = store.createTemplate({
    owner: CLIENT_A,
    name: 'Large Fixed Template',
    description: 'Uses amounts above 2^53',
    mode: 'fixed',
    milestones: [
      { title: 'Phase 1', amount: BIG_AMOUNT_1 },
      { title: 'Phase 2', amount: BIG_AMOUNT_2 },
    ],
  });
  store.updateTemplate(fixedTpl.id, CLIENT_A, {
    name: 'Large Fixed Template v2',
    milestones: [
      { title: 'Phase 1', amount: BIG_AMOUNT_1 },
      { title: 'Phase 2', amount: BIG_AMOUNT_2 },
    ],
  });

  store.createTemplate({
    owner: CLIENT_B,
    name: 'Percent Split',
    mode: 'percent',
    milestones: [
      { title: 'Kickoff', percentBps: 4000 },
      { title: 'Delivery', percentBps: 6000 },
    ],
  });

  // Contract 1: edited (revision history), funded with bigint > 2^53, completed, reviewed both ways
  const c1 = store.create({
    title: 'Initial Title',
    client: CLIENT_A,
    freelancer: FREELANCER_A,
    token: TOKEN,
    milestones: [
      { title: 'M1', amount: BIG_AMOUNT_1 },
      { title: 'M2', amount: BIG_AMOUNT_2 },
    ],
  });
  store.edit(c1.id, {
    client: CLIENT_A,
    title: 'Updated High-Value Contract',
  });
  store.deposit(c1.id, BIG_TOTAL);
  store.release(c1.id, 0);
  store.release(c1.id, 1);
  store.createReview(c1.id, { reviewer: CLIENT_A, rating: 5, comment: 'Great work' });
  store.createReview(c1.id, { reviewer: FREELANCER_A, rating: 4, comment: 'Smooth client' });

  // Contract 2: disputed and resolved
  const c2 = store.create({
    title: 'Disputed Engagement',
    client: CLIENT_B,
    freelancer: FREELANCER_B,
    token: TOKEN,
    milestones: [{ title: 'Audit', amount: 500_000 }],
  });
  store.deposit(c2.id, 500_000);
  store.openDispute(c2.id, CLIENT_B, 'Incomplete deliverable');
  store.resolveDispute(c2.id, 6000, 'ops-1');
  store.createReview(c2.id, { reviewer: CLIENT_B, rating: 3, comment: 'Resolved fairly' });

  // Contract 3: cancelled
  const c3 = store.create({
    title: 'Cancelled Contract',
    client: CLIENT_A,
    freelancer: FREELANCER_B,
    token: TOKEN,
    milestones: [{ title: 'Prototype', amount: 100_000 }],
  });
  store.cancel(c3.id);

  return store;
}

describe('store snapshot persistence', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'talenttrust-snapshot-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
    jest.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('round-trips contracts, revisions, templates, reputation, reviews, bigints > 2^53, counters, and audit chain', () => {
    const source = buildPopulatedStore();
    expect(source.audit.verify().valid).toBe(true);

    // Serialize and pass through JSON to ensure pure JSON compatibility
    const snapshot = JSON.parse(JSON.stringify(serializeStore(source)));
    expect(snapshot.schemaVersion).toBe(SNAPSHOT_SCHEMA_VERSION);

    const restored = new EscrowStore();
    restoreStore(restored, snapshot);

    // Contracts & revisions
    expect(restored.list()).toEqual(source.list());
    const restoredC1 = restored.get(1);
    expect(restoredC1.totalAmountUnits).toBe(BIG_TOTAL);
    expect(restoredC1.fundedAmountUnits).toBe(BIG_TOTAL);
    expect(restoredC1.releasedAmountUnits).toBe(BIG_TOTAL);
    expect(restoredC1.milestones[0].amountUnits).toBe(BIG_AMOUNT_1);
    expect(restoredC1.milestones[1].amountUnits).toBe(BIG_AMOUNT_2);
    expect(restored.getRevisions(1)).toEqual(source.getRevisions(1));

    // Templates
    expect(restored.listTemplates({ owner: CLIENT_A })).toEqual(source.listTemplates({ owner: CLIENT_A }));
    expect(restored.listTemplates({ owner: CLIENT_B })).toEqual(source.listTemplates({ owner: CLIENT_B }));
    expect(restored.getTemplate(1).milestones[0].amountUnits).toBe(BIG_AMOUNT_1);
    expect(restored.getTemplate(1).milestones[1].amountUnits).toBe(BIG_AMOUNT_2);

    // Reputation & reviews
    expect(restored.getReputation(FREELANCER_A)).toEqual(source.getReputation(FREELANCER_A));
    expect(restored.getReputation(FREELANCER_B)).toEqual(source.getReputation(FREELANCER_B));
    expect(restored.getReputationWithClient(CLIENT_A)).toEqual(source.getReputationWithClient(CLIENT_A));
    expect(restored.listReviews(FREELANCER_A)).toEqual(source.listReviews(FREELANCER_A));
    expect(restored.listReviews(CLIENT_A)).toEqual(source.listReviews(CLIENT_A));

    // Audit chain verifies and histories match
    const verify = restored.audit.verify();
    expect(verify.valid).toBe(true);
    expect(verify.entries).toBe(source.audit.verify().entries);
    expect(restored.audit.getContractHistory(1)).toEqual(source.audit.getContractHistory(1));
    expect(restored.audit.getContractHistory(2)).toEqual(source.audit.getContractHistory(2));
    expect(restored.audit.getContractHistory(3)).toEqual(source.audit.getContractHistory(3));

    // Counters are preserved and further mutations keep audit chain valid
    const nextContract = restored.create({
      title: 'Post-restore contract',
      client: CLIENT_A,
      freelancer: FREELANCER_A,
      token: TOKEN,
      milestones: [{ title: 'M1', amount: 1000 }],
    });
    expect(nextContract.id).toBe(4);
    expect(restored.audit.verify().valid).toBe(true);

    const nextTemplate = restored.createTemplate({
      owner: CLIENT_A,
      name: 'Post-restore template',
      mode: 'fixed',
      milestones: [{ title: 'M1', amount: 500 }],
    });
    expect(nextTemplate.id).toBe(3);
  });

  test('verifies and restores audit snapshots using the target store capacity', () => {
    const source = buildPopulatedStore();
    const snapshot = serializeStore(source);
    const target = new EscrowStore();
    target.audit = new AuditStore(5);

    restoreStore(target, snapshot);

    expect(target.audit.verify()).toEqual({
      valid: true,
      entries: 5,
      truncatedBeforeSeq: snapshot.audit.entries[0].seq,
      maxEntries: 5,
    });

    const tamperedSnapshot = serializeStore(source);
    tamperedSnapshot.audit.entries[tamperedSnapshot.audit.entries.length - 1].action = 'deposit';
    const tamperedTarget = new EscrowStore();
    tamperedTarget.audit = new AuditStore(5);
    expect(() => restoreStore(tamperedTarget, tamperedSnapshot)).toThrow(/audit hash chain verification failed/i);
  });

  test('round-trips the indexer cursor and events with exact bigint amounts', () => {
    const BIG_AMOUNT = '340282366920938463463374607431768211455';
    const source = buildPopulatedStore();
    const eventStore = new InMemoryEventStore();
    const events: IndexedEvent[] = [
      {
        id: 'ev-1',
        ledger: 100,
        ledgerClosedAt: '2026-01-01T00:00:00Z',
        txHash: 'tx-1',
        event: {
          type: 'Created',
          data: { escrowId: '42', client: CLIENT_A, freelancer: FREELANCER_A, total: BIG_AMOUNT },
        },
      },
      {
        id: 'ev-2',
        ledger: 101,
        ledgerClosedAt: '2026-01-01T00:00:01Z',
        txHash: 'tx-2',
        event: {
          type: 'Deposit',
          data: { escrowId: '42', amount: BIG_AMOUNT },
        },
      },
    ];
    eventStore.append(events);
    eventStore.setCursor('cursor-9000');

    const snapshot = JSON.parse(JSON.stringify(serializeStore(source, eventStore)));
    expect(snapshot.schemaVersion).toBe(SNAPSHOT_SCHEMA_VERSION);
    expect(snapshot.indexer.cursor).toBe('cursor-9000');
    expect(snapshot.indexer.events).toHaveLength(2);

    const restored = new EscrowStore();
    const restoredEvents = new InMemoryEventStore();
    restoreStore(restored, snapshot, restoredEvents);

    expect(restoredEvents.getCursor()).toBe('cursor-9000');
    expect(restoredEvents.getEventsStored()).toBe(2);
    expect(restoredEvents.query({ escrowId: '42' }).data).toEqual(
      eventStore.query({ escrowId: '42' }).data,
    );
    expect(restoredEvents.query({ type: 'Deposit' }).data).toEqual(
      eventStore.query({ type: 'Deposit' }).data,
    );
    expect(restoredEvents.query({ escrowId: '42', type: 'Deposit' }).data[0].event).toEqual({
      type: 'Deposit',
      data: { escrowId: '42', amount: BIG_AMOUNT },
    });
  });

  test('persists indexer state through atomic snapshot files', () => {
    const filePath = path.join(tmpDir, 'with-indexer.json');
    const source = buildPopulatedStore();
    const eventStore = new InMemoryEventStore();
    eventStore.append([
      {
        id: 'ev-1',
        ledger: 100,
        ledgerClosedAt: '2026-01-01T00:00:00Z',
        txHash: 'tx-1',
        event: {
          type: 'Deposit',
          data: { escrowId: '42', amount: '340282366920938463463374607431768211455' },
        },
      },
    ]);
    eventStore.setCursor('cursor-77');

    writeSnapshotAtomic(filePath, source, eventStore);

    const restored = new EscrowStore();
    const restoredEvents = new InMemoryEventStore();
    expect(loadSnapshotFile(filePath, restored, restoredEvents)).toBe(true);
    expect(restoredEvents.getCursor()).toBe('cursor-77');
    expect(restoredEvents.query({ escrowId: '42' }).data).toEqual(
      eventStore.query({ escrowId: '42' }).data,
    );
  });

  test('loads older schemaVersion 1 snapshots without an indexer section', () => {
    const source = buildPopulatedStore();
    const legacy = JSON.parse(JSON.stringify(serializeStore(source))) as Record<string, unknown>;
    legacy.schemaVersion = 1;
    delete legacy.indexer;

    const restored = new EscrowStore();
    const eventStore = new InMemoryEventStore();
    restoreStore(restored, legacy, eventStore);

    expect(restored.list()).toEqual(source.list());
    expect(restored.audit.verify().valid).toBe(true);
    expect(eventStore.getCursor()).toBeNull();
    expect(eventStore.getEventsStored()).toBe(0);
  });

  test('rejects a corrupt indexer section without mutating the stores', () => {
    const source = buildPopulatedStore();
    const snapshot = JSON.parse(
      JSON.stringify(serializeStore(source, new InMemoryEventStore())),
    ) as any;
    snapshot.indexer.events = [{ id: 'bad' }];

    const restored = new EscrowStore();
    const restoredEvents = new InMemoryEventStore();
    expect(() => restoreStore(restored, snapshot, restoredEvents)).toThrow(
      /Corrupt snapshot: invalid "indexer" section/,
    );
    expect(restored.list()).toEqual([]);
    expect(restoredEvents.getEventsStored()).toBe(0);
  });

  test('writes atomically without leftover temp files and loads back from disk', () => {
    const filePath = path.join(tmpDir, 'nested', 'store.json');
    const source = buildPopulatedStore();

    writeSnapshotAtomic(filePath, source);

    const dirEntries = fs.readdirSync(path.dirname(filePath));
    expect(dirEntries).toEqual(['store.json']);

    const restored = new EscrowStore();
    expect(loadSnapshotFile(filePath, restored)).toBe(true);
    expect(restored.list()).toEqual(source.list());
    expect(restored.audit.verify().valid).toBe(true);
  });

  test('flushes file data and closes it before rename, then flushes the directory', () => {
    const filePath = path.join(tmpDir, 'store.json');
    const open = jest.spyOn(fs, 'openSync').mockReturnValueOnce(101).mockReturnValueOnce(102);
    const write = jest.spyOn(fs, 'writeFileSync').mockImplementation(() => {});
    const sync = jest.spyOn(fs, 'fsyncSync').mockImplementation(() => {});
    const close = jest.spyOn(fs, 'closeSync').mockImplementation(() => {});
    const rename = jest.spyOn(fs, 'renameSync').mockImplementation(() => {});

    writeSnapshotAtomic(filePath, new EscrowStore());

    expect(open.mock.calls[0][1]).toBe('wx');
    expect(write).toHaveBeenCalledWith(101, expect.any(String), 'utf8');
    expect(sync.mock.calls).toEqual([[101], [102]]);
    expect(close.mock.calls).toEqual([[101], [102]]);
    expect(open.mock.calls[1]).toEqual([tmpDir, 'r']);
    const before = (a: number, b: number) => expect(a).toBeLessThan(b);
    before(write.mock.invocationCallOrder[0], sync.mock.invocationCallOrder[0]);
    before(sync.mock.invocationCallOrder[0], close.mock.invocationCallOrder[0]);
    before(close.mock.invocationCallOrder[0], rename.mock.invocationCallOrder[0]);
    before(rename.mock.invocationCallOrder[0], open.mock.invocationCallOrder[1]);
    before(open.mock.invocationCallOrder[1], sync.mock.invocationCallOrder[1]);
    before(sync.mock.invocationCallOrder[1], close.mock.invocationCallOrder[1]);
  });

  test.each(['write', 'fsync', 'close', 'rename'] as const)(
    'preserves the existing snapshot and removes the temp file on %s failure', (stage) => {
      const filePath = path.join(tmpDir, 'store.json');
      fs.writeFileSync(filePath, 'original');
      const failure = new Error(`${stage} failed`);
      const close = jest.spyOn(fs, 'closeSync');
      const rename = jest.spyOn(fs, 'renameSync');
      if (stage === 'write') jest.spyOn(fs, 'writeFileSync').mockImplementationOnce(() => { throw failure; });
      if (stage === 'fsync') jest.spyOn(fs, 'fsyncSync').mockImplementationOnce(() => { throw failure; });
      if (stage === 'close') close.mockImplementationOnce(() => { throw failure; });
      if (stage === 'rename') rename.mockImplementationOnce(() => { throw failure; });

      expect(() => writeSnapshotAtomic(filePath, new EscrowStore())).toThrow(failure);
      expect(close).toHaveBeenCalled();
      if (stage !== 'rename') expect(rename).not.toHaveBeenCalled();
      expect(fs.readFileSync(filePath, 'utf8')).toBe('original');
      expect(fs.readdirSync(tmpDir)).toEqual(['store.json']);
    },
  );

  test.each(['open', 'fsync', 'close'] as const)(
    'ignores directory %s failures after committing the snapshot', (stage) => {
      const filePath = path.join(tmpDir, 'store.json');
      const originalOpen = fs.openSync;
      const originalSync = fs.fsyncSync;
      const originalClose = fs.closeSync;
      const directoryFd = 123456;
      const failure = new Error('directory operation unsupported');
      jest.spyOn(fs, 'openSync').mockImplementation((...args) => {
        if (args[0] === tmpDir) {
          if (stage === 'open') throw failure;
          return directoryFd;
        }
        return originalOpen(...args);
      });
      jest.spyOn(fs, 'fsyncSync').mockImplementation((fd) => {
        if (fd === directoryFd) {
          if (stage === 'fsync') throw failure;
          return;
        }
        originalSync(fd);
      });
      const close = jest.spyOn(fs, 'closeSync').mockImplementation((fd) => {
        if (fd === directoryFd) {
          if (stage === 'close') throw failure;
          return;
        }
        originalClose(fd);
      });
      expect(() => writeSnapshotAtomic(filePath, new EscrowStore())).not.toThrow();
      if (stage !== 'open') expect(close).toHaveBeenCalledWith(directoryFd);
      expect(loadSnapshotFile(filePath, new EscrowStore())).toBe(true);
      expect(fs.readdirSync(tmpDir)).toEqual(['store.json']);
    },
  );

  test('returns false when snapshot file does not exist', () => {
    const filePath = path.join(tmpDir, 'does-not-exist.json');
    const store = new EscrowStore();
    expect(loadSnapshotFile(filePath, store)).toBe(false);
  });

  test('aborts with a clear error on corrupt JSON, tampered audit chain, or newer schemaVersion', () => {
    const store = new EscrowStore();

    // Corrupt JSON
    const corruptPath = path.join(tmpDir, 'corrupt.json');
    fs.writeFileSync(corruptPath, '{not-valid-json', 'utf8');
    expect(() => loadSnapshotFile(corruptPath, store)).toThrow(/Corrupt snapshot file.*invalid JSON/i);

    // Newer schemaVersion
    const source = buildPopulatedStore();
    const newerSnapshot = { ...serializeStore(source), schemaVersion: SNAPSHOT_SCHEMA_VERSION + 1 };
    const newerPath = path.join(tmpDir, 'newer.json');
    fs.writeFileSync(newerPath, JSON.stringify(newerSnapshot), 'utf8');
    expect(() => loadSnapshotFile(newerPath, store)).toThrow(/Unsupported snapshot schemaVersion/i);

    // Tampered audit chain
    const tampered = serializeStore(source);
    tampered.audit.entries[0].action = 'cancel';
    const tamperedPath = path.join(tmpDir, 'tampered.json');
    fs.writeFileSync(tamperedPath, JSON.stringify(tampered), 'utf8');
    expect(() => loadSnapshotFile(tamperedPath, store)).toThrow(/audit hash chain verification failed/i);
  });

  test('flushes on configured interval and on graceful shutdown (fake timers)', () => {
    jest.useFakeTimers();

    const filePath = path.join(tmpDir, 'periodic.json');
    const store = new EscrowStore();
    const controller = startSnapshotPersistence(store, {
      filePath,
      intervalMs: 5_000,
    });

    // No file written yet before first interval
    expect(fs.existsSync(filePath)).toBe(false);

    store.create({
      title: 'Before first tick',
      client: CLIENT_A,
      freelancer: FREELANCER_A,
      token: TOKEN,
      milestones: [{ title: 'M1', amount: 100 }],
    });

    jest.advanceTimersByTime(5_000);
    expect(fs.existsSync(filePath)).toBe(true);

    const afterTick = new EscrowStore();
    loadSnapshotFile(filePath, afterTick);
    expect(afterTick.list().map((c) => c.title)).toEqual(['Before first tick']);

    // Mutate again, then trigger graceful shutdown flush before next interval
    store.create({
      title: 'Before shutdown',
      client: CLIENT_A,
      freelancer: FREELANCER_A,
      token: TOKEN,
      milestones: [{ title: 'M1', amount: 200 }],
    });

    controller.stop();

    const afterShutdown = new EscrowStore();
    loadSnapshotFile(filePath, afterShutdown);
    expect(afterShutdown.list().map((c) => c.title)).toEqual(['Before first tick', 'Before shutdown']);
    expect(afterShutdown.audit.verify().valid).toBe(true);
  });

  test('does not touch the snapshot file on idle intervals and writes after a change (fake timers)', () => {
    jest.useFakeTimers();

    const filePath = path.join(tmpDir, 'idle.json');
    const store = new EscrowStore();
    const controller = startSnapshotPersistence(store, { filePath, intervalMs: 1_000 });

    // Idle store: no interval writes anything.
    jest.advanceTimersByTime(60_000);
    expect(fs.existsSync(filePath)).toBe(false);

    store.create({
      title: 'Dirty now',
      client: CLIENT_A,
      freelancer: FREELANCER_A,
      token: TOKEN,
      milestones: [{ title: 'M1', amount: 100 }],
    });

    jest.advanceTimersByTime(1_000);
    expect(fs.existsSync(filePath)).toBe(true);

    // Once saved, further idle intervals leave the file untouched.
    const savedPayload = fs.readFileSync(filePath, 'utf8');
    jest.advanceTimersByTime(60_000);
    expect(fs.readFileSync(filePath, 'utf8')).toBe(savedPayload);

    // stop() has nothing to flush either.
    controller.stop();
    expect(fs.readFileSync(filePath, 'utf8')).toBe(savedPayload);
  });

  test('writes once per change and not on idle ticks in between (fake timers)', () => {
    jest.useFakeTimers();
    const writeSpy = jest.spyOn(fs, 'writeFileSync');

    const filePath = path.join(tmpDir, 'changes.json');
    const store = new EscrowStore();
    startSnapshotPersistence(store, { filePath, intervalMs: 1_000 });

    store.create({
      title: 'First',
      client: CLIENT_A,
      freelancer: FREELANCER_A,
      token: TOKEN,
      milestones: [{ title: 'M1', amount: 100 }],
    });

    jest.advanceTimersByTime(1_000);
    expect(writeSpy).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(5_000);
    expect(writeSpy).toHaveBeenCalledTimes(1);

    store.create({
      title: 'Second',
      client: CLIENT_A,
      freelancer: FREELANCER_A,
      token: TOKEN,
      milestones: [{ title: 'M1', amount: 200 }],
    });

    jest.advanceTimersByTime(1_000);
    expect(writeSpy).toHaveBeenCalledTimes(2);
  });

  test('retries a failed write on the next interval and does not mark the state as saved (fake timers)', () => {
    jest.useFakeTimers();

    const filePath = path.join(tmpDir, 'retry.json');
    const store = new EscrowStore();

    const onError = jest.fn();
    const renameSpy = jest.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
      throw new Error('disk full');
    });
    const controller = startSnapshotPersistence(store, { filePath, intervalMs: 1_000, onError });

    store.create({
      title: 'Needs saving',
      client: CLIENT_A,
      freelancer: FREELANCER_A,
      token: TOKEN,
      milestones: [{ title: 'M1', amount: 100 }],
    });

    jest.advanceTimersByTime(1_000);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(filePath)).toBe(false);
    expect(renameSpy).toHaveBeenCalledTimes(1);
    // The failed temp file is cleaned up.
    expect(fs.readdirSync(tmpDir)).toEqual([]);

    jest.advanceTimersByTime(1_000);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(filePath)).toBe(true);

    const restored = new EscrowStore();
    loadSnapshotFile(filePath, restored);
    expect(restored.list().map((c) => c.title)).toEqual(['Needs saving']);

    controller.stop();
  });

  test('parseSnapshotIntervalMs defaults to 30000 and rejects invalid values', () => {
    expect(parseSnapshotIntervalMs(undefined)).toBe(DEFAULT_SNAPSHOT_INTERVAL_MS);
    expect(parseSnapshotIntervalMs('')).toBe(DEFAULT_SNAPSHOT_INTERVAL_MS);
    expect(parseSnapshotIntervalMs('15000')).toBe(15000);
    expect(() => parseSnapshotIntervalMs('0')).toThrow(/Invalid STORE_SNAPSHOT_INTERVAL_MS/);
    expect(() => parseSnapshotIntervalMs('-5')).toThrow(/Invalid STORE_SNAPSHOT_INTERVAL_MS/);
    expect(() => parseSnapshotIntervalMs('abc')).toThrow(/Invalid STORE_SNAPSHOT_INTERVAL_MS/);
  });

  test('round-trips webhook subscriptions, secrets, grace secrets, and pending deliveries and processes them with processDue', async () => {
    const filePath = path.join(tmpDir, 'webhooks-snapshot.json');
    const sourceStore = new EscrowStore();
    let initialCalls = 0;
    const failingClient = jest.fn(async () => {
      initialCalls += 1;
      return { statusCode: 500 };
    });
    const sourceWebhooks = new WebhookManager(sourceStore.events, {
      httpClient: failingClient,
      queueRetriesOnly: true,
      random: () => 0.5,
    });

    const created = await sourceWebhooks.create({
      url: 'http://localhost:12345/hook',
      events: ['contract.created'],
      filter: { parties: [CLIENT_A] },
    });
    const rotated = sourceWebhooks.rotateSecret(created.subscription.id, 3600);

    // Emit an event that fails on attempt 1 and is queued for retry
    sourceStore.create({
      title: 'Webhook Snapshot Contract',
      client: CLIENT_A,
      freelancer: FREELANCER_A,
      token: TOKEN,
      milestones: [{ title: 'M1', amount: 1000 }],
    });

    // Wait for the initial failing attempt to be recorded
    const started = Date.now();
    while (initialCalls < 1) {
      if (Date.now() - started > 1000) throw new Error('timed out waiting for initial webhook attempt');
      await new Promise((r) => setTimeout(r, 5));
    }
    const beforeHistory = sourceWebhooks.history(created.subscription.id);
    expect(beforeHistory).toHaveLength(1);
    expect(beforeHistory[0].status).toBe('pending');
    expect(beforeHistory[0].nextAttemptAt).toBeTruthy();

    writeSnapshotAtomic(filePath, sourceStore, sourceWebhooks);

    // Restore into a fresh store + WebhookManager
    const restoredStore = new EscrowStore();
    const delivered: Array<{ body: string; headers: Record<string, string> }> = [];
    const succeedingClient = jest.fn(async (_url, body: string, headers: Record<string, string>) => {
      delivered.push({ body, headers });
      return { statusCode: 200 };
    });
    const restoredWebhooks = new WebhookManager(restoredStore.events, {
      httpClient: succeedingClient,
      queueRetriesOnly: true,
      random: () => 0.5,
    });

    expect(loadSnapshotFile(filePath, restoredStore, restoredWebhooks)).toBe(true);

    // Subscriptions and grace secret metadata survived
    expect(restoredWebhooks.list()).toEqual(sourceWebhooks.list());
    const exportedRestored = restoredWebhooks.exportState();
    expect(exportedRestored.subscriptions[0].secret).toBe(rotated.secret);
    expect(exportedRestored.subscriptions[0].previousSecret).toBe(created.secret);
    expect(exportedRestored.pendingDeliveries).toHaveLength(1);

    // Next processDue delivers the restored pending delivery with valid signatures for both current and grace secrets
    const futureNow = new Date(beforeHistory[0].nextAttemptAt!).getTime() + 1000;
    const result = await restoredWebhooks.processDue(futureNow);
    expect(result).toEqual({ processed: 1, succeeded: 1, failed: 0 });
    expect(delivered).toHaveLength(1);
    expect(verifyWebhookSignature(rotated.secret, delivered[0].headers, delivered[0].body)).toBe(true);
    expect(verifyWebhookSignature(created.secret, delivered[0].headers, delivered[0].body)).toBe(true);
    expect(restoredWebhooks.history(created.subscription.id)[0]).toMatchObject({
      status: 'success',
      attempts: 2,
      nextAttemptAt: null,
    });
  });

  test('still loads schema version 1 snapshots with no webhooks section', () => {
    const source = buildPopulatedStore();
    const v2Snapshot = serializeStore(source);
    const { webhooks: _omitted, ...v1Base } = v2Snapshot;
    const v1Snapshot = { ...v1Base, schemaVersion: 1 };

    const restoredStore = new EscrowStore();
    const restoredWebhooks = new WebhookManager(restoredStore.events);
    restoreStore(restoredStore, v1Snapshot, restoredWebhooks);

    expect(restoredStore.list()).toEqual(source.list());
    expect(restoredWebhooks.list()).toEqual([]);
    expect(restoredWebhooks.exportState()).toEqual({ subscriptions: [], pendingDeliveries: [] });
  });

  test('writes snapshot file with mode 0600', () => {
    const filePath = path.join(tmpDir, 'secret-snapshot.json');
    const source = buildPopulatedStore();
    const writeSpy = jest.spyOn(fs, 'writeFileSync');

    try {
      writeSnapshotAtomic(filePath, source);
      expect(writeSpy).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(String),
        expect.objectContaining({ mode: 0o600 }),
      );
      if (process.platform !== 'win32') {
        const mode = fs.statSync(filePath).mode & 0o777;
        expect(mode).toBe(0o600);
      }
    } finally {
      writeSpy.mockRestore();
    }
  });

  test('rejects corrupt webhook sections with clear errors', () => {
    const source = buildPopulatedStore();
    const base = serializeStore(source);
    const target = new EscrowStore();
    const webhooks = new WebhookManager(target.events);

    // Missing webhooks in v2
    const { webhooks: _missing, ...noWebhooks } = base;
    expect(() => restoreStore(target, noWebhooks, webhooks)).toThrow(/Corrupt snapshot: "webhooks" must be an object/);

    // Invalid subscriptions array
    expect(() => restoreStore(target, { ...base, webhooks: { subscriptions: 'bad', pendingDeliveries: [] } }, webhooks))
      .toThrow(/Corrupt snapshot: "webhooks\.subscriptions" must be an array/);

    // Missing secret on subscription
    expect(() =>
      restoreStore(
        target,
        {
          ...base,
          webhooks: {
            subscriptions: [
              {
                id: 'sub-1',
                url: 'https://example.com/hook',
                events: ['*'],
                active: true,
                createdAt: '2026-01-01T00:00:00.000Z',
                updatedAt: '2026-01-01T00:00:00.000Z',
              },
            ],
            pendingDeliveries: [],
          },
        },
        webhooks,
      ),
    ).toThrow(/Corrupt snapshot: "webhooks\.subscriptions\[0\]\.secret" must be a non-empty string/);

    // Non-pending delivery status
    expect(() =>
      restoreStore(
        target,
        {
          ...base,
          webhooks: {
            subscriptions: [],
            pendingDeliveries: [
              {
                id: 'del-1',
                subscriptionId: 'sub-1',
                eventId: 'evt-1',
                eventType: 'contract.created',
                status: 'success',
                attempts: 1,
                nextAttemptAt: null,
                createdAt: '2026-01-01T00:00:00.000Z',
                updatedAt: '2026-01-01T00:00:00.000Z',
                url: 'https://example.com/hook',
                secret: 'whsec_test',
                payload: '{}',
              },
            ],
          },
        },
        webhooks,
      ),
    ).toThrow(/Corrupt snapshot: "webhooks\.pendingDeliveries\[0\]\.status" must be "pending"/);

    // Invalid JSON payload in pending delivery
    expect(() =>
      restoreStore(
        target,
        {
          ...base,
          webhooks: {
            subscriptions: [],
            pendingDeliveries: [
              {
                id: 'del-1',
                subscriptionId: 'sub-1',
                eventId: 'evt-1',
                eventType: 'contract.created',
                status: 'pending',
                attempts: 1,
                nextAttemptAt: '2026-01-01T00:01:00.000Z',
                createdAt: '2026-01-01T00:00:00.000Z',
                updatedAt: '2026-01-01T00:00:00.000Z',
                url: 'https://example.com/hook',
                secret: 'whsec_test',
                payload: '{not-json',
              },
            ],
          },
        },
        webhooks,
      ),
    ).toThrow(/Corrupt snapshot: "webhooks\.pendingDeliveries\[0\]\.payload" must be valid JSON/);
  });
});

describe('restoreStore snapshot validation', () => {
  function baseSnapshot() {
    const store = new EscrowStore();
    return JSON.parse(JSON.stringify(serializeStore(store))) as ReturnType<typeof serializeStore>;
  }

  function snapshotWithOneContract() {
    const store = new EscrowStore();
    store.create({
      title: 'Validation test',
      client: CLIENT_A,
      freelancer: FREELANCER_A,
      token: TOKEN,
      milestones: [{ title: 'M1', amount: 1000 }],
    });
    return JSON.parse(JSON.stringify(serializeStore(store))) as ReturnType<typeof serializeStore>;
  }

  function snapshotWithOneTemplate() {
    const store = new EscrowStore();
    store.createTemplate({
      owner: CLIENT_A,
      name: 'T1',
      mode: 'fixed',
      milestones: [{ title: 'M1', amount: 500 }],
    });
    return JSON.parse(JSON.stringify(serializeStore(store))) as ReturnType<typeof serializeStore>;
  }

  it('rejects an unknown contract status with a Corrupt snapshot error', () => {
    const snap = snapshotWithOneContract();
    (snap.contracts[0] as unknown as Record<string, unknown>).status = 'Pending';
    expect(() => restoreStore(new EscrowStore(), snap)).toThrow(/Corrupt snapshot:.*status/i);
  });

  it('rejects an unknown template mode with a Corrupt snapshot error', () => {
    const snap = snapshotWithOneTemplate();
    (snap.templates[0] as unknown as Record<string, unknown>).mode = 'hybrid';
    expect(() => restoreStore(new EscrowStore(), snap)).toThrow(/Corrupt snapshot:.*mode/i);
  });

  it('rejects a snapshot where counters.nextId is not greater than every contract id', () => {
    const snap = snapshotWithOneContract();
    // contract id is 1; nextId must be > 1, so set it equal to trigger the error
    snap.counters.nextId = 1;
    expect(() => restoreStore(new EscrowStore(), snap)).toThrow(/Corrupt snapshot:.*counters\.nextId/i);
  });

  it('rejects a snapshot where counters.nextReviewId is not greater than every review id', () => {
    // Build a snapshot that has a review
    const store = new EscrowStore();
    const c = store.create({
      title: 'R',
      client: CLIENT_A,
      freelancer: FREELANCER_A,
      token: TOKEN,
      milestones: [{ title: 'M1', amount: 1000 }],
    });
    store.deposit(c.id, 1000);
    store.release(c.id, 0);
    store.createReview(c.id, { reviewer: CLIENT_A, rating: 5 });
    const snap = JSON.parse(JSON.stringify(serializeStore(store))) as ReturnType<typeof serializeStore>;
    // review id is 1; set nextReviewId equal to 1 to trigger the error
    snap.counters.nextReviewId = 1;
    expect(() => restoreStore(new EscrowStore(), snap)).toThrow(/Corrupt snapshot:.*counters\.nextReviewId/i);
  });

  it('rejects a snapshot where counters.nextTemplateId is not greater than every template id', () => {
    const snap = snapshotWithOneTemplate();
    // template id is 1; nextTemplateId must be > 1
    snap.counters.nextTemplateId = 1;
    expect(() => restoreStore(new EscrowStore(), snap)).toThrow(/Corrupt snapshot:.*counters\.nextTemplateId/i);
  });

  it('rejects a snapshot with duplicate contract ids', () => {
    const snap = snapshotWithOneContract();
    // duplicate the single contract to create a collision
    snap.contracts.push({ ...snap.contracts[0] });
    snap.counters.nextId = 10; // ensure counter is valid
    expect(() => restoreStore(new EscrowStore(), snap)).toThrow(/Corrupt snapshot:.*duplicate contract id/i);
  });

  it('rejects a snapshot with duplicate template ids', () => {
    const snap = snapshotWithOneTemplate();
    snap.templates.push({ ...snap.templates[0] });
    snap.counters.nextTemplateId = 10;
    expect(() => restoreStore(new EscrowStore(), snap)).toThrow(/Corrupt snapshot:.*duplicate template id/i);
  });

  it('a snapshot produced by serializeStore still round-trips successfully', () => {
    const source = buildPopulatedStore();
    const snap = JSON.parse(JSON.stringify(serializeStore(source)));
    const restored = new EscrowStore();
    expect(() => restoreStore(restored, snap)).not.toThrow();
    expect(restored.list()).toEqual(source.list());
    expect(restored.audit.verify().valid).toBe(true);
  });
});

describe('snapshot persistence status', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'snapshot-status-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('starts empty, records the last success, and resets failures', () => {
    jest.useFakeTimers();
    try {
      const fixedNow = Date.parse('2026-01-01T00:00:00.000Z');
      const filePath = path.join(tmpDir, 'status.json');
      const controller = startSnapshotPersistence(new EscrowStore(), {
        filePath,
        intervalMs: 1_000,
        now: () => fixedNow,
      });

      expect(controller.status()).toEqual({
        lastSuccessAt: null,
        lastErrorAt: null,
        lastError: null,
        consecutiveFailures: 0,
      });

      jest.advanceTimersByTime(1_000);
      expect(controller.status()).toEqual({
        lastSuccessAt: '2026-01-01T00:00:00.000Z',
        lastErrorAt: null,
        lastError: null,
        consecutiveFailures: 0,
      });

      controller.stop();
    } finally {
      jest.useRealTimers();
    }
  });

  test('counts consecutive failed writes, logs them structurally, and recovers on the next success', () => {
    jest.useFakeTimers();
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const fixedNow = Date.parse('2026-01-01T00:00:00.000Z');
      // A directory at the snapshot path makes every write fail.
      const filePath = path.join(tmpDir, 'snapshot.json');
      fs.mkdirSync(filePath);
      const logger = { error: jest.fn() };
      const controller = startSnapshotPersistence(new EscrowStore(), {
        filePath,
        intervalMs: 1_000,
        now: () => fixedNow,
        logger,
      });

      jest.advanceTimersByTime(1_000);
      expect(controller.status()).toMatchObject({
        lastSuccessAt: null,
        lastErrorAt: '2026-01-01T00:00:00.000Z',
        consecutiveFailures: 1,
      });
      expect(controller.status().lastError).toBeTruthy();

      jest.advanceTimersByTime(1_000);
      expect(controller.status().consecutiveFailures).toBe(2);

      expect(logger.error).toHaveBeenCalledTimes(2);
      expect(logger.error).toHaveBeenCalledWith('snapshot write failed', {
        error: expect.any(String),
        consecutiveFailures: 1,
      });
      expect(consoleError).not.toHaveBeenCalled();

      // Remove the blocking directory: the next interval write succeeds and resets the counter.
      fs.rmSync(filePath, { recursive: true, force: true });
      jest.advanceTimersByTime(1_000);
      expect(controller.status()).toMatchObject({
        lastSuccessAt: '2026-01-01T00:00:00.000Z',
        consecutiveFailures: 0,
      });
      expect(fs.existsSync(filePath)).toBe(true);

      controller.stop();
    } finally {
      consoleError.mockRestore();
      jest.useRealTimers();
    }
  });

  test('reports a failed manual flush through status and rethrows', () => {
    const filePath = path.join(tmpDir, 'flush.json');
    fs.mkdirSync(filePath);
    const logger = { error: jest.fn() };
    const controller = startSnapshotPersistence(new EscrowStore(), {
      filePath,
      intervalMs: 60_000,
      logger,
    });

    expect(() => controller.flush()).toThrow();
    expect(controller.status().consecutiveFailures).toBe(1);
    expect(controller.status().lastError).toBeTruthy();
    expect(logger.error).toHaveBeenCalledTimes(1);
    // The final shutdown flush fails for the same reason; it must not throw out of stop() twice.
    expect(() => controller.stop()).toThrow();
    expect(controller.status().consecutiveFailures).toBe(2);
  });
});
