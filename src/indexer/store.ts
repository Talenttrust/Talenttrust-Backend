/**
 * In-memory event store with bounded size, deduplication, and indexed queries.
 */

import { EventStore, IndexedEvent, escrowIdOf, EVENT_TYPES, type EventStoreState } from './types';
import { HttpError } from '../amount-error';
import { config } from '../config';

export interface InMemoryEventStoreOptions {
  maxEvents?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw new Error(`Invalid event store state: "${field}" must be a string`);
  }
  return value;
}

function requireBigIntString(value: unknown, field: string): string {
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (typeof value === 'string') {
    return value;
  }
  throw new Error(`Invalid event store state: "${field}" must be a decimal string`);
}

function requireNonNegativeInteger(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new Error(`Invalid event store state: "${field}" must be a non-negative integer`);
  }
  return value;
}

function requireFiniteNumber(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`Invalid event store state: "${field}" must be a finite number`);
  }
  return value;
}

function requireBoolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') {
    throw new Error(`Invalid event store state: "${field}" must be a boolean`);
  }
  return value;
}

function requireStringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value)) {
    throw new Error(`Invalid event store state: "${field}" must be an array`);
  }
  return value.map((item, idx) => requireString(item, `${field}[${idx}]`));
}

function validateIndexedEvent(raw: unknown, index: number): IndexedEvent {
  const at = `events[${index}]`;
  if (!isRecord(raw)) {
    throw new Error(`Invalid event store state: "${at}" must be an object`);
  }
  const id = requireString(raw.id, `${at}.id`);
  const ledger = requireNonNegativeInteger(raw.ledger, `${at}.ledger`);
  const ledgerClosedAt = requireString(raw.ledgerClosedAt, `${at}.ledgerClosedAt`);
  const txHash = requireString(raw.txHash, `${at}.txHash`);
  const rawEvent = raw.event;
  if (!isRecord(rawEvent)) {
    throw new Error(`Invalid event store state: "${at}.event" must be an object`);
  }
  const type = requireString(rawEvent.type, `${at}.event.type`);
  if (!(EVENT_TYPES as readonly string[]).includes(type)) {
    throw new Error(`Invalid event store state: "${at}.event.type" is not a known event type`);
  }
  const data = rawEvent.data;
  if (!isRecord(data)) {
    throw new Error(`Invalid event store state: "${at}.event.data" must be an object`);
  }

  const base = { id, ledger, ledgerClosedAt, txHash };
  const dataAt = `${at}.event.data`;

  switch (type as (typeof EVENT_TYPES)[number]) {
    case 'Created':
      return {
        ...base,
        event: {
          type: 'Created',
          data: {
            escrowId: requireString(data.escrowId, `${dataAt}.escrowId`),
            client: requireString(data.client, `${dataAt}.client`),
            freelancer: requireString(data.freelancer, `${dataAt}.freelancer`),
            total: requireBigIntString(data.total, `${dataAt}.total`),
          },
        },
      };
    case 'Deposit':
      return {
        ...base,
        event: {
          type: 'Deposit',
          data: {
            escrowId: requireString(data.escrowId, `${dataAt}.escrowId`),
            amount: requireBigIntString(data.amount, `${dataAt}.amount`),
          },
        },
      };
    case 'Release':
      return {
        ...base,
        event: {
          type: 'Release',
          data: {
            escrowId: requireString(data.escrowId, `${dataAt}.escrowId`),
            index: requireNonNegativeInteger(data.index, `${dataAt}.index`),
            amount: requireBigIntString(data.amount, `${dataAt}.amount`),
          },
        },
      };
    case 'Dispute':
      return {
        ...base,
        event: {
          type: 'Dispute',
          data: {
            escrowId: requireString(data.escrowId, `${dataAt}.escrowId`),
            caller: requireString(data.caller, `${dataAt}.caller`),
          },
        },
      };
    case 'Resolved':
      return {
        ...base,
        event: {
          type: 'Resolved',
          data: {
            escrowId: requireString(data.escrowId, `${dataAt}.escrowId`),
            toFreelancer: requireBigIntString(data.toFreelancer, `${dataAt}.toFreelancer`),
            toClient: requireBigIntString(data.toClient, `${dataAt}.toClient`),
          },
        },
      };
    case 'Cancel':
      return {
        ...base,
        event: {
          type: 'Cancel',
          data: {
            escrowId: requireString(data.escrowId, `${dataAt}.escrowId`),
            refund: requireBigIntString(data.refund, `${dataAt}.refund`),
          },
        },
      };
    case 'Reputation':
      return {
        ...base,
        event: {
          type: 'Reputation',
          data: {
            escrowId: requireString(data.escrowId, `${dataAt}.escrowId`),
            freelancer: requireString(data.freelancer, `${dataAt}.freelancer`),
            rating: requireFiniteNumber(data.rating, `${dataAt}.rating`),
          },
        },
      };
    case 'Paused':
      return {
        ...base,
        event: {
          type: 'Paused',
          data: {
            paused: requireBoolean(data.paused, `${dataAt}.paused`),
          },
        },
      };
    case 'Init':
      return {
        ...base,
        event: {
          type: 'Init',
          data: {
            admin: requireString(data.admin, `${dataAt}.admin`),
          },
        },
      };
    case 'Unknown':
      return {
        ...base,
        event: {
          type: 'Unknown',
          data: {
            topics: requireStringArray(data.topics, `${dataAt}.topics`),
            value: requireString(data.value, `${dataAt}.value`),
          },
        },
      };
    default:
      throw new Error(`Invalid event store state: "${at}.event.type" is not a known event type`);
  }
}

function toJsonSafe(value: unknown): unknown {
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (Array.isArray(value)) {
    return value.map(toJsonSafe);
  }
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = toJsonSafe(item);
    }
    return out;
  }
  return value;
}

function compareEvents(a: IndexedEvent, b: IndexedEvent): number {
  if (a.ledger !== b.ledger) {
    return a.ledger - b.ledger;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function insertSorted(arr: IndexedEvent[], event: IndexedEvent): number {
  if (arr.length === 0 || compareEvents(arr[arr.length - 1], event) <= 0) {
    arr.push(event);
    return arr.length - 1;
  }

  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (compareEvents(arr[mid], event) <= 0) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  arr.splice(lo, 0, event);
  return lo;
}

function binarySearch(arr: IndexedEvent[], target: IndexedEvent): number {
  let lo = 0;
  let hi = arr.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const cmp = compareEvents(arr[mid], target);
    if (cmp === 0) {
      return mid;
    }
    if (cmp < 0) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return -1;
}

export class InMemoryEventStore implements EventStore {
  private readonly maxEvents: number;
  private _evictedCount = 0;
  private cursor: string | null = null;
  private events: IndexedEvent[] = [];
  private idToIndex = new Map<string, number>();
  private byEscrowId = new Map<string, IndexedEvent[]>();
  private byType = new Map<string, IndexedEvent[]>();

  constructor(options?: InMemoryEventStoreOptions) {
    const max = options?.maxEvents ?? config.indexerMaxEvents;
    if (!Number.isSafeInteger(max) || max < 1) {
      throw new Error(`Invalid maxEvents: ${max}. Must be a positive integer.`);
    }
    this.maxEvents = max;
  }

  get evictedCount(): number {
    return this._evictedCount;
  }

  get oldestLedger(): number | null {
    return this.events.length > 0 ? this.events[0].ledger : null;
  }

  getCursor(): string | null {
    return this.cursor;
  }

  setCursor(cursor: string): void {
    this.cursor = cursor;
  }

  clearCursor(): void {
    this.cursor = null;
  }

  append(events: IndexedEvent[]): IndexedEvent[] {
    let reindexFrom = this.events.length;
    const newlyAdded: IndexedEvent[] = [];

    for (const event of events) {
      if (this.idToIndex.has(event.id)) {
        continue;
      }
      newlyAdded.push(event);

      const idx = insertSorted(this.events, event);
      if (idx < this.events.length - 1) {
        if (idx < reindexFrom) {
          reindexFrom = idx;
        }
      } else {
        this.idToIndex.set(event.id, idx);
      }

      const escrowId = escrowIdOf(event.event);
      if (escrowId !== undefined) {
        let bucket = this.byEscrowId.get(escrowId);
        if (!bucket) {
          bucket = [];
          this.byEscrowId.set(escrowId, bucket);
        }
        insertSorted(bucket, event);
      }

      let typeBucket = this.byType.get(event.event.type);
      if (!typeBucket) {
        typeBucket = [];
        this.byType.set(event.event.type, typeBucket);
      }
      insertSorted(typeBucket, event);
    }

    if (this.events.length > this.maxEvents) {
      const excess = this.events.length - this.maxEvents;
      const evicted = this.events.splice(0, excess);
      this._evictedCount += evicted.length;
      const evictedIds = new Set<string>();
      const affectedEscrowIds = new Set<string>();
      const affectedTypes = new Set<string>();

      for (const removed of evicted) {
        evictedIds.add(removed.id);
        this.idToIndex.delete(removed.id);
        const escrowId = escrowIdOf(removed.event);
        if (escrowId !== undefined) {
          affectedEscrowIds.add(escrowId);
        }
        affectedTypes.add(removed.event.type);
      }

      for (const escrowId of affectedEscrowIds) {
        const bucket = this.byEscrowId.get(escrowId);
        if (bucket) {
          const remaining = bucket.filter((e) => !evictedIds.has(e.id));
          if (remaining.length === 0) {
            this.byEscrowId.delete(escrowId);
          } else {
            this.byEscrowId.set(escrowId, remaining);
          }
        }
      }

      for (const type of affectedTypes) {
        const bucket = this.byType.get(type);
        if (bucket) {
          const remaining = bucket.filter((e) => !evictedIds.has(e.id));
          if (remaining.length === 0) {
            this.byType.delete(type);
          } else {
            this.byType.set(type, remaining);
          }
        }
      }

      for (let i = 0; i < this.events.length; i++) {
        this.idToIndex.set(this.events[i].id, i);
      }
    } else if (reindexFrom < this.events.length) {
      for (let i = reindexFrom; i < this.events.length; i++) {
        this.idToIndex.set(this.events[i].id, i);
      }
    }

    return newlyAdded;
  }

  query(filter: {
    escrowId?: string;
    type?: string;
    limit?: number;
    cursor?: string;
  }): { data: IndexedEvent[]; nextCursor?: string } {
    if (filter.type !== undefined && !EVENT_TYPES.includes(filter.type as any)) {
      throw new HttpError(400, 'invalid_type', `type must be one of: ${EVENT_TYPES.join(', ')}`);
    }

    const limit = filter.limit ?? 50;
    if (limit <= 0) {
      return { data: [], nextCursor: undefined };
    }

    let source: IndexedEvent[];
    let checkEscrowId = false;
    let checkType = false;

    if (filter.escrowId && filter.type) {
      const escrowBucket = this.byEscrowId.get(filter.escrowId) ?? [];
      const typeBucket = this.byType.get(filter.type) ?? [];
      if (escrowBucket.length <= typeBucket.length) {
        source = escrowBucket;
        checkType = true;
      } else {
        source = typeBucket;
        checkEscrowId = true;
      }
    } else if (filter.escrowId) {
      source = this.byEscrowId.get(filter.escrowId) ?? [];
    } else if (filter.type) {
      source = this.byType.get(filter.type) ?? [];
    } else {
      source = this.events;
    }

    let startIdx = source.length - 1;

    if (filter.cursor !== undefined) {
      const globalPos = this.idToIndex.get(filter.cursor);
      if (globalPos === undefined) {
        throw new HttpError(400, 'invalid_cursor', 'cursor not found in filtered set');
      }

      if (source === this.events) {
        startIdx = globalPos - 1;
      } else {
        const cursorEvent = this.events[globalPos];
        const matchesFilter =
          (!filter.escrowId || escrowIdOf(cursorEvent.event) === filter.escrowId) &&
          (!filter.type || cursorEvent.event.type === filter.type);
        if (!matchesFilter) {
          throw new HttpError(400, 'invalid_cursor', 'cursor not found in filtered set');
        }
        const pos = binarySearch(source, cursorEvent);
        if (pos === -1) {
          throw new HttpError(400, 'invalid_cursor', 'cursor not found in filtered set');
        }
        startIdx = pos - 1;
      }
    }

    const data: IndexedEvent[] = [];
    for (let i = startIdx; i >= 0 && data.length < limit; i--) {
      const item = source[i];
      if (checkEscrowId && escrowIdOf(item.event) !== filter.escrowId) {
        continue;
      }
      if (checkType && item.event.type !== filter.type) {
        continue;
      }
      data.push(item);
    }

    return {
      data,
      nextCursor: data.length > 0 ? data[data.length - 1].id : undefined,
    };
  }

  /**
   * Return up to `limit` events for an escrow after a position, using binary
   * search over the escrow bucket (O(log n + limit), not the whole history).
   */
  getEscrowHistoryAfter(
    escrowId: string,
    limit: number,
    compareToPosition: (event: IndexedEvent) => number,
  ): IndexedEvent[] {
    const bucket = this.byEscrowId.get(escrowId);
    if (!bucket || limit <= 0) return [];

    let lo = 0;
    let hi = bucket.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (compareToPosition(bucket[mid]) > 0) {
        hi = mid;
      } else {
        lo = mid + 1;
      }
    }
    return bucket.slice(lo, lo + limit);
  }

  getEventsStored(): number {
    return this.events.length;
  }

  exportState(): EventStoreState {
    return {
      cursor: this.cursor,
      events: toJsonSafe(this.events) as IndexedEvent[],
    };
  }

  importState(state: EventStoreState): void {
    if (!isRecord(state)) {
      throw new Error('Invalid event store state: root must be an object');
    }
    const rawCursor = state.cursor;
    if (rawCursor !== null && typeof rawCursor !== 'string') {
      throw new Error('Invalid event store state: "cursor" must be a string or null');
    }
    if (!Array.isArray(state.events)) {
      throw new Error('Invalid event store state: "events" must be an array');
    }

    const validated = state.events.map((event, idx) => validateIndexedEvent(event, idx));
    const seenIds = new Set<string>();
    const events: IndexedEvent[] = [];
    for (const event of validated) {
      if (seenIds.has(event.id)) {
        continue;
      }
      seenIds.add(event.id);
      events.push(event);
    }
    events.sort(compareEvents);
    if (events.length > MAX_EVENTS) {
      events.splice(0, events.length - MAX_EVENTS);
    }

    this.cursor = rawCursor;
    this.events = events;
    this.idToIndex = new Map();
    this.byEscrowId = new Map();
    this.byType = new Map();

    for (let i = 0; i < events.length; i++) {
      const event = events[i];
      this.idToIndex.set(event.id, i);

      const escrowId = escrowIdOf(event.event);
      if (escrowId !== undefined) {
        const bucket = this.byEscrowId.get(escrowId);
        if (bucket) {
          bucket.push(event);
        } else {
          this.byEscrowId.set(escrowId, [event]);
        }
      }

      const typeBucket = this.byType.get(event.event.type);
      if (typeBucket) {
        typeBucket.push(event);
      } else {
        this.byType.set(event.event.type, [event]);
      }
    }
  }
}
