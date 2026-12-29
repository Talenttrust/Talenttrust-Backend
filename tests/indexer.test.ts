/**
 * Tests for event indexer with fake RPC.
 */

import { nativeToScVal, xdr } from '@stellar/stellar-sdk';
import request from 'supertest';
import { createApp } from '../src/app';
import { EventIndexer } from '../src/indexer/indexer';
import { InMemoryEventStore, parseChainEventsQuery } from '../src/indexer/store';
import { IndexedEvent, escrowIdOf } from '../src/indexer/types';
import { HttpError } from '../src/amount-error';
import { parseNonNegativeInt } from '../src/config';
import { EscrowStore } from '../src/store';
import { ChainReader, ChainReaderResult, ChainUnavailableError, OnChainEscrow } from '../src/chain';
import { createRegistry } from '../src/metrics';
import cursorExpiredFixture from './fixtures/get-events-cursor-expired.json';

class FakeServer {
  private events: Array<{
    id: string;
    ledger: number;
    ledgerClosedAt: string;
    txHash: string;
    topic: string[];
    value: string;
  }> = [];
  private cursor: string = 'cursor-0';
  private latestLedger: number = 100;

  addEvent(event: {
    id: string;
    ledger: number;
    ledgerClosedAt: string;
    txHash: string;
    topic: xdr.ScVal[];
    value: xdr.ScVal;
  }) {
    this.events.push({
      ...event,
      topic: event.topic.map((t) => t.toXDR('base64')),
      value: event.value.toXDR('base64'),
    });
  }

  async getEvents(_options: any) {
    const limit = _options.limit || 100;
    const start = _options.cursor ? parseInt(_options.cursor.split('-')[1]) : 0;
    const page = this.events.slice(start, start + limit);

    return {
      events: page,
      cursor: page.length > 0 ? `cursor-${start + page.length}` : (_options.cursor ?? this.cursor),
      latestLedger: this.latestLedger,
    };
  }

  async getLatestLedger() {
    return { sequence: this.latestLedger };
  }

  setLatestLedger(ledger: number) {
    this.latestLedger = ledger;
  }
}

function populateEvents(server: FakeServer, count: number, start = 0) {
  const symbol = xdr.ScVal.scvSymbol('created');
  const u64 = xdr.ScVal.scvU64(xdr.Uint64.fromString('1'));
  const address = xdr.ScVal.scvString('GTESTAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA');
  const amount = nativeToScVal(100n, { type: 'u128' });

  for (let i = start; i < start + count; i++) {
    server.addEvent({
      id: `event-${i}`,
      ledger: 100 + i,
      ledgerClosedAt: '2024-01-01T00:00:00Z',
      txHash: `hash-${i}`,
      topic: [symbol, u64, address, address],
      value: amount,
    });
  }
}

describe('EventIndexer', () => {
  it('drains a backlog of 250 events across 3 pages in one run', async () => {
    const store = new InMemoryEventStore();
    const fakeServer = new FakeServer() as any;
    const indexer = new EventIndexer(store, undefined);
    (indexer as any).rpc = fakeServer;

    populateEvents(fakeServer, 250);

    const result = await indexer.runOnce({ limit: 100 });
    expect(result.processed).toBe(250);
    expect(result.pages).toBe(3);
    expect(result.cursor).toBe('cursor-250');
    expect(result.latestLedger).toBe(100);
    expect(store.getEventsStored()).toBe(250);
    expect(store.getCursor()).toBe('cursor-250');
  });

  it('stops when maxPages is reached', async () => {
    const store = new InMemoryEventStore();
    const fakeServer = new FakeServer() as any;
    const indexer = new EventIndexer(store, undefined);
    (indexer as any).rpc = fakeServer;

    populateEvents(fakeServer, 250);

    const result1 = await indexer.runOnce({ limit: 50, maxPages: 2 });
    expect(result1.pages).toBe(2);
    expect(result1.processed).toBe(100);
    expect(store.getEventsStored()).toBe(100);
    expect(store.getCursor()).toBe('cursor-100');

    const result2 = await indexer.runOnce({ limit: 50, maxPages: 2 });
    expect(result2.pages).toBe(2);
    expect(result2.processed).toBe(100);
    expect(store.getEventsStored()).toBe(200);
    expect(store.getCursor()).toBe('cursor-200');
  });

  it('stops when time budget is exceeded', async () => {
    const store = new InMemoryEventStore();
    const fakeServer = new FakeServer() as any;
    const indexer = new EventIndexer(store, undefined);
    (indexer as any).rpc = fakeServer;

    populateEvents(fakeServer, 250);

    const originalGetEvents = fakeServer.getEvents.bind(fakeServer);
    fakeServer.getEvents = async (opts: any) => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      return originalGetEvents(opts);
    };

    const result = await indexer.runOnce({ limit: 50, timeBudgetMs: 30 });
    expect(result.pages).toBe(1);
    expect(result.processed).toBe(50);
    expect(store.getEventsStored()).toBe(50);
    expect(store.getCursor()).toBe('cursor-50');
  });

  it('stops when time budget from INDEXER_MAX_RUN_MS environment variable is exceeded', async () => {
    process.env.INDEXER_MAX_RUN_MS = '30';
    try {
      const store = new InMemoryEventStore();
      const fakeServer = new FakeServer() as any;
      const indexer = new EventIndexer(store, undefined);
      (indexer as any).rpc = fakeServer;

      populateEvents(fakeServer, 250);

      const originalGetEvents = fakeServer.getEvents.bind(fakeServer);
      fakeServer.getEvents = async (opts: any) => {
        await new Promise((resolve) => setTimeout(resolve, 40));
        return originalGetEvents(opts);
      };

      const result = await indexer.runOnce({ limit: 50 });
      expect(result.pages).toBe(1);
      expect(result.processed).toBe(50);
      expect(store.getEventsStored()).toBe(50);
      expect(store.getCursor()).toBe('cursor-50');
    } finally {
      delete process.env.INDEXER_MAX_RUN_MS;
    }
  });

  it('persists cursor after each page so a failure keeps progress', async () => {
    const store = new InMemoryEventStore();
    const fakeServer = new FakeServer() as any;
    const indexer = new EventIndexer(store, undefined);
    (indexer as any).rpc = fakeServer;

    populateEvents(fakeServer, 150);

    let calls = 0;
    const originalGetEvents = fakeServer.getEvents.bind(fakeServer);
    fakeServer.getEvents = async (opts: any) => {
      calls++;
      if (calls === 2) {
        throw new Error('RPC transient drop');
      }
      return originalGetEvents(opts);
    };

    await expect(indexer.runOnce({ limit: 50 })).rejects.toThrow('RPC transient drop');
    expect(store.getCursor()).toBe('cursor-50');
    expect(store.getEventsStored()).toBe(50);
    expect(indexer.getState().lastError).toBe('RPC transient drop');

    // Resuming completes the remaining 100 events across 2 pages
    const resume = await indexer.runOnce({ limit: 50 });
    expect(resume.pages).toBe(2);
    expect(resume.processed).toBe(100);
    expect(store.getEventsStored()).toBe(150);
    expect(store.getCursor()).toBe('cursor-150');
  });

  it('resumes from the restored snapshot cursor after a restart', async () => {
    const sourceStore = new InMemoryEventStore();
    const fakeServer = new FakeServer() as any;
    const indexer = new EventIndexer(sourceStore, undefined);
    (indexer as any).rpc = fakeServer;

    populateEvents(fakeServer, 100);

    const first = await indexer.runOnce({ limit: 50, maxPages: 1 });
    expect(first.processed).toBe(50);
    expect(sourceStore.getCursor()).toBe('cursor-50');

    const snapshot = JSON.parse(JSON.stringify(sourceStore.exportState()));
    const restoredStore = new InMemoryEventStore();
    restoredStore.importState(snapshot);
    expect(restoredStore.getCursor()).toBe('cursor-50');
    expect(restoredStore.query({}).data).toEqual(sourceStore.query({}).data);

    const seenCursors: Array<string | undefined> = [];
    const originalGetEvents = fakeServer.getEvents.bind(fakeServer);
    fakeServer.getEvents = async (opts: any) => {
      seenCursors.push(opts.cursor);
      return originalGetEvents(opts);
    };

    const restartedIndexer = new EventIndexer(restoredStore, undefined);
    (restartedIndexer as any).rpc = fakeServer;
    const next = await restartedIndexer.runOnce({ limit: 50, maxPages: 1 });
    expect(seenCursors[0]).toBe('cursor-50');
    expect(next.processed).toBe(50);
    expect(restoredStore.getEventsStored()).toBe(100);
    expect(restoredStore.getCursor()).toBe('cursor-100');
  });

  it('drains across 3 pages in a single run', async () => {
    const store = new InMemoryEventStore();
    const fakeServer = new FakeServer() as any;
    const indexer = new EventIndexer(store, undefined);
    (indexer as any).rpc = fakeServer;

    populateEvents(fakeServer, 15);

    const result = await indexer.runOnce({ limit: 5 });
    expect(result.processed).toBe(15);
    expect(result.pages).toBe(3);
    expect(store.getEventsStored()).toBe(15);
  });

  it('can be constrained to single-page runs via maxPages: 1', async () => {
    const store = new InMemoryEventStore();
    const fakeServer = new FakeServer() as any;
    const indexer = new EventIndexer(store, undefined);
    (indexer as any).rpc = fakeServer;

    populateEvents(fakeServer, 15);

    const result1 = await indexer.runOnce({ limit: 5, maxPages: 1 });
    expect(result1.processed).toBe(5);
    expect(result1.pages).toBe(1);
    expect(store.getEventsStored()).toBe(5);

    const result2 = await indexer.runOnce({ limit: 5, maxPages: 1 });
    expect(result2.processed).toBe(5);
    expect(result2.pages).toBe(1);
    expect(store.getEventsStored()).toBe(10);

    const result3 = await indexer.runOnce({ limit: 5, maxPages: 1 });
    expect(result3.processed).toBe(5);
    expect(result3.pages).toBe(1);
    expect(store.getEventsStored()).toBe(15);
  });

  it('persists cursor only after successful append', async () => {
    const store = new InMemoryEventStore();
    const fakeServer = new FakeServer() as any;
    const indexer = new EventIndexer(store, undefined);
    (indexer as any).rpc = fakeServer;

    const symbol = xdr.ScVal.scvSymbol('created');
    const u64 = xdr.ScVal.scvU64(xdr.Uint64.fromString('1'));
    const address = xdr.ScVal.scvString('GTESTAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA');
    const amount = nativeToScVal(100n, { type: 'u128' });

    fakeServer.addEvent({
      id: 'event-1',
      ledger: 100,
      ledgerClosedAt: '2024-01-01T00:00:00Z',
      txHash: 'hash-1',
      topic: [symbol, u64, address, address],
      value: amount,
    });

    const originalAppend = store.append;
    let callCount = 0;
    store.append = function (events) {
      callCount++;
      if (callCount === 1) {
        throw new Error('Simulated failure');
      }
      return originalAppend.call(this, events);
    };

    await expect(indexer.runOnce()).rejects.toThrow('Simulated failure');
    expect(store.getCursor()).toBeNull();

    store.append = originalAppend;
    const result = await indexer.runOnce();
    expect(result.processed).toBe(1);
    expect(store.getCursor()).toBeDefined();
  });

  it('is idempotent on re-run', async () => {
    const store = new InMemoryEventStore();
    const fakeServer = new FakeServer() as any;
    const indexer = new EventIndexer(store, undefined);
    (indexer as any).rpc = fakeServer;

    const symbol = xdr.ScVal.scvSymbol('created');
    const u64 = xdr.ScVal.scvU64(xdr.Uint64.fromString('1'));
    const address = xdr.ScVal.scvString('GTESTAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA');
    const amount = nativeToScVal(100n, { type: 'u128' });

    fakeServer.addEvent({
      id: 'event-1',
      ledger: 100,
      ledgerClosedAt: '2024-01-01T00:00:00Z',
      txHash: 'hash-1',
      topic: [symbol, u64, address, address],
      value: amount,
    });

    await indexer.runOnce();
    expect(store.getEventsStored()).toBe(1);

    await indexer.runOnce();
    expect(store.getEventsStored()).toBe(1);
  });

  it('handles RPC errors with backoff and sets lastError', async () => {
    const store = new InMemoryEventStore();
    const fakeServer = new FakeServer() as any;
    const indexer = new EventIndexer(store, undefined);
    (indexer as any).rpc = fakeServer;

    fakeServer.getEvents = async () => {
      throw new Error('RPC error');
    };

    await expect(indexer.runOnce()).rejects.toThrow('RPC error');
    const state = indexer.getState();
    expect(state.lastError).toBe('RPC error');
  });

  it('preserves unknown topics', async () => {
    const store = new InMemoryEventStore();
    const fakeServer = new FakeServer() as any;
    const indexer = new EventIndexer(store, undefined);
    (indexer as any).rpc = fakeServer;

    const symbol = xdr.ScVal.scvSymbol('unknown_type');
    const value = xdr.ScVal.scvU32(42);

    fakeServer.addEvent({
      id: 'event-unknown',
      ledger: 100,
      ledgerClosedAt: '2024-01-01T00:00:00Z',
      txHash: 'hash-unknown',
      topic: [symbol],
      value,
    });

    const result = await indexer.runOnce();
    expect(result.processed).toBe(1);

    const events = store.query({});
    expect(events.data[0].event.type).toBe('Unknown');
  });

  describe('lagLedgers', () => {
    it('is 0 when the last processed ledger equals latestLedger', async () => {
      const store = new InMemoryEventStore();
      const fakeServer = new FakeServer() as any;
      const indexer = new EventIndexer(store, undefined);
      (indexer as any).rpc = fakeServer;

      const symbol = xdr.ScVal.scvSymbol('created');
      const u64 = xdr.ScVal.scvU64(xdr.Uint64.fromString('1'));
      const address = xdr.ScVal.scvString('GTESTAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA');
      const amount = nativeToScVal(100n, { type: 'u128' });

      // Event sits exactly at the chain head (ledger 100 == latestLedger 100).
      fakeServer.addEvent({
        id: 'event-head',
        ledger: 100,
        ledgerClosedAt: '2024-01-01T00:00:00Z',
        txHash: 'hash-head',
        topic: [symbol, u64, address, address],
        value: amount,
      });
      fakeServer.setLatestLedger(100);

      await indexer.runOnce();

      expect(indexer.getState().lagLedgers).toBe(0);
    });

    it('is positive and correct after a run that returns events below the chain head', async () => {
      const store = new InMemoryEventStore();
      const fakeServer = new FakeServer() as any;
      const indexer = new EventIndexer(store, undefined);
      (indexer as any).rpc = fakeServer;

      const symbol = xdr.ScVal.scvSymbol('created');
      const u64 = xdr.ScVal.scvU64(xdr.Uint64.fromString('1'));
      const address = xdr.ScVal.scvString('GTESTAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA');
      const amount = nativeToScVal(100n, { type: 'u128' });

      // Last event is at ledger 90; chain head is at 100 → lag = 10.
      fakeServer.addEvent({
        id: 'event-behind',
        ledger: 90,
        ledgerClosedAt: '2024-01-01T00:00:00Z',
        txHash: 'hash-behind',
        topic: [symbol, u64, address, address],
        value: amount,
      });
      fakeServer.setLatestLedger(100);

      await indexer.runOnce();

      expect(indexer.getState().lagLedgers).toBe(10);
    });

    it('never goes negative', async () => {
      const store = new InMemoryEventStore();
      const fakeServer = new FakeServer() as any;
      const indexer = new EventIndexer(store, undefined);
      (indexer as any).rpc = fakeServer;

      const symbol = xdr.ScVal.scvSymbol('created');
      const u64 = xdr.ScVal.scvU64(xdr.Uint64.fromString('1'));
      const address = xdr.ScVal.scvString('GTESTAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA');
      const amount = nativeToScVal(100n, { type: 'u128' });

      // Event ledger is ahead of reported latestLedger (edge case / clock skew).
      fakeServer.addEvent({
        id: 'event-ahead',
        ledger: 110,
        ledgerClosedAt: '2024-01-01T00:00:00Z',
        txHash: 'hash-ahead',
        topic: [symbol, u64, address, address],
        value: amount,
      });
      fakeServer.setLatestLedger(100);

      await indexer.runOnce();

      expect(indexer.getState().lagLedgers).toBeGreaterThanOrEqual(0);
    });

    it('reports correct lag with a stored cursor and no new events', async () => {
      const store = new InMemoryEventStore();
      const fakeServer = new FakeServer() as any;
      const indexer = new EventIndexer(store, undefined);
      (indexer as any).rpc = fakeServer;

      // Pre-seed a cursor so the first runOnce uses cursor-based pagination.
      store.setCursor('cursor-0');
      fakeServer.setLatestLedger(200);

      // No events in the response — the indexer is caught up.
      await indexer.runOnce();

      // lagLedgers should NOT equal the whole chain height (the old bug).
      // It should be 0 or at most a small number based on getStartLedger().
      const { lagLedgers } = indexer.getState();
      expect(lagLedgers).toBeGreaterThanOrEqual(0);
      // Specifically, it must NOT be 200 (the full latestLedger value).
      expect(lagLedgers).not.toBe(200);
    });
  });

  describe('latestLedger and lastIndexedLedger', () => {
    it('returns null for both latestLedger and lastIndexedLedger before any run', () => {
      const store = new InMemoryEventStore();
      const fakeServer = new FakeServer() as any;
      const indexer = new EventIndexer(store, undefined);
      (indexer as any).rpc = fakeServer;

      const state = indexer.getState();
      expect(state.latestLedger).toBeNull();
      expect(state.lastIndexedLedger).toBeNull();
    });

    it('reports latestLedger from RPC and lastIndexedLedger from highest event ledger after a run', async () => {
      const store = new InMemoryEventStore();
      const fakeServer = new FakeServer() as any;
      const indexer = new EventIndexer(store, undefined);
      (indexer as any).rpc = fakeServer;

      const symbol = xdr.ScVal.scvSymbol('created');
      const u64 = xdr.ScVal.scvU64(xdr.Uint64.fromString('1'));
      const address = xdr.ScVal.scvString('GTESTAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA');
      const amount = nativeToScVal(100n, { type: 'u128' });

      fakeServer.addEvent({
        id: 'event-1',
        ledger: 120,
        ledgerClosedAt: '2024-01-01T00:00:00Z',
        txHash: 'hash-1',
        topic: [symbol, u64, address, address],
        value: amount,
      });
      fakeServer.addEvent({
        id: 'event-2',
        ledger: 145,
        ledgerClosedAt: '2024-01-01T00:00:05Z',
        txHash: 'hash-2',
        topic: [symbol, u64, address, address],
        value: amount,
      });
      fakeServer.setLatestLedger(150);

      await indexer.runOnce();

      const state = indexer.getState();
      expect(state.latestLedger).toBe(150);
      expect(state.lastIndexedLedger).toBe(145);
      expect(state.lagLedgers).toBe(5);
    });
  });

  describe('INDEXER_START_LEDGER and getStartLedger', () => {
    afterEach(() => {
      delete process.env.INDEXER_START_LEDGER;
      delete process.env.INDEXER_RETENTION_LEDGERS;
    });

    it('returns 1 when latest ledger is unavailable', () => {
      delete process.env.INDEXER_START_LEDGER;
      const store = new InMemoryEventStore();
      const indexer = new EventIndexer(store, undefined);
      expect(indexer.getStartLedger()).toBe(1);
      expect(Number.isNaN(indexer.getStartLedger())).toBe(false);
    });

    it('returns 1 when empty string', () => {
      process.env.INDEXER_START_LEDGER = '';
      const store = new InMemoryEventStore();
      const indexer = new EventIndexer(store, undefined);
      expect(indexer.getStartLedger()).toBe(1);
      expect(Number.isNaN(indexer.getStartLedger())).toBe(false);
    });

    it('returns retention-based start ledger when unset and latestLedger is available', () => {
      delete process.env.INDEXER_START_LEDGER;
      const store = new InMemoryEventStore();
      const indexer = new EventIndexer(store, undefined);
      (indexer as any).latestLedger = 20000;
      expect(indexer.getStartLedger()).toBe(2820);
    });

    it('calls getLatestLedger before getEvents and sends the retention start ledger on the first run', async () => {
      delete process.env.INDEXER_START_LEDGER;
      delete process.env.INDEXER_RETENTION_LEDGERS;
      const store = new InMemoryEventStore();
      const indexer = new EventIndexer(store, undefined);
      const calls: string[] = [];
      let sentStartLedger: number | undefined;
      (indexer as any).rpc = {
        getLatestLedger: async () => {
          calls.push('latest');
          return { sequence: 20000 };
        },
        getEvents: async (options: any) => {
          calls.push('events');
          sentStartLedger = options.startLedger;
          return { events: [], cursor: '', latestLedger: 20000 };
        },
      };

      await indexer.runOnce();

      expect(calls).toEqual(['latest', 'events']);
      expect(sentStartLedger).toBe(2820);
    });

    it('uses INDEXER_RETENTION_LEDGERS for the first-run start ledger', () => {
      delete process.env.INDEXER_START_LEDGER;
      process.env.INDEXER_RETENTION_LEDGERS = '1000';
      const store = new InMemoryEventStore();
      const indexer = new EventIndexer(store, undefined);
      (indexer as any).latestLedger = 500;
      expect(indexer.getStartLedger()).toBe(1);
    });

    it('validates INDEXER_RETENTION_LEDGERS', () => {
      delete process.env.INDEXER_START_LEDGER;
      for (const value of ['0', '-1', '12.5', 'abc']) {
        process.env.INDEXER_RETENTION_LEDGERS = value;
        const store = new InMemoryEventStore();
        expect(() => new EventIndexer(store, undefined)).toThrow(/Invalid INDEXER_RETENTION_LEDGERS/);
      }
    });

    it('returns parsed non-negative integer when set to a valid integer', () => {
      process.env.INDEXER_START_LEDGER = '12345';
      const store = new InMemoryEventStore();
      const indexer = new EventIndexer(store, undefined);
      expect(indexer.getStartLedger()).toBe(12345);
    });

    it('allows 0 as a valid start ledger', () => {
      process.env.INDEXER_START_LEDGER = '0';
      const store = new InMemoryEventStore();
      const indexer = new EventIndexer(store, undefined);
      expect(indexer.getStartLedger()).toBe(0);
    });

    it('fails fast at startup in constructor with non-numeric value', () => {
      process.env.INDEXER_START_LEDGER = 'abc';
      const store = new InMemoryEventStore();
      expect(() => new EventIndexer(store, undefined)).toThrow(
        'Invalid INDEXER_START_LEDGER: "abc". Must be a non-negative integer.',
      );
    });

    it('throws with variable name for negative value', () => {
      process.env.INDEXER_START_LEDGER = '-1';
      const store = new InMemoryEventStore();
      expect(() => new EventIndexer(store, undefined)).toThrow(
        'Invalid INDEXER_START_LEDGER: "-1". Must be a non-negative integer.',
      );
    });

    it('throws with variable name for fractional value', () => {
      process.env.INDEXER_START_LEDGER = '12.5';
      const store = new InMemoryEventStore();
      expect(() => new EventIndexer(store, undefined)).toThrow(
        'Invalid INDEXER_START_LEDGER: "12.5". Must be a non-negative integer.',
      );
    });

    it('throws with variable name for whitespace string', () => {
      process.env.INDEXER_START_LEDGER = '   ';
      const store = new InMemoryEventStore();
      expect(() => new EventIndexer(store, undefined)).toThrow(
        'Invalid INDEXER_START_LEDGER: "   ". Must be a non-negative integer.',
      );
    });

    it('never returns NaN for getStartLedger', () => {
      const store = new InMemoryEventStore();
      const indexer = new EventIndexer(store, undefined);

      const testValues = ['', '0', '1', '100000'];
      for (const val of testValues) {
        process.env.INDEXER_START_LEDGER = val;
        const result = indexer.getStartLedger();
        expect(Number.isNaN(result)).toBe(false);
        expect(result).toBeGreaterThanOrEqual(0);
      }

      delete process.env.INDEXER_START_LEDGER;
      expect(Number.isNaN(indexer.getStartLedger())).toBe(false);

      const invalidValues = ['abc', '-5', '3.14', '   ', 'NaN', 'Infinity'];
      for (const val of invalidValues) {
        process.env.INDEXER_START_LEDGER = val;
        expect(() => indexer.getStartLedger()).toThrow(
          `Invalid INDEXER_START_LEDGER: "${val}". Must be a non-negative integer.`,
        );
      }
    });
  });

  describe('cursor recovery', () => {
    it('fixture describes the RPC out-of-range cursor error', () => {
      expect(cursorExpiredFixture.error.code).toBe(-32602);
      expect(cursorExpiredFixture.error.message).toMatch(/cursor/i);
      expect(cursorExpiredFixture.error.message).toMatch(/retention|expired|too old|out of range/i);
    });

    it('clears an expired cursor, restarts from startLedger, and keeps deduplicating events', async () => {
      const store = new InMemoryEventStore();
      const fakeServer = new FakeServer() as any;
      const indexer = new EventIndexer(store, undefined);
      (indexer as any).rpc = fakeServer;

      populateEvents(fakeServer, 3);
      await indexer.runOnce();
      expect(store.getEventsStored()).toBe(3);

      // Event already indexed plus one new event after recovery.
      populateEvents(fakeServer, 1, 3);
      fakeServer.setLatestLedger(20000);

      const calls: any[] = [];
      const originalGetEvents = fakeServer.getEvents.bind(fakeServer);
      let rejectCursorOnce = true;
      fakeServer.getEvents = async (opts: any) => {
        calls.push(opts);
        if (opts.cursor === 'stale-cursor' && rejectCursorOnce) {
          rejectCursorOnce = false;
          throw Object.assign(new Error(cursorExpiredFixture.error.message), {
            code: cursorExpiredFixture.error.code,
          });
        }
        return originalGetEvents(opts);
      };

      store.setCursor('stale-cursor');
      const result = await indexer.runOnce();

      expect(calls).toHaveLength(2);
      expect(calls[0].cursor).toBe('stale-cursor');
      expect(calls[0].startLedger).toBeUndefined();
      expect(calls[1].cursor).toBeUndefined();
      expect(calls[1].startLedger).toBe(20000 - 17280);

      expect(result.processed).toBe(4);
      expect(store.getCursor()).toBe('cursor-4');
      expect(store.getEventsStored()).toBe(4);
      const ids = store.query({ limit: 10 }).data.map((e) => e.id);
      expect(new Set(ids).size).toBe(4);
      expect(ids).toContain('event-3');

      const state = indexer.getState();
      expect(state.gapDetected).toBe(true);
      expect(state.lastError).toBeNull();
      expect(state.cursor).toBe('cursor-4');
    });

    it('leaves the cursor alone on network and 5xx errors', async () => {
      const store = new InMemoryEventStore();
      const fakeServer = new FakeServer() as any;
      const indexer = new EventIndexer(store, undefined);
      (indexer as any).rpc = fakeServer;

      store.setCursor('cursor-0');
      fakeServer.getEvents = async () => {
        throw Object.assign(new Error('RPC 503 Service Unavailable'), { code: -32000 });
      };

      await expect(indexer.runOnce()).rejects.toThrow('RPC 503 Service Unavailable');
      expect(store.getCursor()).toBe('cursor-0');

      const state = indexer.getState();
      expect(state.cursor).toBe('cursor-0');
      expect(state.gapDetected).toBe(false);
      expect(state.lastError).toBe('RPC 503 Service Unavailable');
    });
  });
});

describe('INDEXER_INTERVAL_MS and config validation', () => {
  const originalEnv = process.env.INDEXER_INTERVAL_MS;

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env.INDEXER_INTERVAL_MS;
    } else {
      process.env.INDEXER_INTERVAL_MS = originalEnv;
    }
  });

  it('defaults indexerIntervalMs to 0 when unset or empty', () => {
    delete process.env.INDEXER_INTERVAL_MS;
    let cfg!: typeof import('../src/config').config;
    jest.isolateModules(() => {
      cfg = require('../src/config').config;
    });
    expect(cfg.indexerIntervalMs).toBe(0);

    process.env.INDEXER_INTERVAL_MS = '';
    jest.isolateModules(() => {
      cfg = require('../src/config').config;
    });
    expect(cfg.indexerIntervalMs).toBe(0);
  });

  it('accepts 0 and positive integers for INDEXER_INTERVAL_MS', () => {
    process.env.INDEXER_INTERVAL_MS = '0';
    let cfg!: typeof import('../src/config').config;
    jest.isolateModules(() => {
      cfg = require('../src/config').config;
    });
    expect(cfg.indexerIntervalMs).toBe(0);

    process.env.INDEXER_INTERVAL_MS = '5000';
    jest.isolateModules(() => {
      cfg = require('../src/config').config;
    });
    expect(cfg.indexerIntervalMs).toBe(5000);
  });

  it('throws for non-numeric value with variable name in message', () => {
    process.env.INDEXER_INTERVAL_MS = 'abc';
    expect(() => {
      jest.isolateModules(() => {
        require('../src/config');
      });
    }).toThrow('Invalid INDEXER_INTERVAL_MS: "abc". Must be a non-negative integer.');
  });

  it('throws for negative value with variable name in message', () => {
    process.env.INDEXER_INTERVAL_MS = '-100';
    expect(() => {
      jest.isolateModules(() => {
        require('../src/config');
      });
    }).toThrow('Invalid INDEXER_INTERVAL_MS: "-100". Must be a non-negative integer.');
  });

  it('throws for fractional value with variable name in message', () => {
    process.env.INDEXER_INTERVAL_MS = '10.5';
    expect(() => {
      jest.isolateModules(() => {
        require('../src/config');
      });
    }).toThrow('Invalid INDEXER_INTERVAL_MS: "10.5". Must be a non-negative integer.');
  });

  it('throws for whitespace-only value with variable name in message', () => {
    process.env.INDEXER_INTERVAL_MS = '   ';
    expect(() => {
      jest.isolateModules(() => {
        require('../src/config');
      });
    }).toThrow('Invalid INDEXER_INTERVAL_MS: "   ". Must be a non-negative integer.');
  });
});

describe('parseNonNegativeInt helper', () => {
  it('returns fallback when raw is undefined or empty string', () => {
    expect(parseNonNegativeInt('VAR', undefined, 10)).toBe(10);
    expect(parseNonNegativeInt('VAR', '', 10)).toBe(10);
    expect(parseNonNegativeInt('VAR', undefined)).toBeUndefined();
    expect(parseNonNegativeInt('VAR', '')).toBeUndefined();
  });

  it('parses 0 and positive integers', () => {
    expect(parseNonNegativeInt('VAR', '0', 10)).toBe(0);
    expect(parseNonNegativeInt('VAR', '42', 10)).toBe(42);
    expect(parseNonNegativeInt('VAR', '  100  ', 10)).toBe(100);
  });

  it('throws for non-numeric, negative, fractional, or whitespace values', () => {
    expect(() => parseNonNegativeInt('TEST_VAR', 'abc')).toThrow('Invalid TEST_VAR: "abc". Must be a non-negative integer.');
    expect(() => parseNonNegativeInt('TEST_VAR', '-5')).toThrow('Invalid TEST_VAR: "-5". Must be a non-negative integer.');
    expect(() => parseNonNegativeInt('TEST_VAR', '3.14')).toThrow('Invalid TEST_VAR: "3.14". Must be a non-negative integer.');
    expect(() => parseNonNegativeInt('TEST_VAR', '   ')).toThrow('Invalid TEST_VAR: "   ". Must be a non-negative integer.');
  });
});

describe('InMemoryEventStore', () => {
  const makeEvent = (
    id: string,
    ledger: number,
    type: 'Created' | 'Deposit' | 'Paused' | 'Unknown' = 'Created',
    escrowId = 'escrow-1',
  ): IndexedEvent => {
    const base = {
      id,
      ledger,
      ledgerClosedAt: '2024-01-01T00:00:00Z',
      txHash: `tx-${id}`,
    };
    if (type === 'Created') {
      return {
        ...base,
        event: {
          type: 'Created',
          data: { escrowId, client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAKOVJA', freelancer: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAKROWR', total: '100' },
        },
      };
    }
    if (type === 'Deposit') {
      return {
        ...base,
        event: {
          type: 'Deposit',
          data: { escrowId, amount: '50' },
        },
      };
    }
    if (type === 'Paused') {
      return {
        ...base,
        event: {
          type: 'Paused',
          data: { paused: true },
        },
      };
    }
    return {
      ...base,
      event: {
        type: 'Unknown',
        data: { topics: [], value: '' },
      },
    };
  };

  it('orders out-of-order inserts newest-first with id tie-break', () => {
    const store = new InMemoryEventStore();
    store.append([
      makeEvent('e-2', 10),
      makeEvent('e-1', 10),
      makeEvent('e-3', 5),
      makeEvent('e-4', 20),
    ]);

    const { data } = store.query({});
    expect(data.map((e) => e.id)).toEqual(['e-4', 'e-2', 'e-1', 'e-3']);
  });

  it('filters by escrowId, type, and both using indexes', () => {
    const store = new InMemoryEventStore();
    store.append([
      makeEvent('e-1', 10, 'Created', 'esc-1'),
      makeEvent('e-2', 11, 'Deposit', 'esc-1'),
      makeEvent('e-3', 12, 'Created', 'esc-2'),
      makeEvent('e-4', 13, 'Paused'),
      makeEvent('e-5', 14, 'Unknown'),
    ]);

    expect(store.query({ escrowId: 'esc-1' }).data.map((e) => e.id)).toEqual(['e-2', 'e-1']);
    expect(store.query({ type: 'Created' }).data.map((e) => e.id)).toEqual(['e-3', 'e-1']);
    expect(store.query({ escrowId: 'esc-1', type: 'Deposit' }).data.map((e) => e.id)).toEqual([
      'e-2',
    ]);
    expect(store.query({ escrowId: 'nonexistent' }).data).toEqual([]);
  });

  it('paginates with cursor across unfiltered and filtered queries', () => {
    const store = new InMemoryEventStore();
    store.append([
      makeEvent('e-1', 1, 'Created', 'esc-1'),
      makeEvent('e-2', 2, 'Deposit', 'esc-1'),
      makeEvent('e-3', 3, 'Created', 'esc-2'),
      makeEvent('e-4', 4, 'Deposit', 'esc-1'),
      makeEvent('e-5', 5, 'Created', 'esc-1'),
    ]);

    const p1 = store.query({ limit: 2 });
    expect(p1.data.map((e) => e.id)).toEqual(['e-5', 'e-4']);
    expect(p1.nextCursor).toBe('e-4');

    const p2 = store.query({ limit: 2, cursor: p1.nextCursor });
    expect(p2.data.map((e) => e.id)).toEqual(['e-3', 'e-2']);
    expect(p2.nextCursor).toBe('e-2');

    const p3 = store.query({ limit: 2, cursor: p2.nextCursor });
    expect(p3.data.map((e) => e.id)).toEqual(['e-1']);
    expect(p3.nextCursor).toBe('e-1');

    const p4 = store.query({ limit: 2, cursor: p3.nextCursor });
    expect(p4.data).toEqual([]);
    expect(p4.nextCursor).toBeUndefined();

    // Filtered cursor pagination
    const f1 = store.query({ escrowId: 'esc-1', limit: 2 });
    expect(f1.data.map((e) => e.id)).toEqual(['e-5', 'e-4']);
    const f2 = store.query({ escrowId: 'esc-1', limit: 2, cursor: f1.nextCursor });
    expect(f2.data.map((e) => e.id)).toEqual(['e-2', 'e-1']);

    // Unknown cursor throws 400 invalid_cursor
    expect(() => store.query({ limit: 2, cursor: 'does-not-exist' })).toThrow(HttpError);
    try {
      store.query({ limit: 2, cursor: 'does-not-exist' });
      fail('expected HttpError');
    } catch (err: any) {
      expect(err).toBeInstanceOf(HttpError);
      expect(err.status).toBe(400);
      expect(err.code).toBe('invalid_cursor');
    }

    // Cursor not in filtered set throws 400 invalid_cursor
    expect(() => store.query({ escrowId: 'esc-1', limit: 2, cursor: 'e-3' })).toThrow(HttpError);
    try {
      store.query({ escrowId: 'esc-1', limit: 2, cursor: 'e-3' });
      fail('expected HttpError');
    } catch (err: any) {
      expect(err).toBeInstanceOf(HttpError);
      expect(err.status).toBe(400);
      expect(err.code).toBe('invalid_cursor');
    }
  });

  it('evicts oldest events beyond MAX_EVENTS from all indexes', () => {
    const store = new InMemoryEventStore();
    const batch: IndexedEvent[] = [];
    for (let i = 0; i < 10_005; i++) {
      batch.push(makeEvent(`e-${String(i).padStart(5, '0')}`, i, 'Created', i < 5 ? 'old-esc' : 'new-esc'));
    }
    store.append(batch);

    expect(store.getEventsStored()).toBe(10_000);
    expect(store.evictedCount).toBe(5);
    expect(store.oldestLedger).toBe(5);
    expect(store.query({ escrowId: 'old-esc' }).data).toEqual([]);
    const newest = store.query({ limit: 1 });
    expect(newest.data[0].id).toBe('e-10004');
  });

  it('round-trips cursor, events, indexes, and exact bigint amounts through JSON', () => {
    const BIG_AMOUNT = '340282366920938463463374607431768211455';
    const store = new InMemoryEventStore();
    store.append([
      {
        id: 'e-1',
        ledger: 10,
        ledgerClosedAt: '2024-01-01T00:00:00Z',
        txHash: 'tx-1',
        event: {
          type: 'Created',
          data: { escrowId: 'esc-1', client: 'C', freelancer: 'F', total: BIG_AMOUNT },
        },
      },
      {
        id: 'e-2',
        ledger: 11,
        ledgerClosedAt: '2024-01-01T00:00:00Z',
        txHash: 'tx-2',
        event: {
          type: 'Deposit',
          data: { escrowId: 'esc-1', amount: BIG_AMOUNT },
        },
      },
      {
        id: 'e-3',
        ledger: 12,
        ledgerClosedAt: '2024-01-01T00:00:00Z',
        txHash: 'tx-3',
        event: {
          type: 'Paused',
          data: { paused: true },
        },
      },
    ]);
    store.setCursor('cursor-42');

    const snapshot = JSON.parse(JSON.stringify(store.exportState()));
    const restored = new InMemoryEventStore();
    restored.importState(snapshot);

    expect(restored.getCursor()).toBe('cursor-42');
    expect(restored.getEventsStored()).toBe(3);
    expect(restored.query({}).data).toEqual(store.query({}).data);
    expect(restored.query({ escrowId: 'esc-1' }).data).toEqual(store.query({ escrowId: 'esc-1' }).data);
    expect(restored.query({ type: 'Deposit' }).data).toEqual(store.query({ type: 'Deposit' }).data);
    expect(restored.query({ escrowId: 'esc-1', type: 'Deposit' }).data).toEqual(
      store.query({ escrowId: 'esc-1', type: 'Deposit' }).data,
    );

    const deposit = restored.query({ type: 'Deposit' }).data[0];
    expect(deposit.event).toEqual({
      type: 'Deposit',
      data: { escrowId: 'esc-1', amount: BIG_AMOUNT },
    });

    const firstPage = restored.query({ limit: 1 });
    expect(firstPage.data.map((e) => e.id)).toEqual(['e-3']);
    const secondPage = restored.query({ limit: 1, cursor: firstPage.nextCursor });
    expect(secondPage.data.map((e) => e.id)).toEqual(['e-2']);

    const filteredFirst = restored.query({ escrowId: 'esc-1', limit: 1 });
    const filteredSecond = restored.query({
      escrowId: 'esc-1',
      limit: 1,
      cursor: filteredFirst.nextCursor,
    });
    expect(filteredSecond.data.map((e) => e.id)).toEqual(['e-1']);
  });

  it('rejects malformed events during importState without changing existing state', () => {
    const store = new InMemoryEventStore();
    store.append([makeEvent('e-1', 1, 'Created', 'esc-1')]);

    expect(() =>
      store.importState({
        cursor: null,
        events: [
          {
            id: 'bad',
            ledger: 1,
            ledgerClosedAt: '2024-01-01T00:00:00Z',
            txHash: 'tx-bad',
            event: { type: 'Deposit', data: { escrowId: 'esc-1', amount: 123 } },
          } as any,
        ],
      }),
    ).toThrow(/Invalid event store state/);

    expect(store.getEventsStored()).toBe(1);
    expect(store.query({}).data.map((e) => e.id)).toEqual(['e-1']);
  });

  it('keeps only the newest maxEvents when configured via constructor option', () => {
    const store = new InMemoryEventStore({ maxEvents: 3 });
    expect(store.evictedCount).toBe(0);
    expect(store.oldestLedger).toBeNull();

    store.append([
      makeEvent('e-1', 10, 'Created', 'esc-1'),
      makeEvent('e-2', 20, 'Deposit', 'esc-1'),
      makeEvent('e-3', 30, 'Created', 'esc-2'),
      makeEvent('e-4', 40, 'Deposit', 'esc-2'),
      makeEvent('e-5', 50, 'Paused'),
    ]);

    expect(store.getEventsStored()).toBe(3);
    expect(store.evictedCount).toBe(2);
    expect(store.oldestLedger).toBe(30);
    expect(store.query({}).data.map((e) => e.id)).toEqual(['e-5', 'e-4', 'e-3']);

    // Escrow and type indexes stay consistent after eviction
    expect(store.query({ escrowId: 'esc-1' }).data).toEqual([]);
    expect(store.query({ escrowId: 'esc-2' }).data.map((e) => e.id)).toEqual(['e-4', 'e-3']);
    expect(store.query({ type: 'Created' }).data.map((e) => e.id)).toEqual(['e-3']);
    expect(store.query({ type: 'Deposit' }).data.map((e) => e.id)).toEqual(['e-4']);
    expect(store.query({ type: 'Paused' }).data.map((e) => e.id)).toEqual(['e-5']);
    expect(() => store.query({ cursor: 'e-1' })).toThrow(HttpError);
  });

  it('rejects invalid maxEvents constructor option', () => {
    expect(() => new InMemoryEventStore({ maxEvents: 0 })).toThrow('Invalid maxEvents');
    expect(() => new InMemoryEventStore({ maxEvents: -5 })).toThrow('Invalid maxEvents');
    expect(() => new InMemoryEventStore({ maxEvents: 1.5 })).toThrow('Invalid maxEvents');
  });

  describe('INDEXER_MAX_EVENTS environment variable', () => {
    const originalEnv = process.env.INDEXER_MAX_EVENTS;

    afterEach(() => {
      if (originalEnv === undefined) {
        delete process.env.INDEXER_MAX_EVENTS;
      } else {
        process.env.INDEXER_MAX_EVENTS = originalEnv;
      }
    });

    it('defaults to 10000 when unset or empty', () => {
      delete process.env.INDEXER_MAX_EVENTS;
      let cfg!: typeof import('../src/config').config;
      jest.isolateModules(() => {
        cfg = require('../src/config').config;
      });
      expect(cfg.indexerMaxEvents).toBe(10_000);
    });

    it('sets the default limit for InMemoryEventStore', () => {
      process.env.INDEXER_MAX_EVENTS = '2';
      let StoreClass!: typeof import('../src/indexer/store').InMemoryEventStore;
      jest.isolateModules(() => {
        StoreClass = require('../src/indexer/store').InMemoryEventStore;
      });
      const store = new StoreClass();
      store.append([
        makeEvent('e-1', 1, 'Created', 'esc-1'),
        makeEvent('e-2', 2, 'Deposit', 'esc-1'),
        makeEvent('e-3', 3, 'Created', 'esc-2'),
      ]);
      expect(store.getEventsStored()).toBe(2);
      expect(store.evictedCount).toBe(1);
      expect(store.oldestLedger).toBe(2);
      expect(store.query({}).data.map((e) => e.id)).toEqual(['e-3', 'e-2']);
    });

    it('fails fast for invalid INDEXER_MAX_EVENTS values', () => {
      for (const bad of ['abc', '0', '-10', '3.5', '   ']) {
        process.env.INDEXER_MAX_EVENTS = bad;
        expect(() => {
          jest.isolateModules(() => {
            require('../src/config');
          });
        }).toThrow(`Invalid INDEXER_MAX_EVENTS: "${bad}"`);
      }
    });
  });

  it('escrowIdOf extracts escrowId only for escrow-scoped events', () => {
    expect(escrowIdOf(makeEvent('1', 1, 'Created', 'esc-9').event)).toBe('esc-9');
    expect(escrowIdOf(makeEvent('2', 1, 'Deposit', 'esc-9').event)).toBe('esc-9');
    expect(escrowIdOf(makeEvent('3', 1, 'Paused').event)).toBeUndefined();
    expect(escrowIdOf(makeEvent('4', 1, 'Unknown').event)).toBeUndefined();
  });

  it('rejects unknown cursor and cursor not in filtered set with 400 invalid_cursor', () => {
    const store = new InMemoryEventStore();
    store.append([
      makeEvent('e-1', 1, 'Created', 'esc-1'),
      makeEvent('e-2', 2, 'Deposit', 'esc-1'),
      makeEvent('e-3', 3, 'Created', 'esc-2'),
    ]);

    expect(() => store.query({ cursor: 'unknown-id' })).toThrow(HttpError);
    try {
      store.query({ cursor: 'unknown-id' });
      fail('expected HttpError');
    } catch (err: any) {
      expect(err).toBeInstanceOf(HttpError);
      expect(err.status).toBe(400);
      expect(err.code).toBe('invalid_cursor');
    }

    // e-3 belongs to esc-2, not esc-1
    expect(() => store.query({ escrowId: 'esc-1', cursor: 'e-3' })).toThrow(HttpError);
    try {
      store.query({ escrowId: 'esc-1', cursor: 'e-3' });
      fail('expected HttpError');
    } catch (err: any) {
      expect(err).toBeInstanceOf(HttpError);
      expect(err.status).toBe(400);
      expect(err.code).toBe('invalid_cursor');
    }

    // e-1 is Created, not Deposit
    expect(() => store.query({ type: 'Deposit', cursor: 'e-1' })).toThrow(HttpError);
    try {
      store.query({ type: 'Deposit', cursor: 'e-1' });
      fail('expected HttpError');
    } catch (err: any) {
      expect(err).toBeInstanceOf(HttpError);
      expect(err.status).toBe(400);
      expect(err.code).toBe('invalid_cursor');
    }
  });

  it('rejects invalid event type with 400 invalid_type', () => {
    const store = new InMemoryEventStore();
    store.append([makeEvent('e-1', 1, 'Created', 'esc-1')]);

    expect(() => store.query({ type: 'NonExistentType' })).toThrow(HttpError);
    try {
      store.query({ type: 'NonExistentType' });
      fail('expected HttpError');
    } catch (err: any) {
      expect(err).toBeInstanceOf(HttpError);
      expect(err.status).toBe(400);
      expect(err.code).toBe('invalid_type');
    }
  });

  it('filters by fromLedger and toLedger inclusively, newest first, using binary search bounds', () => {
    const store = new InMemoryEventStore();
    store.append([
      makeEvent('e-1', 100, 'Created', 'esc-1'),
      makeEvent('e-2', 105, 'Deposit', 'esc-1'),
      makeEvent('e-3', 105, 'Created', 'esc-2'),
      makeEvent('e-4', 110, 'Deposit', 'esc-2'),
      makeEvent('e-5', 120, 'Paused'),
    ]);

    expect(store.query({ fromLedger: 105, toLedger: 110 }).data.map((e) => e.id)).toEqual([
      'e-4',
      'e-3',
      'e-2',
    ]);
    expect(store.query({ fromLedger: 105, toLedger: 105 }).data.map((e) => e.id)).toEqual([
      'e-3',
      'e-2',
    ]);
    expect(store.query({ fromLedger: 110 }).data.map((e) => e.id)).toEqual(['e-5', 'e-4']);
    expect(store.query({ toLedger: 105 }).data.map((e) => e.id)).toEqual(['e-3', 'e-2', 'e-1']);
    expect(store.query({ fromLedger: 200, toLedger: 300 }).data).toEqual([]);
    expect(store.query({ fromLedger: 0, toLedger: 50 }).data).toEqual([]);
  });

  it('filters by txHash using the txHash index and normalizes case', () => {
    const txA = 'a'.repeat(64);
    const txB = 'b'.repeat(64);
    const txMissing = 'f'.repeat(64);
    const store = new InMemoryEventStore();
    store.append([
      { ...makeEvent('e-1', 100, 'Created', 'esc-1'), txHash: txA },
      { ...makeEvent('e-2', 100, 'Deposit', 'esc-1'), txHash: txA.toUpperCase() },
      { ...makeEvent('e-3', 101, 'Created', 'esc-2'), txHash: txB },
    ]);

    expect(store.query({ txHash: txA }).data.map((e) => e.id)).toEqual(['e-2', 'e-1']);
    expect(store.query({ txHash: txA.toUpperCase() }).data.map((e) => e.id)).toEqual(['e-2', 'e-1']);
    expect(store.query({ txHash: txB }).data.map((e) => e.id)).toEqual(['e-3']);
    expect(store.query({ txHash: txMissing }).data).toEqual([]);
  });

  it('combines fromLedger, toLedger, txHash, escrowId, type and cursor pagination', () => {
    const txA = '1'.repeat(64);
    const txB = '2'.repeat(64);
    const store = new InMemoryEventStore();
    store.append([
      { ...makeEvent('e-1', 10, 'Created', 'esc-1'), txHash: txA },
      { ...makeEvent('e-2', 20, 'Deposit', 'esc-1'), txHash: txA },
      { ...makeEvent('e-3', 25, 'Deposit', 'esc-2'), txHash: txB },
      { ...makeEvent('e-4', 30, 'Deposit', 'esc-1'), txHash: txA },
      { ...makeEvent('e-5', 40, 'Deposit', 'esc-1'), txHash: txB },
      { ...makeEvent('e-6', 50, 'Created', 'esc-1'), txHash: txA },
    ]);

    const p1 = store.query({
      escrowId: 'esc-1',
      type: 'Deposit',
      fromLedger: 15,
      toLedger: 45,
      limit: 2,
    });
    expect(p1.data.map((e) => e.id)).toEqual(['e-5', 'e-4']);
    expect(p1.nextCursor).toBe('e-4');

    const p2 = store.query({
      escrowId: 'esc-1',
      type: 'Deposit',
      fromLedger: 15,
      toLedger: 45,
      limit: 2,
      cursor: p1.nextCursor,
    });
    expect(p2.data.map((e) => e.id)).toEqual(['e-2']);
    expect(p2.nextCursor).toBe('e-2');

    const p3 = store.query({
      escrowId: 'esc-1',
      type: 'Deposit',
      fromLedger: 15,
      toLedger: 45,
      limit: 2,
      cursor: p2.nextCursor,
    });
    expect(p3.data).toEqual([]);
    expect(p3.nextCursor).toBeUndefined();

    // Combine txHash with ledger range and type
    expect(
      store.query({ txHash: txA, type: 'Deposit', fromLedger: 20, toLedger: 30 }).data.map((e) => e.id),
    ).toEqual(['e-4', 'e-2']);

    // Cursor outside ledger range throws 400 invalid_cursor
    try {
      store.query({ fromLedger: 20, toLedger: 35, cursor: 'e-1' });
      fail('expected HttpError');
    } catch (err: any) {
      expect(err).toBeInstanceOf(HttpError);
      expect(err.status).toBe(400);
      expect(err.code).toBe('invalid_cursor');
    }

    // Cursor belonging to another txHash throws 400 invalid_cursor
    try {
      store.query({ txHash: txA, cursor: 'e-3' });
      fail('expected HttpError');
    } catch (err: any) {
      expect(err).toBeInstanceOf(HttpError);
      expect(err.status).toBe(400);
      expect(err.code).toBe('invalid_cursor');
    }
  });

  it('evicts old txHash entries and restores txHash index on importState', () => {
    const txOld = 'a'.repeat(64);
    const txNew = 'b'.repeat(64);
    const store = new InMemoryEventStore({ maxEvents: 2 });
    store.append([
      { ...makeEvent('e-1', 10, 'Created', 'esc-1'), txHash: txOld },
      { ...makeEvent('e-2', 20, 'Deposit', 'esc-1'), txHash: txNew },
      { ...makeEvent('e-3', 30, 'Deposit', 'esc-1'), txHash: txNew },
    ]);

    expect(store.query({ txHash: txOld }).data).toEqual([]);
    expect(store.query({ txHash: txNew }).data.map((e) => e.id)).toEqual(['e-3', 'e-2']);

    const snapshot = JSON.parse(JSON.stringify(store.exportState()));
    const restored = new InMemoryEventStore({ maxEvents: 2 });
    restored.importState(snapshot);
    expect(restored.query({ txHash: txNew }).data.map((e) => e.id)).toEqual(['e-3', 'e-2']);
  });

  it('rejects malformed fromLedger, toLedger, inverted ranges, and invalid txHash with 400 invalid_query', () => {
    const store = new InMemoryEventStore();

    const badFilters = [
      { fromLedger: -1 },
      { fromLedger: 1.5 },
      { fromLedger: Number.NaN },
      { toLedger: -10 },
      { toLedger: 2.5 },
      { fromLedger: 20, toLedger: 10 },
      { txHash: 'short' },
      { txHash: 'z'.repeat(64) },
      { txHash: 'a'.repeat(63) },
      { txHash: 'a'.repeat(65) },
    ];

    for (const filter of badFilters) {
      try {
        store.query(filter);
        fail(`expected HttpError for ${JSON.stringify(filter)}`);
      } catch (err: any) {
        expect(err).toBeInstanceOf(HttpError);
        expect(err.status).toBe(400);
        expect(err.code).toBe('invalid_query');
      }
    }
  });
});

describe('parseChainEventsQuery', () => {
  it('parses valid query parameters and normalizes txHash to lowercase', () => {
    const upperHash = 'A'.repeat(64);
    expect(
      parseChainEventsQuery({
        escrowId: '42',
        type: 'Deposit',
        fromLedger: '100',
        toLedger: '200',
        txHash: upperHash,
        limit: '25',
        cursor: 'ev-9',
      }),
    ).toEqual({
      escrowId: '42',
      type: 'Deposit',
      fromLedger: 100,
      toLedger: 200,
      txHash: 'a'.repeat(64),
      limit: 25,
      cursor: 'ev-9',
    });
  });

  it('rejects malformed fromLedger, toLedger, inverted range, and txHash with 400 invalid_query', () => {
    const badQueries: Array<Record<string, unknown>> = [
      { fromLedger: '' },
      { fromLedger: '-1' },
      { fromLedger: '12.5' },
      { fromLedger: 'abc' },
      { fromLedger: ['10', '20'] },
      { fromLedger: '999999999999999999999' },
      { toLedger: '' },
      { toLedger: '-5' },
      { toLedger: '1e3' },
      { toLedger: ['10', '20'] },
      { fromLedger: '200', toLedger: '100' },
      { txHash: '' },
      { txHash: 'abc' },
      { txHash: 'g'.repeat(64) },
      { txHash: 'a'.repeat(63) },
      { txHash: 'a'.repeat(65) },
      { txHash: ['a'.repeat(64), 'b'.repeat(64)] },
    ];

    for (const q of badQueries) {
      try {
        parseChainEventsQuery(q);
        fail(`expected HttpError for ${JSON.stringify(q)}`);
      } catch (err: any) {
        expect(err).toBeInstanceOf(HttpError);
        expect(err.status).toBe(400);
        expect(err.code).toBe('invalid_query');
      }
    }
  });
});

describe('GET /chain/events validation', () => {
  it('rejects unknown cursor with 400 invalid_cursor', async () => {
    const store = new InMemoryEventStore();
    const indexer = new EventIndexer(store);
    const app = createApp({ eventStore: store, eventIndexer: indexer });

    const res = await request(app).get('/api/v1/chain/events?cursor=bad-cursor');
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_cursor');
  });

  it('rejects unknown event type with 400 invalid_type', async () => {
    const store = new InMemoryEventStore();
    const indexer = new EventIndexer(store);
    const app = createApp({ eventStore: store, eventIndexer: indexer });

    const res = await request(app).get('/api/v1/chain/events?type=InvalidType');
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_type');
  });

  it('validates valid type and cursor continue to paginate', async () => {
    const store = new InMemoryEventStore();
    const indexer = new EventIndexer(store);
    const app = createApp({ eventStore: store, eventIndexer: indexer });

    const symbol = xdr.ScVal.scvSymbol('created');
    const u64 = xdr.ScVal.scvU64(xdr.Uint64.fromString('1'));
    const address = xdr.ScVal.scvString('GTESTAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA');
    const amount = nativeToScVal(100n, { type: 'u128' });

    store.append([
      {
        id: 'ev-1',
        ledger: 10,
        ledgerClosedAt: '2024-01-01T00:00:00Z',
        txHash: 'hash-1',
        event: {
          type: 'Created',
          data: { escrowId: '1', client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGR5QI', freelancer: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGTVYY', total: '100' },
        },
      },
      {
        id: 'ev-2',
        ledger: 11,
        ledgerClosedAt: '2024-01-01T00:00:00Z',
        txHash: 'hash-2',
        event: {
          type: 'Deposit',
          data: { escrowId: '1', amount: '50' },
        },
      },
    ]);

    const resValidType = await request(app).get('/api/v1/chain/events?type=Created');
    expect(resValidType.status).toBe(200);
    expect(resValidType.body.data).toHaveLength(1);
    expect(resValidType.body.data[0].id).toBe('ev-1');

    const resValidCursor = await request(app).get('/api/v1/chain/events?cursor=ev-2');
    expect(resValidCursor.status).toBe(200);
    expect(resValidCursor.body.data).toHaveLength(1);
    expect(resValidCursor.body.data[0].id).toBe('ev-1');
  });

  it('rejects malformed fromLedger, toLedger, inverted range, and txHash with 400 invalid_query', async () => {
    const store = new InMemoryEventStore();
    const indexer = new EventIndexer(store);
    const app = createApp({ eventStore: store, eventIndexer: indexer });

    for (const qs of [
      'fromLedger=-1',
      'fromLedger=abc',
      'toLedger=12.5',
      'fromLedger=200&toLedger=100',
      'txHash=not-a-hash',
      `txHash=${'g'.repeat(64)}`,
    ]) {
      const res = await request(app).get(`/api/v1/chain/events?${qs}`);
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('invalid_query');
    }
  });
});

describe('Event-driven parity checks on indexed chain events', () => {
  const TOKEN = 'CDEMOTOKENAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

  class SpyChainReader implements ChainReader {
    public escrows = new Map<string, OnChainEscrow>();
    public calls: string[] = [];
    public fail = false;
    public delayMs = 0;
    public active = 0;
    public maxActive = 0;

    async getContract(escrowId: string): Promise<ChainReaderResult | null> {
      this.calls.push(escrowId);
      this.active++;
      this.maxActive = Math.max(this.maxActive, this.active);
      try {
        if (this.delayMs > 0) {
          await new Promise((r) => setTimeout(r, this.delayMs));
        }
        if (this.fail) {
          throw new ChainUnavailableError('RPC down');
        }
        const contract = this.escrows.get(escrowId);
        if (!contract) return null;
        return { contract: JSON.parse(JSON.stringify(contract)), latestLedger: 500 };
      } finally {
        this.active--;
      }
    }
  }

  function addDepositEvent(server: FakeServer, id: string, escrowId: string, ledger: number) {
    server.addEvent({
      id,
      ledger,
      ledgerClosedAt: '2024-01-01T00:00:00Z',
      txHash: `tx-${id}`,
      topic: [xdr.ScVal.scvSymbol('deposit'), xdr.ScVal.scvU64(xdr.Uint64.fromString(escrowId))],
      value: nativeToScVal(100n, { type: 'u128' }),
    });
  }

  function addReleaseEvent(server: FakeServer, id: string, escrowId: string, ledger: number) {
    server.addEvent({
      id,
      ledger,
      ledgerClosedAt: '2024-01-01T00:00:00Z',
      txHash: `tx-${id}`,
      topic: [xdr.ScVal.scvSymbol('release'), xdr.ScVal.scvU64(xdr.Uint64.fromString(escrowId))],
      value: xdr.ScVal.scvVec([xdr.ScVal.scvU32(0), nativeToScVal(100n, { type: 'u128' })]),
    });
  }

  it('triggers one parity check and emits contract.drift_detected for a Deposit event on a linked escrow after runOnce returns', async () => {
    const store = new EscrowStore();
    const chainReader = new SpyChainReader();
    const eventStore = new InMemoryEventStore();
    const fakeServer = new FakeServer();
    const indexer = new EventIndexer(eventStore, undefined);
    (indexer as any).rpc = fakeServer;

    const c = store.create({ client: 'GA', freelancer: 'GB', token: TOKEN, milestones: [{ amount: 100 }] });
    chainReader.escrows.set('101', {
      client: 'GA',
      freelancer: 'GB',
      token: TOKEN,
      totalAmount: '100',
      fundedAmount: '0',
      releasedAmount: '0',
      status: 'Created',
      milestones: [{ index: 0, amount: '100', released: false }],
      reputationIssued: false,
    });
    await store.linkEscrow(c.id, '101', chainReader);
    chainReader.calls = [];

    // Simulate on-chain deposit creating drift relative to API
    chainReader.escrows.get('101')!.fundedAmount = '100';
    chainReader.escrows.get('101')!.status = 'Funded';

    const driftEvents: Array<Record<string, unknown>> = [];
    store.events.on((ev) => {
      if (ev.eventType === 'contract.drift_detected') driftEvents.push(ev.data);
    });

    createApp({ store, chainReader }, eventStore, indexer);

    addDepositEvent(fakeServer, 'dep-1', '101', 101);
    const result = await indexer.runOnce();
    expect(result.processed).toBe(1);
    // Parity check runs asynchronously after runOnce returns
    expect(chainReader.calls).toHaveLength(0);

    await new Promise((r) => setTimeout(r, 50));

    expect(chainReader.calls).toEqual(['101']);
    expect(store.get(c.id).chain?.status).toBe('drift');
    expect(driftEvents).toHaveLength(1);
    expect(driftEvents[0].contractId).toBe(c.id);
    expect(driftEvents[0].escrowId).toBe('101');
  });

  it('debounces multiple events for the same escrow in one run into a single parity check', async () => {
    const store = new EscrowStore();
    const chainReader = new SpyChainReader();
    const eventStore = new InMemoryEventStore();
    const fakeServer = new FakeServer();
    const indexer = new EventIndexer(eventStore, undefined);
    (indexer as any).rpc = fakeServer;

    const c = store.create({ client: 'GA', freelancer: 'GB', token: TOKEN, milestones: [{ amount: 100 }] });
    chainReader.escrows.set('202', {
      client: 'GA',
      freelancer: 'GB',
      token: TOKEN,
      totalAmount: '100',
      fundedAmount: '0',
      releasedAmount: '0',
      status: 'Created',
      milestones: [{ index: 0, amount: '100', released: false }],
      reputationIssued: false,
    });
    await store.linkEscrow(c.id, '202', chainReader);
    chainReader.calls = [];

    createApp({ store, chainReader }, eventStore, indexer);

    addDepositEvent(fakeServer, 'ev-1', '202', 201);
    addReleaseEvent(fakeServer, 'ev-2', '202', 202);
    addDepositEvent(fakeServer, 'ev-3', '202', 203);

    const result = await indexer.runOnce();
    expect(result.processed).toBe(3);

    await new Promise((r) => setTimeout(r, 50));

    expect(chainReader.calls).toEqual(['202']);
  });

  it('ignores events for unlinked escrows', async () => {
    const store = new EscrowStore();
    const chainReader = new SpyChainReader();
    const eventStore = new InMemoryEventStore();
    const fakeServer = new FakeServer();
    const indexer = new EventIndexer(eventStore, undefined);
    (indexer as any).rpc = fakeServer;

    createApp({ store, chainReader }, eventStore, indexer);

    addDepositEvent(fakeServer, 'unlinked-1', '999', 301);
    const result = await indexer.runOnce();
    expect(result.processed).toBe(1);

    await new Promise((r) => setTimeout(r, 50));

    expect(chainReader.calls).toHaveLength(0);
  });

  it('counts chain reader failures and does not break indexing', async () => {
    const store = new EscrowStore();
    const chainReader = new SpyChainReader();
    const eventStore = new InMemoryEventStore();
    const fakeServer = new FakeServer();
    const indexer = new EventIndexer(eventStore, undefined);
    (indexer as any).rpc = fakeServer;
    const registry = createRegistry();

    const c = store.create({ client: 'GA', freelancer: 'GB', token: TOKEN, milestones: [{ amount: 100 }] });
    chainReader.escrows.set('303', {
      client: 'GA',
      freelancer: 'GB',
      token: TOKEN,
      totalAmount: '100',
      fundedAmount: '0',
      releasedAmount: '0',
      status: 'Created',
      milestones: [{ index: 0, amount: '100', released: false }],
      reputationIssued: false,
    });
    await store.linkEscrow(c.id, '303', chainReader);
    chainReader.calls = [];
    chainReader.fail = true;

    createApp({ store, chainReader, registry }, eventStore, indexer);

    addDepositEvent(fakeServer, 'fail-1', '303', 401);
    const result = await indexer.runOnce();
    expect(result.processed).toBe(1);
    expect(eventStore.getEventsStored()).toBe(1);

    await new Promise((r) => setTimeout(r, 50));

    expect(chainReader.calls).toEqual(['303']);
    expect(registry.exposition()).toContain('escrow_event_parity_checks_total{result="error"} 1');
  });

  it('caps parity check concurrency across multiple linked escrows', async () => {
    const prevConcurrency = process.env.PARITY_EVENT_CONCURRENCY;
    process.env.PARITY_EVENT_CONCURRENCY = '2';
    try {
      const store = new EscrowStore();
      const chainReader = new SpyChainReader();
      const eventStore = new InMemoryEventStore();
      const fakeServer = new FakeServer();
      const indexer = new EventIndexer(eventStore, undefined);
      (indexer as any).rpc = fakeServer;

      for (let i = 1; i <= 5; i++) {
        const escrowId = String(500 + i);
        const c = store.create({ client: 'GA', freelancer: 'GB', token: TOKEN, milestones: [{ amount: 100 }] });
        chainReader.escrows.set(escrowId, {
          client: 'GA',
          freelancer: 'GB',
          token: TOKEN,
          totalAmount: '100',
          fundedAmount: '0',
          releasedAmount: '0',
          status: 'Created',
          milestones: [{ index: 0, amount: '100', released: false }],
          reputationIssued: false,
        });
        await store.linkEscrow(c.id, escrowId, chainReader);
        addDepositEvent(fakeServer, `conc-${i}`, escrowId, 500 + i);
      }
      chainReader.calls = [];
      chainReader.delayMs = 20;

      createApp({ store, chainReader }, eventStore, indexer);

      const result = await indexer.runOnce();
      expect(result.processed).toBe(5);

      await new Promise((r) => setTimeout(r, 150));

      expect(chainReader.calls).toHaveLength(5);
      expect(chainReader.maxActive).toBeLessThanOrEqual(2);
    } finally {
      if (prevConcurrency === undefined) delete process.env.PARITY_EVENT_CONCURRENCY;
      else process.env.PARITY_EVENT_CONCURRENCY = prevConcurrency;
    }
  });
});
