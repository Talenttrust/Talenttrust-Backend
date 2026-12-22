# Auth request lifecycle

This guide traces the wallet-signature authentication flow used by the backend,
from requesting a challenge through exchanging a signed challenge for a bearer
token and calling protected routes.

The implementation lives in [src/app.ts](../src/app.ts),
[src/auth/challenge.ts](../src/auth/challenge.ts),
[src/auth/signature.ts](../src/auth/signature.ts),
[src/auth/jwt.ts](../src/auth/jwt.ts), and
[src/auth/middleware.ts](../src/auth/middleware.ts).

## High-level path

```mermaid
flowchart LR
  A[Client: GET /api/v1/auth/challenge?address=G...] --> B[buildChallenge]
  B --> C[200 challenge + expiresAt]
  C --> D[Wallet signs challenge]
  D --> E[POST /api/v1/auth/token]
  E --> F[verifyChallenge HMAC/address/expiry]
  F --> G[verifyChallengeSignature raw or SEP-53]
  G -->|invalid| H[401 invalid_signature]
  G -->|valid| I[consumeNonce + issueWalletToken]
  I --> J[200 token + signatureScheme]
  J --> K[Authorization: Bearer token]
  K --> L[requireAuth middleware]
  L -->|invalid/missing| M[401 unauthorized]
  L -->|valid| N[Protected route handler]
```

## 1. Challenge issuance

`GET /api/v1/auth/challenge?address=<G...>` validates the Stellar public key
and calls `buildChallenge(address, AUTH_SECRET, now)`.

The challenge string has the form:

```text
talenttrust-auth:<base64url(JSON payload)>.<hex HMAC-SHA256>
```

where the payload contains:

```json
{ "address": "G...", "nonce": "<16 random bytes as hex>", "iat": 0, "exp": 0, "aud": "talenttrust-api" }
```

The HMAC binds the payload to `AUTH_SECRET`. The challenge is valid for 300
seconds (`CHALLENGE_TTL_SECONDS`). Responses are sent with `Cache-Control:
no-store` and `Pragma: no-cache`.

## 2. Signing the challenge

The wallet signs the challenge with the ed25519 private key for `address` in
one of two ways:

- **Raw (`raw`)**: sign the exact UTF-8 bytes of the challenge string.
  Supported for existing clients and test helpers.

  ```ts
  const signature = keypair.sign(Buffer.from(challenge, 'utf-8'));
  ```

- **SEP-53 (`sep53`)**: sign the SEP-53 signed-message digest used by browser
  wallets such as Freighter:

  ```text
  digest = SHA-256("Stellar Signed Message:\n" + challenge)
  signature = keypair.sign(digest)
  ```

Both signatures are submitted base64-encoded in the `signature` field.

## 3. Token exchange

`POST /api/v1/auth/token` accepts a JSON body:

```json
{
  "address": "G...",
  "challenge": "talenttrust-auth:...",
  "signature": "<base64 ed25519 signature>",
  "signatureScheme": "raw"
}
```

- `address`, `challenge`, and `signature` are required.
- `signatureScheme` is optional. When present it must be `"raw"` or `"sep53"`
  and restricts verification to that scheme. Invalid values return `400
  invalid_signature_scheme`.
- When `signatureScheme` is omitted both schemes are tried (`raw` first, then
  `sep53`) and the matched scheme is reported in the token response as
  `signatureScheme`.

The handler processes the request in this order:

1. Validate the body fields.
2. `verifyChallenge()` checks the challenge prefix/HMAC, payload shape,
   address match, expiry, and replay cache.
3. `verifyChallengeSignature()` verifies the ed25519 signature using
   `src/auth/signature.ts` and returns `{ ok: true, scheme }` or `{ ok: false }`.
4. On success `consumeNonce()` marks the nonce as used and
   `issueWalletToken()` returns an HS256 JWT valid for at most 1 hour.
5. The response is:

   ```json
   {
     "token": "<jwt>",
     "tokenType": "Bearer",
     "expiresAt": "2026-01-01T00:00:00.000Z",
     "signatureScheme": "sep53"
   }
   ```

### Error responses

| Status | Error | Cause |
| ------ | ----- | ----- |
| 400 | `invalid_address` | `address` is not a valid Stellar G-key |
| 400 | `invalid_challenge` | `challenge` is missing |
| 400 | `invalid_signature` | `signature` is missing |
| 400 | `invalid_signature_scheme` | `signatureScheme` is not `raw` or `sep53` |
| 401 | `invalid_challenge` | malformed challenge, bad HMAC, or address mismatch |
| 401 | `challenge_expired` | challenge `exp` is in the past |
| 401 | `challenge_replayed` | nonce already consumed in this process |
| 401 | `invalid_signature` | signature does not verify for the requested/allowed scheme or wrong key |
| 429 | `rate_limited` | auth rate-limit policy breached |

An incorrect `signatureScheme` restriction (e.g. `raw` with a SEP-53
signature, or `sep53` with a raw signature) returns `401 invalid_signature`.

## 4. Using the bearer token

Protected routes (contracts, transactions, etc.) pass through
`createRequireAuth()` from `src/auth/middleware.ts`:

- reads `Authorization: Bearer <jwt>`,
- verifies the HS256 signature and claims with `verifyWalletToken()`,
- checks the token's `jti` against the in-memory `TokenRevocationList`,
- attaches the authenticated wallet address to the request for handlers.

`POST /api/v1/auth/logout` revokes the presented token's `jti` in the
in-memory revocation list until the token's `exp`; other tokens for the same
wallet stay valid.

## Process-local state

- Used challenge nonces are tracked in a bounded in-memory LRU cache; cross-
  instance replay is bounded by the 5-minute challenge expiry.
- Revoked token `jti` values are held in memory per process.

## 8. Pluggable wallet auth state store (`AuthStateStore`)

For wallet-signature auth (`GET /api/v1/auth/challenge`, `POST /api/v1/auth/token`, and `POST /api/v1/auth/logout`), challenge nonces and revoked JWT `jti` entries are stored through the async `AuthStateStore` interface defined in [src/auth/revocation.ts](src/auth/revocation.ts):

```ts
export interface AuthStateStore {
  markNonceUsed(nonce: string, ttlMs: number): Promise<boolean>;
  revoke(jti: string, untilMs: number): Promise<void>;
  isRevoked(jti: string): Promise<boolean>;
}
```

By default, `createApp()` instantiates `InMemoryAuthStateStore`, which keeps bounded in-memory LRU maps per process. On multi-instance or serverless deployments (such as Vercel), inject a shared `AuthStateStore` via `AppDeps.authStateStore` so challenge replay protection and logout revocations apply across all instances.

### Plugging in a Redis-style adapter

No extra runtime dependency is required by the core package. Wrap your existing Redis client (`ioredis`, `node-redis`, Upstash REST, etc.) in an `AuthStateStore` adapter using atomic `SET ... NX PX` for nonces and `PXAT` for revocations:

```ts
import { createApp } from './app';
import type { AuthStateStore } from './auth/revocation';

interface RedisLike {
  set(key: string, value: string, ...args: (string | number)[]): Promise<string | null>;
  exists(key: string): Promise<number>;
}

export function createRedisAuthStateStore(redis: RedisLike, prefix = 'talenttrust:auth:'): AuthStateStore {
  return {
    async markNonceUsed(nonce: string, ttlMs: number): Promise<boolean> {
      if (ttlMs <= 0) return true;
      // Atomic check-and-set: returns 'OK' only on first write, null on replay.
      const res = await redis.set(`${prefix}nonce:${nonce}`, '1', 'PX', ttlMs, 'NX');
      return res === 'OK';
    },
    async revoke(jti: string, untilMs: number): Promise<void> {
      if (untilMs <= Date.now()) return;
      await redis.set(`${prefix}revoked:${jti}`, '1', 'PXAT', untilMs);
    },
    async isRevoked(jti: string): Promise<boolean> {
      return (await redis.exists(`${prefix}revoked:${jti}`)) > 0;
    },
  };
}

const app = createApp({
  authStateStore: createRedisAuthStateStore(redisClient),
});
```

Any custom adapter can be verified against the shared-store contract test suite (`runAuthStateStoreContractTests`) in [tests/auth.test.ts](tests/auth.test.ts).
