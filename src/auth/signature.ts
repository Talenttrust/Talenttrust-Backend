/**
 * @module auth/signature
 * @description Verification of the ed25519 signature submitted with a
 * wallet auth challenge.
 *
 * Two schemes are supported:
 *  - `raw`: signature over the exact UTF-8 bytes of the challenge string
 *    (legacy backend clients and tests).
 *  - `sep53`: SEP-53 "Stellar Signed Message" signature. The wallet signs
 *    `SHA-256("Stellar Signed Message:\n" + challenge)`, which is what
 *    browser wallets such as Freighter produce for message signing.
 */

import { createHash } from 'crypto';
import { Keypair } from '@stellar/stellar-sdk';

export const SEP53_PREFIX = 'Stellar Signed Message:\n';
export const SIGNATURE_SCHEMES = ['raw', 'sep53'] as const;

export type SignatureScheme = (typeof SIGNATURE_SCHEMES)[number];

export function isSignatureScheme(value: unknown): value is SignatureScheme {
  return value === 'raw' || value === 'sep53';
}

/** SEP-53 digest: SHA-256 of the prefixed UTF-8 message. */
export function sep53MessageHash(challenge: string | Buffer): Buffer {
  const message = typeof challenge === 'string' ? Buffer.from(challenge, 'utf-8') : challenge;
  return createHash('sha256')
    .update(Buffer.from(SEP53_PREFIX, 'utf-8'))
    .update(message)
    .digest();
}

/** Bytes an ed25519 signature must cover for the requested scheme. */
export function signedPayload(challenge: string, scheme: SignatureScheme): Buffer {
  return scheme === 'raw' ? Buffer.from(challenge, 'utf-8') : sep53MessageHash(challenge);
}

export type SignatureVerificationResult =
  | { ok: true; scheme: SignatureScheme }
  | { ok: false; reason: 'invalid_signature' };

/**
 * Verify a challenge signature for `address`.
 *
 * When `expectedScheme` is provided only that scheme is checked; otherwise
 * `raw` and `sep53` are tried and the matched scheme is returned.
 */
export function verifyChallengeSignature(
  address: string,
  challenge: string,
  signature: string,
  expectedScheme?: SignatureScheme,
): SignatureVerificationResult {
  let keypair: Keypair;
  let signatureBytes: Buffer;
  try {
    keypair = Keypair.fromPublicKey(address);
    signatureBytes = Buffer.from(signature, 'base64');
  } catch {
    return { ok: false, reason: 'invalid_signature' };
  }

  const candidates: SignatureScheme[] = expectedScheme ? [expectedScheme] : ['raw', 'sep53'];
  for (const scheme of candidates) {
    try {
      if (keypair.verify(signedPayload(challenge, scheme), signatureBytes)) {
        return { ok: true, scheme };
      }
    } catch {
      // Malformed signature/key length for this scheme — try the next one.
    }
  }
  return { ok: false, reason: 'invalid_signature' };
}
