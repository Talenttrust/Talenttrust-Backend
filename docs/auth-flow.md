# Wallet authentication and refresh lifecycle

The backend authenticates Stellar wallets by challenge signature. A successful challenge exchange returns a short-lived HS256 access JWT and an opaque, single-use refresh token. Refresh tokens rotate on every successful refresh; reusing a consumed token revokes the entire token family.
This guide traces the wallet-signature authentication flow used by the backend,
from requesting a challenge through exchanging a signed challenge for a bearer
token and calling protected routes.

The implementation lives in [src/app.ts](../src/app.ts),
[src/auth/challenge.ts](../src/auth/challenge.ts),
[src/auth/signature.ts](../src/auth/signature.ts),
[src/auth/jwt.ts](../src/auth/jwt.ts), and
[src/auth/middleware.ts](../src/auth/middleware.ts).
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
## 1. Challenge issuance

## Sign in
`GET /api/v1/auth/challenge?address=<G...>` validates the Stellar public key
and calls `buildChallenge(address, AUTH_SECRET, now)`.

1. Request `GET /api/v1/auth/challenge?address=G…` for a Stellar public address.
2. Sign the exact UTF-8 `challenge` string with the corresponding ed25519 wallet key.
3. Exchange the address, challenge, and Base64 signature at `POST /api/v1/auth/token`.
4. Keep the returned access token and refresh token securely. Send the access token as `Authorization: Bearer <token>` to protected routes. Submit the refresh token only to the refresh endpoint.
The challenge string has the form:

The token endpoint verifies the challenge HMAC, expiry, address, and wallet signature, then consumes the nonce to prevent replay. It creates a refresh-token family and returns:
```text
talenttrust-auth:<base64url(JSON payload)>.<hex HMAC-SHA256>
```

```json
{
  "token": "<short-lived HS256 JWT>",
  "tokenType": "Bearer",
  "expiresAt": "<access-token expiry in ISO 8601>",
  "refreshToken": "<opaque one-time bearer value>",
  "refreshExpiresAt": "<refresh-token expiry in ISO 8601>"
}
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

`WALLET_TOKEN_TTL_SECONDS` controls the access JWT lifetime (default `3600`, one hour). `WALLET_REFRESH_TTL_SECONDS` controls each newly issued refresh token's lifetime (default `604800`, seven days). Both must be positive whole seconds and are bounded to one year. Access JWTs carry a session-family identifier so that family revocation can invalidate all still-live access tokens from that session.
- **Raw (`raw`)**: sign the exact UTF-8 bytes of the challenge string.
  Supported for existing clients and test helpers.

## Refresh and reuse detection
  ```ts
  const signature = keypair.sign(Buffer.from(challenge, 'utf-8'));
  ```

Send `POST /api/v1/auth/refresh` with JSON `{ "refreshToken": "…" }`. A successful response contains a newly issued access/refresh pair. The submitted refresh token is marked used and cannot be used again; store the newly returned refresh token and discard the previous value.
- **SEP-53 (`sep53`)**: sign the SEP-53 signed-message digest used by browser
  wallets such as Freighter:

If a consumed refresh token is presented again before it expires, the backend treats that as possible token theft and revokes the whole family. This invalidates refresh tokens in that family and causes family-bound access JWTs to fail authentication. Requests using unknown, expired, or revoked refresh tokens receive `401`. Refresh requests use the auth rate-limit policy and auth responses include `Cache-Control: no-store` and `Pragma: no-cache`.
  ```text
  digest = SHA-256("Stellar Signed Message:\n" + challenge)
  signature = keypair.sign(digest)
  ```

## Logout
Both signatures are submitted base64-encoded in the `signature` field.

Send `POST /api/v1/auth/logout` with a valid access bearer token. Logout revokes that access JWT by its `jti` and revokes its refresh family, invalidating the family's other access and refresh tokens as well. The response is `204 No Content`.
## 3. Token exchange

## State and deployment limits
`POST /api/v1/auth/token` accepts a JSON body:

Challenge nonce consumption, access-token revocations, and refresh-token state are kept in bounded in-memory stores, consistent with the rest of this backend. Refresh secrets are generated from cryptographically secure random bytes; only SHA-256 hashes of their raw values are stored, together with the family id, wallet address, expiry, and used state. The store fails closed on capacity exhaustion instead of evicting live refresh security state.
```json
{
  "address": "G...",
  "challenge": "talenttrust-auth:...",
  "signature": "<base64 ed25519 signature>",
  "signatureScheme": "raw"
}
```

This state is local to one process: it is lost on restart and is not shared across serverless instances or replicas. Therefore refresh rotation/reuse detection and logout revocation are reliable only when requests for a session reach the same live process. A multi-instance production deployment should replace these stores with an atomic shared durable implementation (for example, Redis with a compare-and-set/Lua rotation operation) before relying on cross-instance revocation guarantees.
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

For wallet-signature auth (`GET /api/v1/auth/challenge`, `POST /api/v1/auth/token`, and `POST /api/v1/auth/logout`), challenge nonces and revoked JWT `jti` entries are stored through the async `AuthStateStore` interface defined in [src/auth/revocation.ts](../src/auth/revocation.ts):

```ts
export interface AuthStateStore {
  markNonceUsed(nonce: string, ttlMs: number): Promise<boolean>;
  revoke(jti: string, untilMs: number): Promise<void>;
  isRevoked(jti: string): Promise<boolean>;
}
```

## Related implementation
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

- `src/auth/challenge.ts` builds, validates, and consumes wallet-signature challenges.
- `src/auth/jwt.ts` issues and verifies HS256 access JWTs.
- `src/auth/revocation.ts` contains the access-token revocation list and hashed refresh-family store.
- `src/auth/middleware.ts` checks access-token and family revocation.
- `src/app.ts` mounts the public challenge, token, refresh, and logout endpoints.
Any custom adapter can be verified against the shared-store contract test suite (`runAuthStateStoreContractTests`) in [tests/auth.test.ts](../tests/auth.test.ts).
