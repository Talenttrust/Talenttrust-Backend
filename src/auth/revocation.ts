/**
 * @module auth/revocation
 * @description Per-process auth revocation and refresh-token state.
 *
 * Both stores are intentionally in-memory to match the current wallet-auth
 * architecture. Deployments with multiple instances or restarts need a shared
 * durable implementation for revocation and refresh rotation to be global.
 */

import { createHash, randomBytes, randomUUID } from 'crypto';

export const DEFAULT_REVOCATION_CAPACITY = 10_000;
export const DEFAULT_NONCE_CAPACITY = 10_000;

/**
 * Pluggable async store for wallet-auth replay protection (challenge nonces)
 * and JWT revocation (`jti` entries from logout).
 *
 * Inject a shared implementation (for example backed by Redis) via
 * `AppDeps.authStateStore` on multi-instance or serverless deployments.
 */
export interface AuthStateStore {
  /**
   * Atomically check and mark a challenge nonce as used for `ttlMs` ms.
   * Returns `true` if the nonce was unused and is now reserved; `false` if it
   * was already consumed.
   */
  markNonceUsed(nonce: string, ttlMs: number): Promise<boolean>;
  /** Revoke `jti` until `untilMs` (epoch ms). Already-expired tokens may be ignored. */
  revoke(jti: string, untilMs: number): Promise<void>;
  /** Return `true` while `jti` is revoked and not yet expired. */
  isRevoked(jti: string): Promise<boolean>;
}
export const DEFAULT_REFRESH_TOKEN_CAPACITY = 100_000;

export interface TokenRevocationListOptions {
  /** Maximum number of revoked jtis kept at once (default 10 000). */
  capacity?: number;
  /** Injectable clock (epoch ms); defaults to Date.now. */
  now?: () => number;
}

export class TokenRevocationList {
  /** jti -> expiry (epoch ms). Map iteration order doubles as the LRU order. */
  private readonly entries = new Map<string, number>();
  private readonly capacity: number;
  private readonly now: () => number;

  constructor(options: TokenRevocationListOptions = {}) {
    this.capacity = Math.max(1, options.capacity ?? DEFAULT_REVOCATION_CAPACITY);
    this.now = options.now ?? Date.now;
  }

  /** Revoke `jti` until `expiresAtMs`; a token that has already expired is not stored. */
  revoke(jti: string, expiresAtMs: number): void {
    this.prune();
    if (expiresAtMs <= this.now()) return;
    this.entries.delete(jti);
    this.entries.set(jti, expiresAtMs);
    while (this.entries.size > this.capacity) {
      const oldest = this.entries.keys().next().value as string;
      this.entries.delete(oldest);
    }
  }

  /** True while `jti` is revoked and its token has not yet expired. */
  isRevoked(jti: string): boolean {
    const expiresAt = this.entries.get(jti);
    if (expiresAt === undefined) return false;
    if (expiresAt <= this.now()) {
      this.entries.delete(jti);
      return false;
    }
    return true;
  }

  /** Number of live revocation entries (expired entries are pruned first). */
  get size(): number {
    this.prune();
    return this.entries.size;
  }

  private prune(): void {
    const now = this.now();
    for (const [jti, expiresAt] of this.entries) {
      if (expiresAt <= now) this.entries.delete(jti);
    }
  }
}

export interface InMemoryAuthStateStoreOptions {
  /** Maximum number of used nonces kept at once (default 10 000). */
  nonceCapacity?: number;
  /** Maximum number of revoked jtis kept at once (default 10 000). */
  revocationCapacity?: number;
  /** Injectable clock (epoch ms); defaults to Date.now. */
  now?: () => number;
}

/**
 * Default per-process in-memory implementation of {@link AuthStateStore}.
 * Keeps bounded LRU maps for both used challenge nonces and revoked token jtis.
 */
export class InMemoryAuthStateStore implements AuthStateStore {
  private readonly nonces = new Map<string, number>();
  private readonly nonceCapacity: number;
  private readonly revocations: TokenRevocationList;
  private readonly now: () => number;

  constructor(options: InMemoryAuthStateStoreOptions = {}) {
    this.nonceCapacity = Math.max(1, options.nonceCapacity ?? DEFAULT_NONCE_CAPACITY);
    this.now = options.now ?? Date.now;
    this.revocations = new TokenRevocationList({
      capacity: options.revocationCapacity ?? DEFAULT_REVOCATION_CAPACITY,
      now: this.now,
    });
  }

  async markNonceUsed(nonce: string, ttlMs: number): Promise<boolean> {
    const now = this.now();
    const existing = this.nonces.get(nonce);
    if (existing !== undefined) {
      if (existing > now) return false;
      this.nonces.delete(nonce);
    }
    if (ttlMs <= 0) return true;
    this.pruneNonces(now);
    this.nonces.set(nonce, now + ttlMs);
    while (this.nonces.size > this.nonceCapacity) {
      const oldest = this.nonces.keys().next().value as string;
      this.nonces.delete(oldest);
    }
    return true;
  }

  async revoke(jti: string, untilMs: number): Promise<void> {
    this.revocations.revoke(jti, untilMs);
  }

  async isRevoked(jti: string): Promise<boolean> {
    return this.revocations.isRevoked(jti);
  }

  private pruneNonces(now: number): void {
    for (const [nonce, expiresAt] of this.nonces) {
      if (expiresAt <= now) this.nonces.delete(nonce);
    }
  }
}

export interface RefreshTokenStoreOptions {
  /** Maximum live token hashes; on exhaustion, issue/rotation fails closed. */
  capacity?: number;
  /** Injectable clock (epoch ms); defaults to Date.now. */
  now?: () => number;
}

interface RefreshRecord {
  familyId: string;
  expiresAtMs: number;
  used: boolean;
}

interface RefreshFamily {
  address: string;
  expiresAtMs: number;
  revoked: boolean;
}

export interface IssuedRefreshToken {
  refreshToken: string;
  familyId: string;
  expiresAt: string;
}

export type RotateRefreshResult =
  | ({ ok: true; address: string } & IssuedRefreshToken)
  | { ok: false; reason: 'invalid' | 'reused' | 'capacity' };

/**
 * Opaque refresh-token state. Only SHA-256 hashes are stored; raw bearer values
 * are returned once. All state transitions are synchronous, making compare-and-
 * rotate atomic within this Node process. Reusing a consumed token revokes every
 * access/refresh token bearing the same family id until that family expires.
 */
export class RefreshTokenStore {
  private readonly records = new Map<string, RefreshRecord>();
  private readonly families = new Map<string, RefreshFamily>();
  private readonly capacity: number;
  private readonly now: () => number;

  constructor(options: RefreshTokenStoreOptions = {}) {
    this.capacity = Math.max(1, options.capacity ?? DEFAULT_REFRESH_TOKEN_CAPACITY);
    this.now = options.now ?? Date.now;
  }

  /** Create a new refresh family. Returns null rather than evicting live security state. */
  createFamily(address: string, ttlSeconds: number): IssuedRefreshToken | null {
    this.prune();
    if (this.records.size >= this.capacity) return null;
    const familyId = randomUUID();
    const refreshToken = randomBytes(32).toString('base64url');
    const expiresAtMs = this.now() + ttlSeconds * 1000;
    this.records.set(this.hash(refreshToken), { familyId, expiresAtMs, used: false });
    this.families.set(familyId, { address, expiresAtMs, revoked: false });
    return { refreshToken, familyId, expiresAt: new Date(expiresAtMs).toISOString() };
  }

  /** Rotate a live token; reuse revokes its entire family before returning. */
  rotate(refreshToken: string, ttlSeconds: number): RotateRefreshResult {
    this.prune();
    const hash = this.hash(refreshToken);
    const record = this.records.get(hash);
    if (!record || record.expiresAtMs <= this.now()) return { ok: false, reason: 'invalid' };

    const family = this.families.get(record.familyId);
    if (!family || family.revoked) return { ok: false, reason: 'invalid' };
    if (record.used) {
      this.revokeFamily(record.familyId);
      return { ok: false, reason: 'reused' };
    }
    if (this.records.size >= this.capacity) return { ok: false, reason: 'capacity' };

    const refreshTokenNext = randomBytes(32).toString('base64url');
    const expiresAtMs = this.now() + ttlSeconds * 1000;
    record.used = true;
    this.records.set(this.hash(refreshTokenNext), {
      familyId: record.familyId,
      expiresAtMs,
      used: false,
    });
    family.expiresAtMs = expiresAtMs;
    return {
      ok: true,
      refreshToken: refreshTokenNext,
      familyId: record.familyId,
      address: family.address,
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
  }

  /** Revoke refresh and access credentials associated with a family. */
  revokeFamily(familyId: string): void {
    this.prune();
    const family = this.families.get(familyId);
    if (family && family.expiresAtMs > this.now()) family.revoked = true;
  }

  isFamilyRevoked(familyId: string): boolean {
    this.prune();
    return this.families.get(familyId)?.revoked ?? false;
  }

  /** Live refresh token records (including consumed hashes, needed for replay detection). */
  get size(): number {
    this.prune();
    return this.records.size;
  }

  private hash(token: string): string {
    return createHash('sha256').update(token, 'utf8').digest('hex');
  }

  private prune(): void {
    const now = this.now();
    for (const [hash, record] of this.records) {
      if (record.expiresAtMs <= now) this.records.delete(hash);
    }
    for (const [familyId, family] of this.families) {
      if (family.expiresAtMs <= now) this.families.delete(familyId);
    }
  }
}
