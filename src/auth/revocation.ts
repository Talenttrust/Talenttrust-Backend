/**
 * @module auth/revocation
 * @description Bounded, in-memory revocation list for wallet JWTs keyed by `jti`.
 *
 * Each entry lives only until the revoked token would have expired anyway, so
 * the list never grows beyond the set of still-valid revoked tokens. A hard
 * capacity bound evicts the least recently revoked entry first (LRU) so a flood
 * of logouts cannot exhaust memory.
 *
 * @security The list is per process: on a multi-instance or serverless
 * deployment a token revoked on one instance is still accepted by the others
 * until it expires. Use short token lifetimes or a shared store if that matters.
 */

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
