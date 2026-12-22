# Wallet authentication and refresh lifecycle

The backend authenticates Stellar wallets by challenge signature. A successful challenge exchange returns a short-lived HS256 access JWT and an opaque, single-use refresh token. Refresh tokens rotate on every successful refresh; reusing a consumed token revokes the entire token family.

## Sign in

1. Request `GET /api/v1/auth/challenge?address=G…` for a Stellar public address.
2. Sign the exact UTF-8 `challenge` string with the corresponding ed25519 wallet key.
3. Exchange the address, challenge, and Base64 signature at `POST /api/v1/auth/token`.
4. Keep the returned access token and refresh token securely. Send the access token as `Authorization: Bearer <token>` to protected routes. Submit the refresh token only to the refresh endpoint.

The token endpoint verifies the challenge HMAC, expiry, address, and wallet signature, then consumes the nonce to prevent replay. It creates a refresh-token family and returns:

```json
{
  "token": "<short-lived HS256 JWT>",
  "tokenType": "Bearer",
  "expiresAt": "<access-token expiry in ISO 8601>",
  "refreshToken": "<opaque one-time bearer value>",
  "refreshExpiresAt": "<refresh-token expiry in ISO 8601>"
}
```

`WALLET_TOKEN_TTL_SECONDS` controls the access JWT lifetime (default `3600`, one hour). `WALLET_REFRESH_TTL_SECONDS` controls each newly issued refresh token's lifetime (default `604800`, seven days). Both must be positive whole seconds and are bounded to one year. Access JWTs carry a session-family identifier so that family revocation can invalidate all still-live access tokens from that session.

## Refresh and reuse detection

Send `POST /api/v1/auth/refresh` with JSON `{ "refreshToken": "…" }`. A successful response contains a newly issued access/refresh pair. The submitted refresh token is marked used and cannot be used again; store the newly returned refresh token and discard the previous value.

If a consumed refresh token is presented again before it expires, the backend treats that as possible token theft and revokes the whole family. This invalidates refresh tokens in that family and causes family-bound access JWTs to fail authentication. Requests using unknown, expired, or revoked refresh tokens receive `401`. Refresh requests use the auth rate-limit policy and auth responses include `Cache-Control: no-store` and `Pragma: no-cache`.

## Logout

Send `POST /api/v1/auth/logout` with a valid access bearer token. Logout revokes that access JWT by its `jti` and revokes its refresh family, invalidating the family's other access and refresh tokens as well. The response is `204 No Content`.

## State and deployment limits

Challenge nonce consumption, access-token revocations, and refresh-token state are kept in bounded in-memory stores, consistent with the rest of this backend. Refresh secrets are generated from cryptographically secure random bytes; only SHA-256 hashes of their raw values are stored, together with the family id, wallet address, expiry, and used state. The store fails closed on capacity exhaustion instead of evicting live refresh security state.

This state is local to one process: it is lost on restart and is not shared across serverless instances or replicas. Therefore refresh rotation/reuse detection and logout revocation are reliable only when requests for a session reach the same live process. A multi-instance production deployment should replace these stores with an atomic shared durable implementation (for example, Redis with a compare-and-set/Lua rotation operation) before relying on cross-instance revocation guarantees.

## Related implementation

- `src/auth/challenge.ts` builds, validates, and consumes wallet-signature challenges.
- `src/auth/jwt.ts` issues and verifies HS256 access JWTs.
- `src/auth/revocation.ts` contains the access-token revocation list and hashed refresh-family store.
- `src/auth/middleware.ts` checks access-token and family revocation.
- `src/app.ts` mounts the public challenge, token, refresh, and logout endpoints.
