import { createHash } from 'crypto';
import { config } from './config';

export type AuditAction =
  | 'create'
  | 'deposit'
  | 'release'
  | 'dispute'
  | 'resolve'
  | 'cancel'
  | 'rate'
  | 'edit'
  | 'extend_deadline'
  | 'withdraw'
  | 'expire';

export interface AuditState {
  status: string;
  /** @deprecated lossy above 2^53; use fundedAmountUnits */
  fundedAmount: number;
  /** @deprecated lossy above 2^53; use releasedAmountUnits */
  releasedAmount: number;
  fundedAmountUnits?: string;
  releasedAmountUnits?: string;
}

export interface AuditEntry {
  seq: number;
  contractId: number;
  action: AuditAction;
  actor: string | null;
  requestId: string | null;
  at: string;
  before: AuditState;
  after: AuditState;
  details: Record<string, unknown>;
  prevHash: string;
  hash: string;
}

export interface AuditContext {
  actor?: string;
  requestId?: string;
}

export interface VerifyResult {
  valid: boolean;
  entries: number;
  truncatedBeforeSeq: number | null;
  maxEntries: number;
  brokenAt?: number;
}

export interface AuditSnapshot {
  entries: AuditEntry[];
  nextSeq: number;
  prevHash: string;
  truncatedBeforeSeq: number | null;
}

/**
 * Canonical JSON serialization with sorted keys for stable hashing.
 */
function canonicalJSON(obj: unknown): string {
  if (obj === null || typeof obj !== 'object') {
    return JSON.stringify(obj);
  }
  if (Array.isArray(obj)) {
    return `[${obj.map((v) => (v === undefined ? 'null' : canonicalJSON(v))).join(',')}]`;
  }
  // Like JSON.stringify: skip undefined values so an entry hashes the same after a JSON round-trip.
  const record = obj as Record<string, unknown>;
  const sortedKeys = Object.keys(record)
    .filter((k) => record[k] !== undefined)
    .sort();
  const pairs = sortedKeys.map((k) => `${JSON.stringify(k)}:${canonicalJSON(record[k])}`);
  return `{${pairs.join(',')}}`;
}

/**
 * Compute SHA-256 hash of a string, returned as hex.
 */
function sha256(data: string): string {
  return createHash('sha256').update(data, 'utf8').digest('hex');
}

/**
 * Compute the hash for an audit entry (excluding the hash field itself).
 */
function computeEntryHash(entry: Omit<AuditEntry, 'hash'>): string {
  const { prevHash, ...withoutHash } = entry;
  const canonical = canonicalJSON(withoutHash);
  return sha256(prevHash + canonical);
}

interface ContractBucket {
  entries: (AuditEntry | undefined)[];
  head: number;
}

/** Timeline order for audit entries: `at` ascending, then `seq` ascending. */
function compareAuditTimeline(a: AuditEntry, b: AuditEntry): number {
  const aTime = Date.parse(a.at);
  const bTime = Date.parse(b.at);
  const timeOrder = Number.isFinite(aTime) && Number.isFinite(bTime) ? aTime - bTime : a.at.localeCompare(b.at);
  if (timeOrder !== 0) return timeOrder;
  return a.seq - b.seq;
}

export class AuditStore {
  private ring: (AuditEntry | undefined)[];
  private head = 0;
  private count = 0;
  private byContract = new Map<number, ContractBucket>();
  /** Contracts whose append-ordered bucket is not sorted by timeline order (e.g. a clock moved backwards). */
  private unsortedTimeline = new Set<number>();
  private nextSeq = 1;
  private prevHash = '0'.repeat(64); // Genesis hash
  private truncatedBeforeSeq: number | null = null;
  private verifiedSeq: number | null = null;
  private verifiedHash: string | null = null;
  private cachedVerifyResult: VerifyResult | null = null;
  constructor(private readonly maxEntries: number = config.auditMaxEntries) {
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new Error(`Invalid audit maxEntries: "${maxEntries}". Must be a positive integer.`);
    }
    this.ring = new Array<AuditEntry | undefined>(maxEntries);
  }

  /**
   * Append a new audit entry after a successful mutation.
   */
  append(params: {
    contractId: number;
    action: AuditAction;
    ctx?: AuditContext;
    before: AuditState;
    after: AuditState;
    details: Record<string, unknown>;
    /** Timestamp (defaults to now); the store passes its own clock. */
    at?: string;
  }): AuditEntry {
    const entry: Omit<AuditEntry, 'hash'> = {
      seq: this.nextSeq++,
      contractId: params.contractId,
      action: params.action,
      actor: params.ctx?.actor ?? null,
      requestId: params.ctx?.requestId ?? null,
      at: params.at ?? new Date().toISOString(),
      before: params.before,
      after: params.after,
      details: params.details,
      prevHash: this.prevHash,
    };

    const hash = computeEntryHash(entry);
    const fullEntry: AuditEntry = { ...entry, hash };

    this.prevHash = hash;

    // Insert into ring buffer, evicting oldest entry in O(1) when at capacity
    if (this.count === this.maxEntries) {
      const evicted = this.ring[this.head];
      this.ring[this.head] = fullEntry;
      this.head = (this.head + 1) % this.maxEntries;

      if (evicted) {
        if (!this.truncatedBeforeSeq) {
          this.truncatedBeforeSeq = evicted.seq;
        }
        if (this.verifiedSeq !== null && evicted.seq >= this.verifiedSeq) {
          this.verifiedSeq = null;
          this.verifiedHash = null;
        }
        this.evictFromContractIndex(evicted);
      }
    } else {
      const tail = (this.head + this.count) % this.maxEntries;
      this.ring[tail] = fullEntry;
      this.count++;
    }

    // Index entry per contract
    let bucket = this.byContract.get(fullEntry.contractId);
    if (!bucket) {
      bucket = { entries: [], head: 0 };
      this.byContract.set(fullEntry.contractId, bucket);
    }
    const previous = bucket.entries.length > 0 ? (bucket.entries[bucket.entries.length - 1] as AuditEntry) : undefined;
    bucket.entries.push(fullEntry);
    if (previous && compareAuditTimeline(previous, fullEntry) > 0) {
      this.unsortedTimeline.add(fullEntry.contractId);
    }

    this.cachedVerifyResult = null;

    return fullEntry;
  }

  private evictFromContractIndex(evicted: AuditEntry): void {
    const bucket = this.byContract.get(evicted.contractId);
    if (!bucket) return;

    if (bucket.head < bucket.entries.length && bucket.entries[bucket.head]?.seq === evicted.seq) {
      bucket.entries[bucket.head] = undefined;
      bucket.head++;

      if (bucket.head === bucket.entries.length) {
        this.byContract.delete(evicted.contractId);
        this.unsortedTimeline.delete(evicted.contractId);
      } else if (bucket.head >= 1024 && bucket.head * 2 >= bucket.entries.length) {
        bucket.entries = bucket.entries.slice(bucket.head);
        bucket.head = 0;
      }
    }
  }

  /**
   * Get audit entries for a specific contract, paginated.
   */
  getContractHistory(contractId: number, limit?: number, cursor?: number): {
    data: AuditEntry[];
    nextCursor?: number;
  } {
    const bucket = this.byContract.get(contractId);
    if (!bucket) {
      return { data: [], nextCursor: undefined };
    }

    const { entries, head } = bucket;
    const len = entries.length;
    let startIndex = head;

    if (cursor) {
      let lo = head;
      let hi = len;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if ((entries[mid] as AuditEntry).seq <= cursor) {
          lo = mid + 1;
        } else {
          hi = mid;
        }
      }
      startIndex = lo;
    }

    const remaining = len - startIndex;
    const endIndex = limit ? Math.min(startIndex + limit, len) : len;
    const data = entries.slice(startIndex, endIndex) as AuditEntry[];
    const nextCursor = data.length > 0 && data.length < remaining ? data[data.length - 1].seq : undefined;

    return { data, nextCursor };
  }

  /**
   * Return up to `limit` entries for a contract after a position, using binary
   * search over the contract bucket. `compareToPosition` must be monotonic over
   * the entries (negative/zero before the position, positive after).
   */
  getContractHistoryAfter(
    contractId: number,
    limit: number,
    compareToPosition: (entry: AuditEntry) => number,
  ): AuditEntry[] {
    const bucket = this.byContract.get(contractId);
    if (!bucket || limit <= 0) return [];

    const { entries, head } = bucket;
    if (this.unsortedTimeline.has(contractId)) {
      // Rare fallback (clock moved backwards): restore timeline order before selecting.
      return (entries.slice(head) as AuditEntry[])
        .filter((entry) => compareToPosition(entry) > 0)
        .sort(compareAuditTimeline)
        .slice(0, limit);
    }

    let lo = head;
    let hi = entries.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (compareToPosition(entries[mid] as AuditEntry) > 0) {
        hi = mid;
      } else {
        lo = mid + 1;
      }
    }
    return entries.slice(lo, lo + limit) as AuditEntry[];
  }

  /**
   * Verify the integrity of the audit chain.
   * By default, verifies incrementally from the last verified watermark and
   * caches the result until the next append. Pass `{ full: true }` to force
   * a complete rehash of all retained entries.
   */
  verify(options?: { full?: boolean }): VerifyResult {
    const full = options?.full === true;

    if (this.count === 0) {
      return { valid: true, entries: 0, truncatedBeforeSeq: this.truncatedBeforeSeq, maxEntries: this.maxEntries };
    }

    if (!full && this.cachedVerifyResult !== null) {
      return { ...this.cachedVerifyResult };
    }

    const firstEntry = this.ring[this.head] as AuditEntry;
    const lastEntry = this.ring[(this.head + this.count - 1) % this.maxEntries] as AuditEntry;

    let startIndex = 0;
    let currentHash = this.truncatedBeforeSeq ? firstEntry.prevHash : '0'.repeat(64);

    if (
      !full &&
      this.verifiedSeq !== null &&
      this.verifiedHash !== null &&
      this.verifiedSeq >= firstEntry.seq &&
      this.verifiedSeq <= lastEntry.seq
    ) {
      startIndex = this.verifiedSeq - firstEntry.seq + 1;
      currentHash = this.verifiedHash;
    }

    for (let i = startIndex; i < this.count; i++) {
      const entry = this.ring[(this.head + i) % this.maxEntries] as AuditEntry;
      const { hash, ...withoutHash } = entry;
      const expectedHash = computeEntryHash({ ...withoutHash, prevHash: currentHash });

      if (hash !== expectedHash) {
        this.verifiedSeq = null;
        this.verifiedHash = null;
        const result: VerifyResult = {
          valid: false,
          entries: this.count,
          truncatedBeforeSeq: this.truncatedBeforeSeq,
          maxEntries: this.maxEntries,
          brokenAt: entry.seq,
        };
        this.cachedVerifyResult = result;
        return { ...result };
      }

      currentHash = hash;
    }

    this.verifiedSeq = lastEntry.seq;
    this.verifiedHash = currentHash;
    const result: VerifyResult = {
      valid: true,
      entries: this.count,
      truncatedBeforeSeq: this.truncatedBeforeSeq,
      maxEntries: this.maxEntries,
    };
    this.cachedVerifyResult = result;
    return { ...result };
  }

  /**
   * Get the truncation sequence number (if any entries were evicted).
   */
  getTruncatedBeforeSeq(): number | null {
    return this.truncatedBeforeSeq;
  }

  getMaxEntries(): number {
    return this.maxEntries;
  }

  /**
   * Export a deep-cloned snapshot of the audit store state.
   */
  toSnapshot(): AuditSnapshot {
    const entries: AuditEntry[] = [];
    for (let i = 0; i < this.count; i++) {
      entries.push(this.ring[(this.head + i) % this.maxEntries] as AuditEntry);
    }
    return {
      entries: structuredClone(entries),
      nextSeq: this.nextSeq,
      prevHash: this.prevHash,
      truncatedBeforeSeq: this.truncatedBeforeSeq,
    };
  }

  /**
   * Restore audit store state from a snapshot.
   */
  loadSnapshot(snapshot: AuditSnapshot): void {
    const entries = structuredClone(snapshot.entries);
    const droppedCount = Math.max(0, entries.length - this.maxEntries);
    const retained = droppedCount > 0 ? entries.slice(-this.maxEntries) : entries;
    this.ring = new Array<AuditEntry | undefined>(this.maxEntries);
    this.head = 0;
    this.count = retained.length;
    this.byContract.clear();
    this.unsortedTimeline.clear();
    for (let i = 0; i < retained.length; i++) {
      const entry = retained[i];
      this.ring[i] = entry;
      let bucket = this.byContract.get(entry.contractId);
      if (!bucket) {
        bucket = { entries: [], head: 0 };
        this.byContract.set(entry.contractId, bucket);
      }
      const previous = bucket.entries.length > 0 ? (bucket.entries[bucket.entries.length - 1] as AuditEntry) : undefined;
      bucket.entries.push(entry);
      if (previous && compareAuditTimeline(previous, entry) > 0) {
        this.unsortedTimeline.add(entry.contractId);
      }
    }
    this.nextSeq = snapshot.nextSeq;
    this.prevHash = snapshot.prevHash;
    this.truncatedBeforeSeq =
      droppedCount > 0
        ? snapshot.truncatedBeforeSeq === null
          ? entries[0].seq
          : Math.min(snapshot.truncatedBeforeSeq, entries[0].seq)
        : snapshot.truncatedBeforeSeq;
    this.verifiedSeq = null;
    this.verifiedHash = null;
    this.cachedVerifyResult = null;
  }

  /**
   * Internal method for testing: allow tampering with an entry.
   */
  _tamperWithEntry(seq: number, mutation: (entry: AuditEntry) => void): void {
    if (this.count === 0) return;
    const firstEntry = this.ring[this.head] as AuditEntry;
    const offset = seq - firstEntry.seq;
    if (offset < 0 || offset >= this.count) return;
    const entry = this.ring[(this.head + offset) % this.maxEntries];
    if (entry && entry.seq === seq) {
      mutation(entry);
      this.verifiedSeq = null;
      this.verifiedHash = null;
      this.cachedVerifyResult = null;
    }
  }
}
