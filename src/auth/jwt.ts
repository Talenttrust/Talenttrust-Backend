/**
 * @module auth/jwt
 * @description Tiny HS256 JWT implementation for wallet auth tokens.
 *
 * Uses Node's `crypto` directly so there is no dependency on a JWT library
 * that might accept `alg: none` or other algorithms by default. The verify
 * function hard-codes HS256 and rejects any other header algorithm.
 *
 * @security
 *  - Only HS256 is accepted; `alg: none` is rejected explicitly.
 *  - Signature comparison is constant-time via `crypto.timingSafeEqual`.
 *  - `exp` is enforced so tokens cannot outlive their stated lifetime.
 */

import { createHmac, timingSafeEqual, randomUUID } from 'crypto';
import { config } from '../config';

/** Default access-token lifetime, retained for callers that need the default. */
export const WALLET_TOKEN_TTL = 3600;

export interface WalletTokenClaims {
  sub: string; // Stellar address (the authenticated caller)
  iat: number; // issued-at (epoch seconds)
  exp: number; // expiry (epoch seconds, iat + configured access TTL)
  jti: string; // unique token id
  sid?: string; // refresh-token family/session id
}

export interface IssueWalletTokenOptions {
  ttlSeconds?: number;
  familyId?: string;
}

/**
 * Issue an HS256 JWT for the given address.
 *
 * @param address - Stellar G-address to embed as `sub`.
 * @param secret - AUTH_SECRET (>= 32 bytes in production).
 * @param nowFn - Injectable clock; defaults to Date.now.
 * @param options - Optional access TTL override and refresh-family id.
 * @returns `{ token, expiresAt }` where token is a compact JWT string.
 */
export function issueWalletToken(
  address: string,
  secret: string,
  nowFn: () => number = Date.now,
  options: IssueWalletTokenOptions = {},
): { token: string; expiresAt: string } {
  const ttlSeconds = options.ttlSeconds ?? config.walletTokenTtlSeconds;
  const iat = Math.floor(nowFn() / 1000);
  const exp = iat + ttlSeconds;
  const claims: WalletTokenClaims = {
    sub: address,
    iat,
    exp,
    jti: randomUUID(),
    ...(options.familyId ? { sid: options.familyId } : {}),
  };

  const header = { alg: 'HS256', typ: 'JWT' };
  const encHeader = Buffer.from(JSON.stringify(header)).toString('base64url');
  const encPayload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const signingInput = `${encHeader}.${encPayload}`;
  const sig = createHmac('sha256', secret).update(signingInput).digest('base64url');

  return {
    token: `${signingInput}.${sig}`,
    expiresAt: new Date(exp * 1000).toISOString(),
  };
}

/**
 * Verify an HS256 JWT. Lifetime validation uses the current configured access TTL.
 *
 * @param token - The compact JWT string.
 * @param secret - AUTH_SECRET used to sign.
 * @param nowFn - Injectable clock; defaults to Date.now.
 * @returns `{ ok: true, address, jti, exp, familyId? }` or `{ ok: false }`.
 */
export function verifyWalletToken(
  token: string,
  secret: string,
  nowFn: () => number = Date.now,
): { ok: true; address: string; jti: string; exp: number; familyId?: string } | { ok: false } {
  const parts = token.split('.');
  if (parts.length !== 3) return { ok: false };

  const [encHeader, encPayload, providedSig] = parts;

  // Parse and validate the header — only HS256 is accepted.
  let header: { alg?: string; typ?: string };
  try {
    header = JSON.parse(Buffer.from(encHeader, 'base64url').toString('utf-8'));
  } catch {
    return { ok: false };
  }
  if (header.alg !== 'HS256') return { ok: false };
  if ('typ' in header && header.typ !== 'JWT') return { ok: false };

  // Constant-time signature verification.
  const signingInput = `${encHeader}.${encPayload}`;
  const expectedSig = createHmac('sha256', secret).update(signingInput).digest('base64url');
  let sigValid: boolean;
  try {
    sigValid = timingSafeEqual(
      Buffer.from(expectedSig, 'utf-8'),
      Buffer.from(providedSig, 'utf-8'),
    );
  } catch {
    return { ok: false };
  }
  if (!sigValid) return { ok: false };

  // Parse and validate the payload.
  let claims: WalletTokenClaims;
  try {
    claims = JSON.parse(Buffer.from(encPayload, 'base64url').toString('utf-8'));
  } catch {
    return { ok: false };
  }
  if (typeof claims.sub !== 'string' || !claims.sub) return { ok: false };
  if (typeof claims.exp !== 'number' || !Number.isFinite(claims.exp)) return { ok: false };

  // Validate iat: must be numeric, finite, and not more than 60s in the future.
  if (typeof claims.iat !== 'number' || !Number.isFinite(claims.iat)) return { ok: false };
  const nowSec = Math.floor(nowFn() / 1000);
  if (claims.iat > nowSec + 60) return { ok: false };

  if (typeof claims.jti !== 'string' || !claims.jti) return { ok: false };
  if (claims.sid !== undefined && (typeof claims.sid !== 'string' || !claims.sid)) return { ok: false };
  if (claims.exp - claims.iat > config.walletTokenTtlSeconds) return { ok: false };
  if (claims.exp < nowSec) return { ok: false };

  return {
    ok: true,
    address: claims.sub,
    jti: claims.jti,
    exp: claims.exp,
    ...(claims.sid ? { familyId: claims.sid } : {}),
  };
}
