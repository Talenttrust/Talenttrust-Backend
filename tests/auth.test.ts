import request from 'supertest';
import { Keypair } from '@stellar/stellar-sdk';
import type { Application } from 'express';
import { createApp } from '../src/app';
import { config } from '../src/config';
import { EscrowStore, HttpError } from '../src/store';
import { authHeader, signChallenge } from './helpers/auth';
import { buildChallenge, verifyChallenge, consumeNonce, resetNonces, CHALLENGE_TTL_SECONDS } from '../src/auth/challenge';
import { verifyChallengeSignature } from '../src/auth/signature';
import { issueWalletToken, verifyWalletToken, WALLET_TOKEN_TTL } from '../src/auth/jwt';
import { TokenRevocationList, InMemoryAuthStateStore, type AuthStateStore } from '../src/auth/revocation';
import { randomBytes } from 'crypto';

const AUTH_SECRET = 'test-secret-must-be-at-least-32-bytes-long!!!';

/** Factory: create a fresh app + store with the test auth secret. */
function makeApp(now?: () => number) {
  const store = new EscrowStore();
  return { store, app: createApp({ store, authSecret: AUTH_SECRET, now }) };
}

async function issueTokenPair(keypair: Keypair, app: Application) {
  const address = keypair.publicKey();
  const challengeResponse = await request(app).get(`/api/v1/auth/challenge?address=${encodeURIComponent(address)}`);
  const { challenge } = challengeResponse.body as { challenge: string };
  const signature = Buffer.from(keypair.sign(Buffer.from(challenge, 'utf-8'))).toString('base64');
  const response = await request(app).post('/api/v1/auth/token').send({ address, challenge, signature });
  if (response.status !== 200) throw new Error(`Token issuance failed: ${JSON.stringify(response.body)}`);
  return response.body as {
    token: string;
    tokenType: string;
    expiresAt: string;
    refreshToken: string;
    refreshExpiresAt: string;
  };
}

describe('wallet-signature auth', () => {
  it('serves health and root', async () => {
    const { app } = makeApp();
    const h = await request(app).get('/health');
    expect(h.status).toBe(200);
    expect(h.body.status).toBe('ok');
    const root = await request(app).get('/');
    expect(root.status).toBe(200);
    expect(root.body.endpoints.length).toBeGreaterThan(5);
  });

  it('serves docs and openapi', async () => {
    const { app } = makeApp();
    expect((await request(app).get('/docs')).status).toBe(200);
    const spec = await request(app).get('/openapi.json');
    expect(spec.body.openapi).toBe('3.0.3');
  });

  // ---------------------------------------------------------------------------
  // Auth: challenge endpoint
  // ---------------------------------------------------------------------------

  describe('GET /api/v1/auth/challenge', () => {
    it('returns a signed challenge for a valid address', async () => {
      const { app } = makeApp();
      const kp = Keypair.random();
      const res = await request(app).get(`/api/v1/auth/challenge?address=${kp.publicKey()}`);
      expect(res.status).toBe(200);
      expect(res.body.address).toBe(kp.publicKey());
      expect(res.body.challenge).toMatch(/^talenttrust-auth:/);
      expect(res.body.expiresAt).toBeDefined();
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['pragma']).toBe('no-cache');
    });

    it('returns 400 for an invalid address', async () => {
      const { app } = makeApp();
      const res = await request(app).get('/api/v1/auth/challenge?address=not-a-stellar-address');
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('invalid_address');
      expect(res.headers['cache-control']).toBe('no-store');
    });

    it('returns 400 when address is missing', async () => {
      const { app } = makeApp();
      const res = await request(app).get('/api/v1/auth/challenge');
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('invalid_address');
    });
  });

  // ---------------------------------------------------------------------------
  // Auth: token endpoint
  // ---------------------------------------------------------------------------

  describe('POST /api/v1/auth/token', () => {
    it('issues a bearer token for a valid raw signature and reports raw', async () => {
      const { app } = makeApp();
      const kp = Keypair.random();
      const headers = await authHeader(kp, app);
      expect(headers.Authorization).toMatch(/^Bearer /);

      // Verify the token works on a protected route
      const contractsRes = await request(app).get('/api/v1/contracts');
      expect(contractsRes.status).toBe(200);

      const challengeRes = await request(app).get(`/api/v1/auth/challenge?address=${kp.publicKey()}`);
      const { challenge } = challengeRes.body;
      const signature = signChallenge(kp, challenge, 'raw');
      const res = await request(app)
        .post('/api/v1/auth/token')
        .send({ address: kp.publicKey(), challenge, signature });
      expect(res.status).toBe(200);
      expect(res.body.signatureScheme).toBe('raw');
    });

    it('issues a bearer token for a SEP-53 signed-message signature and reports sep53', async () => {
      const { app } = makeApp();
      const kp = Keypair.random();
      const challengeRes = await request(app).get(`/api/v1/auth/challenge?address=${kp.publicKey()}`);
      const { challenge } = challengeRes.body;
      const signature = signChallenge(kp, challenge, 'sep53');

      const res = await request(app)
        .post('/api/v1/auth/token')
        .send({ address: kp.publicKey(), challenge, signature });
      expect(res.status).toBe(200);
      expect(res.body.tokenType).toBe('Bearer');
      expect(res.body.token).toEqual(expect.any(String));
      expect(res.body.expiresAt).toEqual(expect.any(String));
      expect(res.body.signatureScheme).toBe('sep53');
    });

    it('signatureScheme=sep53 accepts a SEP-53 signature and rejects a raw signature', async () => {
      const { app } = makeApp();
      const kp = Keypair.random();
      const sepChallenge = (await request(app).get(`/api/v1/auth/challenge?address=${kp.publicKey()}`)).body.challenge;
      const sepSignature = signChallenge(kp, sepChallenge, 'sep53');
      const sepRes = await request(app)
        .post('/api/v1/auth/token')
        .send({ address: kp.publicKey(), challenge: sepChallenge, signature: sepSignature, signatureScheme: 'sep53' });
      expect(sepRes.status).toBe(200);
      expect(sepRes.body.signatureScheme).toBe('sep53');

      const rawChallenge = (await request(app).get(`/api/v1/auth/challenge?address=${kp.publicKey()}`)).body.challenge;
      const rawSignature = signChallenge(kp, rawChallenge, 'raw');
      const rawRes = await request(app)
        .post('/api/v1/auth/token')
        .send({ address: kp.publicKey(), challenge: rawChallenge, signature: rawSignature, signatureScheme: 'sep53' });
      expect(rawRes.status).toBe(401);
      expect(rawRes.body.error).toBe('invalid_signature');

      // The rejected attempt must not consume the challenge nonce.
      const rawResRetry = await request(app)
        .post('/api/v1/auth/token')
        .send({ address: kp.publicKey(), challenge: rawChallenge, signature: rawSignature, signatureScheme: 'raw' });
      expect(rawResRetry.status).toBe(200);
      expect(rawResRetry.body.signatureScheme).toBe('raw');
    });

    it('signatureScheme=raw rejects a SEP-53 signature', async () => {
      const { app } = makeApp();
      const kp = Keypair.random();
      const challenge = (await request(app).get(`/api/v1/auth/challenge?address=${kp.publicKey()}`)).body.challenge;
      const signature = signChallenge(kp, challenge, 'sep53');
      const res = await request(app)
        .post('/api/v1/auth/token')
        .send({ address: kp.publicKey(), challenge, signature, signatureScheme: 'raw' });
      expect(res.status).toBe(401);
      expect(res.body.error).toBe('invalid_signature');
    });

    it('returns 401 invalid_signature for a SEP-53 signature from the wrong key', async () => {
      const { app } = makeApp();
      const kp = Keypair.random();
      const other = Keypair.random();
      const challenge = (await request(app).get(`/api/v1/auth/challenge?address=${kp.publicKey()}`)).body.challenge;
      const signature = signChallenge(other, challenge, 'sep53');
      const res = await request(app)
        .post('/api/v1/auth/token')
        .send({ address: kp.publicKey(), challenge, signature });
      expect(res.status).toBe(401);
      expect(res.body.error).toBe('invalid_signature');
    });

    it('returns 400 invalid_signature_scheme for an unknown scheme', async () => {
      const { app } = makeApp();
      const kp = Keypair.random();
      const challenge = (await request(app).get(`/api/v1/auth/challenge?address=${kp.publicKey()}`)).body.challenge;
      const signature = signChallenge(kp, challenge, 'raw');
      const res = await request(app)
        .post('/api/v1/auth/token')
        .send({ address: kp.publicKey(), challenge, signature, signatureScheme: 'webauthn' });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('invalid_signature_scheme');
    });

    it('verifyChallengeSignature reports the matched scheme and honours restrictions', () => {
      const kp = Keypair.random();
      const challenge = 'talenttrust-auth:unit-test-challenge';
      const rawSig = signChallenge(kp, challenge, 'raw');
      const sep53Sig = signChallenge(kp, challenge, 'sep53');

      expect(verifyChallengeSignature(kp.publicKey(), challenge, rawSig)).toEqual({ ok: true, scheme: 'raw' });
      expect(verifyChallengeSignature(kp.publicKey(), challenge, sep53Sig)).toEqual({ ok: true, scheme: 'sep53' });
      expect(verifyChallengeSignature(kp.publicKey(), challenge, sep53Sig, 'sep53')).toEqual({ ok: true, scheme: 'sep53' });
      expect(verifyChallengeSignature(kp.publicKey(), challenge, rawSig, 'sep53')).toEqual({ ok: false, reason: 'invalid_signature' });
      expect(verifyChallengeSignature(kp.publicKey(), challenge, sep53Sig, 'raw')).toEqual({ ok: false, reason: 'invalid_signature' });
      expect(verifyChallengeSignature(Keypair.random().publicKey(), challenge, sep53Sig)).toEqual({
        ok: false,
        reason: 'invalid_signature',
      });
    });

    it('marks the token response no-store on success and error', async () => {
      const { app } = makeApp();
      const kp = Keypair.random();
      const challengeRes = await request(app).get(`/api/v1/auth/challenge?address=${kp.publicKey()}`);
      const { challenge } = challengeRes.body;
      const sig = Buffer.from(kp.sign(Buffer.from(challenge, 'utf-8'))).toString('base64');

      const ok = await request(app)
        .post('/api/v1/auth/token')
        .send({ address: kp.publicKey(), challenge, signature: sig });
      expect(ok.status).toBe(200);
      expect(ok.headers['cache-control']).toBe('no-store');
      expect(ok.headers['pragma']).toBe('no-cache');

      const bad = await request(app).post('/api/v1/auth/token').send({ address: kp.publicKey() });
      expect(bad.status).toBe(400);
      expect(bad.headers['cache-control']).toBe('no-store');
      expect(bad.headers['pragma']).toBe('no-cache');
    });

    it('returns 401 invalid_challenge for a tampered challenge', async () => {
      const { app } = makeApp();
      const kp = Keypair.random();
      const { challenge } = buildChallenge(kp.publicKey(), AUTH_SECRET);
      const tampered = challenge.slice(0, -4) + '0000';
      const sig = Buffer.from(kp.sign(Buffer.from(tampered, 'utf-8'))).toString('base64');
      const res = await request(app).post('/api/v1/auth/token').send({
        address: kp.publicKey(),
        challenge: tampered,
        signature: sig,
      });
      expect(res.status).toBe(401);
      expect(res.body.error).toBe('invalid_challenge');
    });

    it('returns 401 invalid_signature when signed by a different key', async () => {
      const { app } = makeApp();
      const kp = Keypair.random();
      const other = Keypair.random();
      const { challenge } = buildChallenge(kp.publicKey(), AUTH_SECRET);
      const sig = Buffer.from(other.sign(Buffer.from(challenge, 'utf-8'))).toString('base64');
      const res = await request(app).post('/api/v1/auth/token').send({
        address: kp.publicKey(),
        challenge,
        signature: sig,
      });
      expect(res.status).toBe(401);
      expect(res.body.error).toBe('invalid_signature');
    });

    it('returns 401 invalid_challenge when address A challenge is used for address B', async () => {
      const { app } = makeApp();
      const kpA = Keypair.random();
      const kpB = Keypair.random();
      const { challenge } = buildChallenge(kpA.publicKey(), AUTH_SECRET);
      const sig = Buffer.from(kpB.sign(Buffer.from(challenge, 'utf-8'))).toString('base64');
      const res = await request(app).post('/api/v1/auth/token').send({
        address: kpB.publicKey(),
        challenge,
        signature: sig,
      });
      expect(res.status).toBe(401);
      expect(res.body.error).toBe('invalid_challenge');
    });

    it('returns 401 challenge_replayed when a challenge is reused', async () => {
      const { app } = makeApp();
      const kp = Keypair.random();
      // First exchange succeeds
      const h1 = await authHeader(kp, app);
      expect(h1.Authorization).toMatch(/^Bearer /);

      // Build the same challenge again — but nonces are random, so we need
      // to capture the one used. Instead, just replay the same challenge string.
      const challengeRes = await request(app).get(`/api/v1/auth/challenge?address=${kp.publicKey()}`);
      const { challenge } = challengeRes.body;
      const sig = Buffer.from(kp.sign(Buffer.from(challenge, 'utf-8'))).toString('base64');

      // First use
      const r1 = await request(app).post('/api/v1/auth/token').send({
        address: kp.publicKey(),
        challenge,
        signature: sig,
      });
      expect(r1.status).toBe(200);

      // Replay
      const r2 = await request(app).post('/api/v1/auth/token').send({
        address: kp.publicKey(),
        challenge,
        signature: sig,
      });
      expect(r2.status).toBe(401);
      expect(r2.body.error).toBe('challenge_replayed');
    });

    it('returns 401 challenge_expired when the challenge is expired (fake timers)', async () => {
      resetNonces();
      let fakeNow = Date.now();
      const now = () => fakeNow;
      const { app } = makeApp(now);

      const kp = Keypair.random();
      const { challenge } = buildChallenge(kp.publicKey(), AUTH_SECRET, now);
      const sig = Buffer.from(kp.sign(Buffer.from(challenge, 'utf-8'))).toString('base64');

      // Advance past expiry (300s + 1s buffer)
      fakeNow = Date.now() + (CHALLENGE_TTL_SECONDS + 1) * 1000;

      const res = await request(app).post('/api/v1/auth/token').send({
        address: kp.publicKey(),
        challenge,
        signature: sig,
      });
      expect(res.status).toBe(401);
      expect(res.body.error).toBe('challenge_expired');
    });

    it('returns 400 for a missing signature', async () => {
      const { app } = makeApp();
      const kp = Keypair.random();
      const { challenge } = buildChallenge(kp.publicKey(), AUTH_SECRET);
      const res = await request(app).post('/api/v1/auth/token').send({
        address: kp.publicKey(),
        challenge,
      });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('invalid_signature');
    });
  });

  // ---------------------------------------------------------------------------
  // Auth: refresh rotation and family revocation
  // ---------------------------------------------------------------------------

  describe('POST /api/v1/auth/refresh', () => {
    it('uses the configured access and refresh TTLs for issuance and rotation', async () => {
      const previousAccessTtl = config.walletTokenTtlSeconds;
      const previousRefreshTtl = config.walletRefreshTtlSeconds;
      config.walletTokenTtlSeconds = 90;
      config.walletRefreshTtlSeconds = 600;
      try {
        const { app } = makeApp();
        const pair = await issueTokenPair(Keypair.random(), app);
        const claims = JSON.parse(Buffer.from(pair.token.split('.')[1], 'base64url').toString('utf8')) as { iat: number; exp: number };
        expect(claims.exp - claims.iat).toBe(90);
        expect(verifyWalletToken(pair.token, AUTH_SECRET).ok).toBe(true);
        const remainingRefreshSeconds = (new Date(pair.refreshExpiresAt).getTime() - Date.now()) / 1000;
        expect(remainingRefreshSeconds).toBeGreaterThan(599);
        expect(remainingRefreshSeconds).toBeLessThanOrEqual(600);

        const rotated = await request(app).post('/api/v1/auth/refresh').send({ refreshToken: pair.refreshToken }).expect(200);
        const rotatedRemainingSeconds = (new Date(rotated.body.refreshExpiresAt).getTime() - Date.now()) / 1000;
        expect(rotatedRemainingSeconds).toBeGreaterThan(599);
        expect(rotatedRemainingSeconds).toBeLessThanOrEqual(600);
      } finally {
        config.walletTokenTtlSeconds = previousAccessTtl;
        config.walletRefreshTtlSeconds = previousRefreshTtl;
      }
    });

    it('rotates a refresh token and returns a usable new access/refresh pair', async () => {
      const { app } = makeApp();
      const pair = await issueTokenPair(Keypair.random(), app);
      expect(pair.refreshToken).not.toContain('.');
      expect(new Date(pair.refreshExpiresAt).getTime()).toBeGreaterThan(new Date(pair.expiresAt).getTime());

      const response = await request(app).post('/api/v1/auth/refresh').send({ refreshToken: pair.refreshToken });
      expect(response.status).toBe(200);
      expect(response.body.token).not.toBe(pair.token);
      expect(response.body.refreshToken).not.toBe(pair.refreshToken);
      expect(response.body.tokenType).toBe('Bearer');
      const created = await request(app)
        .post('/api/v1/contracts')
        .set('Authorization', `Bearer ${response.body.token}`)
        .send({ freelancer: Keypair.random().publicKey(), milestones: [{ amount: 100 }] });
      expect(created.status).toBe(201);
    });

    it('revokes the entire family when a consumed refresh token is reused', async () => {
      const { app } = makeApp();
      const pair = await issueTokenPair(Keypair.random(), app);
      const rotated = await request(app).post('/api/v1/auth/refresh').send({ refreshToken: pair.refreshToken }).expect(200);

      const replay = await request(app).post('/api/v1/auth/refresh').send({ refreshToken: pair.refreshToken });
      expect(replay.status).toBe(401);
      expect(replay.body.error).toBe('refresh_token_reused');
      const protectedRequest = await request(app)
        .post('/api/v1/contracts')
        .set('Authorization', `Bearer ${rotated.body.token}`)
        .send({ freelancer: Keypair.random().publicKey(), milestones: [{ amount: 100 }] });
      expect(protectedRequest.status).toBe(401);
    });

    it('rejects an expired refresh token', async () => {
      let nowMs = Date.now();
      const { app } = makeApp(() => nowMs);
      const pair = await issueTokenPair(Keypair.random(), app);
      nowMs += (7 * 24 * 60 * 60 + 1) * 1000;
      const response = await request(app).post('/api/v1/auth/refresh').send({ refreshToken: pair.refreshToken });
      expect(response.status).toBe(401);
      expect(response.body.error).toBe('invalid_refresh_token');
    });

    it('revokes the refresh family on logout', async () => {
      const { app } = makeApp();
      const pair = await issueTokenPair(Keypair.random(), app);
      const rotated = await request(app).post('/api/v1/auth/refresh').send({ refreshToken: pair.refreshToken }).expect(200);

      await request(app).post('/api/v1/auth/logout').set('Authorization', `Bearer ${pair.token}`).expect(204);
      const refreshAgain = await request(app).post('/api/v1/auth/refresh').send({ refreshToken: rotated.body.refreshToken });
      expect(refreshAgain.status).toBe(401);
      const accessAgain = await request(app)
        .post('/api/v1/contracts')
        .set('Authorization', `Bearer ${rotated.body.token}`)
        .send({ freelancer: Keypair.random().publicKey(), milestones: [{ amount: 100 }] });
      expect(accessAgain.status).toBe(401);
    });

    it('uses no-store headers for successful and failed refresh responses', async () => {
      const { app } = makeApp();
      const pair = await issueTokenPair(Keypair.random(), app);
      const success = await request(app).post('/api/v1/auth/refresh').send({ refreshToken: pair.refreshToken });
      expect(success.status).toBe(200);
      expect(success.headers['cache-control']).toBe('no-store');
      expect(success.headers.pragma).toBe('no-cache');

      const failure = await request(app).post('/api/v1/auth/refresh').send({});
      expect(failure.status).toBe(400);
      expect(failure.headers['cache-control']).toBe('no-store');
      expect(failure.headers.pragma).toBe('no-cache');
    });
  });

  // ---------------------------------------------------------------------------
  // Auth: middleware (requireAuth)
  // ---------------------------------------------------------------------------

  describe('requireAuth middleware', () => {
    it('returns 401 when no Authorization header is present', async () => {
      const { app } = makeApp();
      const res = await request(app).post('/api/v1/contracts').send({
        freelancer: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGTVYY',
        milestones: [{ amount: 100 }],
      });
      expect(res.status).toBe(401);
      expect(res.body.error).toBe('unauthorized');
      expect(res.headers['www-authenticate']).toBe('Bearer');
    });

    it('returns 401 for a malformed Authorization header', async () => {
      const { app } = makeApp();
      const res = await request(app)
        .post('/api/v1/contracts')
        .set('Authorization', 'NotBearer abc')
        .send({ freelancer: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGTVYY', milestones: [{ amount: 100 }] });
      expect(res.status).toBe(401);
      expect(res.body.error).toBe('unauthorized');
    });

    it('returns 401 for an expired JWT', async () => {
      let fakeNow = Date.now();
      const now = () => fakeNow;
      const { app } = makeApp(now);

      const kp = Keypair.random();
      // Issue token at "now"
      const { token } = issueWalletToken(kp.publicKey(), AUTH_SECRET, now);

      // Advance past JWT expiry (1 hour + 1s)
      fakeNow = Date.now() + (WALLET_TOKEN_TTL + 1) * 1000;

      const res = await request(app)
        .post('/api/v1/contracts')
        .set('Authorization', `Bearer ${token}`)
        .send({ freelancer: Keypair.random().publicKey(), milestones: [{ amount: 100 }] });
      expect(res.status).toBe(401);
      expect(res.body.error).toBe('unauthorized');
    });

    it('returns 401 for an alg:none JWT', async () => {
      const { app } = makeApp();
      // Craft a JWT with alg: none
      const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
      const payload = Buffer.from(JSON.stringify({ sub: 'GTEST', iat: 1, exp: 9999999999, jti: 'x' })).toString(
        'base64url',
      );
      const forged = `${header}.${payload}.`;
      const res = await request(app)
        .post('/api/v1/contracts')
        .set('Authorization', `Bearer ${forged}`)
        .send({ freelancer: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGTVYY', milestones: [{ amount: 100 }] });
      expect(res.status).toBe(401);
    });

    it('returns 401 for a JWT signed with a different secret', async () => {
      const { app } = makeApp();
      const kp = Keypair.random();
      const { token } = issueWalletToken(kp.publicKey(), 'wrong-secret-also-32-bytes-long-xxxxxx!!!');
      const res = await request(app)
        .post('/api/v1/contracts')
        .set('Authorization', `Bearer ${token}`)
        .send({ freelancer: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGTVYY', milestones: [{ amount: 100 }] });
      expect(res.status).toBe(401);
    });
  });

  // ---------------------------------------------------------------------------
  // Contract lifecycle with auth
  // ---------------------------------------------------------------------------

  describe('POST /api/v1/contracts (create)', () => {
    it('requires auth (401 without token)', async () => {
      const { app } = makeApp();
      const res = await request(app).post('/api/v1/contracts').send({
        freelancer: Keypair.random().publicKey(),
        milestones: [{ amount: 100 }],
      });
      expect(res.status).toBe(401);
    });

    it('403 when authenticated address ≠ body.client', async () => {
      const { app } = makeApp();
      const kp = Keypair.random();
      const other = Keypair.random().publicKey();
      const headers = await authHeader(kp, app);
      const res = await request(app)
        .post('/api/v1/contracts')
        .set(headers)
        .send({ client: other, freelancer: Keypair.random().publicKey(), milestones: [{ amount: 100 }] });
      expect(res.status).toBe(403);
      expect(res.body.error).toBe('forbidden');
    });

    it('201 when authenticated address equals body.client', async () => {
      const { app } = makeApp();
      const kp = Keypair.random();
      const freelancer = Keypair.random().publicKey();
      const headers = await authHeader(kp, app);
      const res = await request(app)
        .post('/api/v1/contracts')
        .set(headers)
        .send({ client: kp.publicKey(), freelancer, milestones: [{ amount: 100 }] });
      expect(res.status).toBe(201);
      expect(res.body.client).toBe(kp.publicKey());
      expect(res.body.freelancer).toBe(freelancer);
    });

    it('201 and forces client to authenticated address even if body.client is omitted', async () => {
      const { app } = makeApp();
      const kp = Keypair.random();
      const headers = await authHeader(kp, app);
      const res = await request(app)
        .post('/api/v1/contracts')
        .set(headers)
        .send({ freelancer: Keypair.random().publicKey(), milestones: [{ amount: 100 }] });
      expect(res.status).toBe(201);
      expect(res.body.client).toBe(kp.publicKey());
    });
  });

  describe('POST /api/v1/contracts/:id/deposit', () => {
    it('401 without token', async () => {
      const { app } = makeApp();
      const res = await request(app).post('/api/v1/contracts/1/deposit').send({ amount: 100 });
      expect(res.status).toBe(401);
    });

    it('403 when caller is not the client', async () => {
      const { app, store } = makeApp();
      const client = Keypair.random();
      const freelancer = Keypair.random();
      const c = store.create({ client: client.publicKey(), freelancer: freelancer.publicKey(), milestones: [{ amount: 100 }] });
      const wrongHeaders = await authHeader(Keypair.random(), app);
      const res = await request(app)
        .post(`/api/v1/contracts/${c.id}/deposit`)
        .set(wrongHeaders)
        .send({ amount: 100 });
      expect(res.status).toBe(403);
      expect(res.body.error).toBe('forbidden');
    });

    it('200 when caller is the client', async () => {
      const { app, store } = makeApp();
      const client = Keypair.random();
      const freelancer = Keypair.random();
      const c = store.create({ client: client.publicKey(), freelancer: freelancer.publicKey(), milestones: [{ amount: 100 }] });
      const headers = await authHeader(client, app);
      const res = await request(app).post(`/api/v1/contracts/${c.id}/deposit`).set(headers).send({ amount: 100 });
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('Funded');
    });
  });

  describe('POST /api/v1/contracts/:id/milestones/:index/release', () => {
    it('401 without token', async () => {
      const { app } = makeApp();
      const res = await request(app).post('/api/v1/contracts/1/milestones/0/release');
      expect(res.status).toBe(401);
    });

    it('403 when caller is a freelancer (not the client)', async () => {
      const { app, store } = makeApp();
      const client = Keypair.random();
      const freelancer = Keypair.random();
      const c = store.create({ client: client.publicKey(), freelancer: freelancer.publicKey(), milestones: [{ amount: 100 }] });
      store.deposit(c.id, 100, client.publicKey());
      const freelancerHeaders = await authHeader(freelancer, app);
      const res = await request(app)
        .post(`/api/v1/contracts/${c.id}/milestones/0/release`)
        .set(freelancerHeaders);
      expect(res.status).toBe(403);
      expect(res.body.error).toBe('forbidden');
    });

    it('200 when caller is the client', async () => {
      const { app, store } = makeApp();
      const client = Keypair.random();
      const freelancer = Keypair.random();
      const c = store.create({ client: client.publicKey(), freelancer: freelancer.publicKey(), milestones: [{ amount: 100 }] });
      store.deposit(c.id, 100, client.publicKey());
      const headers = await authHeader(client, app);
      const res = await request(app).post(`/api/v1/contracts/${c.id}/milestones/0/release`).set(headers);
      expect(res.status).toBe(200);
      expect(res.body.milestones[0].released).toBe(true);
    });
  });

  describe('POST /api/v1/contracts/:id/dispute', () => {
    it('401 without token', async () => {
      const { app } = makeApp();
      const res = await request(app).post('/api/v1/contracts/1/dispute').send({ reason: 'x' });
      expect(res.status).toBe(401);
    });

    it('403 when caller is neither client nor freelancer', async () => {
      const { app, store } = makeApp();
      const client = Keypair.random();
      const freelancer = Keypair.random();
      const c = store.create({ client: client.publicKey(), freelancer: freelancer.publicKey(), milestones: [{ amount: 100 }] });
      store.deposit(c.id, 100, client.publicKey());
      const wrongHeaders = await authHeader(Keypair.random(), app);
      const res = await request(app).post(`/api/v1/contracts/${c.id}/dispute`).set(wrongHeaders).send({ reason: 'x' });
      expect(res.status).toBe(403);
      expect(res.body.error).toBe('forbidden');
    });

    it('403 when body raisedBy differs from token subject', async () => {
      const { app, store } = makeApp();
      const client = Keypair.random();
      const freelancer = Keypair.random();
      const c = store.create({ client: client.publicKey(), freelancer: freelancer.publicKey(), milestones: [{ amount: 100 }] });
      store.deposit(c.id, 100, client.publicKey());
      const headers = await authHeader(client, app);
      const res = await request(app)
        .post(`/api/v1/contracts/${c.id}/dispute`)
        .set(headers)
        .send({ raisedBy: freelancer.publicKey(), reason: 'late' });
      expect(res.status).toBe(403);
      expect(res.body.error).toBe('forbidden');
    });

    it('200 when caller is the client (no raisedBy in body)', async () => {
      const { app, store } = makeApp();
      const client = Keypair.random();
      const freelancer = Keypair.random();
      const c = store.create({ client: client.publicKey(), freelancer: freelancer.publicKey(), milestones: [{ amount: 100 }] });
      store.deposit(c.id, 100, client.publicKey());
      const headers = await authHeader(client, app);
      const res = await request(app).post(`/api/v1/contracts/${c.id}/dispute`).set(headers).send({ reason: 'late' });
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('Disputed');
      expect(res.body.dispute.raisedBy).toBe(client.publicKey());
    });

    it('200 when caller is the freelancer (no raisedBy in body)', async () => {
      const { app, store } = makeApp();
      const client = Keypair.random();
      const freelancer = Keypair.random();
      const c = store.create({ client: client.publicKey(), freelancer: freelancer.publicKey(), milestones: [{ amount: 100 }] });
      store.deposit(c.id, 100, client.publicKey());
      const headers = await authHeader(freelancer, app);
      const res = await request(app).post(`/api/v1/contracts/${c.id}/dispute`).set(headers).send({ reason: 'unpaid' });
      expect(res.status).toBe(200);
      expect(res.body.dispute.raisedBy).toBe(freelancer.publicKey());
    });

    it('200 when body raisedBy matches the token subject', async () => {
      const { app, store } = makeApp();
      const client = Keypair.random();
      const freelancer = Keypair.random();
      const c = store.create({ client: client.publicKey(), freelancer: freelancer.publicKey(), milestones: [{ amount: 100 }] });
      store.deposit(c.id, 100, client.publicKey());
      const headers = await authHeader(client, app);
      const res = await request(app)
        .post(`/api/v1/contracts/${c.id}/dispute`)
        .set(headers)
        .send({ raisedBy: client.publicKey(), reason: 'late' });
      expect(res.status).toBe(200);
      expect(res.body.dispute.raisedBy).toBe(client.publicKey());
    });
  });

  describe('POST /api/v1/contracts/:id/cancel', () => {
    it('401 without token', async () => {
      const { app } = makeApp();
      const res = await request(app).post('/api/v1/contracts/1/cancel');
      expect(res.status).toBe(401);
    });

    it('403 when caller is not the client', async () => {
      const { app, store } = makeApp();
      const client = Keypair.random();
      const freelancer = Keypair.random();
      const c = store.create({ client: client.publicKey(), freelancer: freelancer.publicKey(), milestones: [{ amount: 100 }] });
      store.deposit(c.id, 100, client.publicKey());
      const wrongHeaders = await authHeader(freelancer, app);
      const res = await request(app).post(`/api/v1/contracts/${c.id}/cancel`).set(wrongHeaders);
      expect(res.status).toBe(403);
      expect(res.body.error).toBe('forbidden');
    });

    it('200 when caller is the client', async () => {
      const { app, store } = makeApp();
      const client = Keypair.random();
      const freelancer = Keypair.random();
      const c = store.create({ client: client.publicKey(), freelancer: freelancer.publicKey(), milestones: [{ amount: 100 }] });
      store.deposit(c.id, 100, client.publicKey());
      const headers = await authHeader(client, app);
      const res = await request(app).post(`/api/v1/contracts/${c.id}/cancel`).set(headers);
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('Cancelled');
    });
  });

  describe('POST /api/v1/contracts/:id/reputation', () => {
    it('401 without token', async () => {
      const { app } = makeApp();
      const res = await request(app).post('/api/v1/contracts/1/reputation').send({ rating: 5 });
      expect(res.status).toBe(401);
    });

    it('403 when caller is not the client', async () => {
      const { app, store } = makeApp();
      const client = Keypair.random();
      const freelancer = Keypair.random();
      const c = store.create({ client: client.publicKey(), freelancer: freelancer.publicKey(), milestones: [{ amount: 100 }] });
      store.deposit(c.id, 100, client.publicKey());
      store.release(c.id, 0, client.publicKey());
      const wrongHeaders = await authHeader(freelancer, app);
      const res = await request(app).post(`/api/v1/contracts/${c.id}/reputation`).set(wrongHeaders).send({ rating: 5 });
      expect(res.status).toBe(403);
      expect(res.body.error).toBe('forbidden');
    });

    it('200 when caller is the client (completed contract)', async () => {
      const { app, store } = makeApp();
      const client = Keypair.random();
      const freelancer = Keypair.random();
      const c = store.create({ client: client.publicKey(), freelancer: freelancer.publicKey(), milestones: [{ amount: 100 }] });
      store.deposit(c.id, 100, client.publicKey());
      store.release(c.id, 0, client.publicKey());
      const headers = await authHeader(client, app);
      const res = await request(app).post(`/api/v1/contracts/${c.id}/reputation`).set(headers).send({ rating: 5 });
      expect(res.status).toBe(200);
      expect(res.body.averageRating).toBe(5);
    });
  });

  // ---------------------------------------------------------------------------
  // Full authenticated lifecycle
  // ---------------------------------------------------------------------------

  describe('full authenticated escrow lifecycle', () => {
    it('runs challenge → sign → token → create → deposit → release → rate', async () => {
      const { app, store } = makeApp();
      const client = Keypair.random();
      const freelancer = Keypair.random();
      const headers = await authHeader(client, app);

      // Create
      const created = await request(app)
        .post('/api/v1/contracts')
        .set(headers)
        .send({ client: client.publicKey(), freelancer: freelancer.publicKey(), milestones: [{ amount: 100 }, { amount: 50 }] });
      expect(created.status).toBe(201);
      const cid = created.body.id;

      // Deposit
      const funded = await request(app).post(`/api/v1/contracts/${cid}/deposit`).set(headers).send({ amount: 150 });
      expect(funded.status).toBe(200);
      expect(funded.body.status).toBe('Funded');

      // Release milestones
      const r1 = await request(app).post(`/api/v1/contracts/${cid}/milestones/0/release`).set(headers);
      expect(r1.status).toBe(200);
      const r2 = await request(app).post(`/api/v1/contracts/${cid}/milestones/1/release`).set(headers);
      expect(r2.status).toBe(200);
      expect(r2.body.status).toBe('Completed');

      // Rate
      const rep = await request(app).post(`/api/v1/contracts/${cid}/reputation`).set(headers).send({ rating: 4 });
      expect(rep.status).toBe(200);
      expect(rep.body.averageRating).toBe(4);
    });
  });

  // ---------------------------------------------------------------------------
  // OpenAPI spec
  // ---------------------------------------------------------------------------

  describe('OpenAPI', () => {
    it('declares a bearerAuth security scheme', async () => {
      const { app } = makeApp();
      const spec = await request(app).get('/openapi.json');
      expect(spec.body.components.securitySchemes.bearerAuth).toBeDefined();
      expect(spec.body.components.securitySchemes.bearerAuth.type).toBe('http');
      expect(spec.body.components.securitySchemes.bearerAuth.scheme).toBe('bearer');
    });

    it('applies bearerAuth to protected operations', async () => {
      const { app } = makeApp();
      const spec = await request(app).get('/openapi.json');
      const paths = spec.body.paths;
      // Protected operations
      const protectedOps = [
        ['/api/v1/contracts', 'post'],
        ['/api/v1/contracts/{id}/deposit', 'post'],
        ['/api/v1/contracts/{id}/milestones/{index}/release', 'post'],
        ['/api/v1/contracts/{id}/dispute', 'post'],
        ['/api/v1/contracts/{id}/cancel', 'post'],
        ['/api/v1/contracts/{id}/reputation', 'post'],
      ];
      for (const [path, method] of protectedOps) {
        expect(paths[path]?.[method]?.security).toEqual([{ bearerAuth: [] }]);
      }
    });

    it('documents the auth challenge and token routes', async () => {
      const { app } = makeApp();
      const spec = await request(app).get('/openapi.json');
      expect(spec.body.paths['/api/v1/auth/challenge']?.get).toBeDefined();
      expect(spec.body.paths['/api/v1/auth/token']?.post).toBeDefined();
      expect(spec.body.paths['/api/v1/auth/refresh']?.post).toBeDefined();
      expect(spec.body.components.schemas.TokenResponse.required).toContain('refreshToken');
    });
  });

  // ---------------------------------------------------------------------------
  // Unit tests for auth primitives
  // ---------------------------------------------------------------------------

  describe('challenge module', () => {
    beforeEach(() => resetNonces());

    it('buildChallenge produces a verifiable challenge', async () => {
      const addr = Keypair.random().publicKey();
      const { challenge, expiresAt } = buildChallenge(addr, AUTH_SECRET);
      expect(challenge).toMatch(/^talenttrust-auth:/);
      const result = await verifyChallenge(challenge, addr, AUTH_SECRET);
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.payload.address).toBe(addr);
        expect(result.payload.aud).toBe('talenttrust-api');
      }
      expect(new Date(expiresAt).getTime()).toBeGreaterThan(Date.now());
    });

    it('verifyChallenge rejects a tampered HMAC', async () => {
      const addr = Keypair.random().publicKey();
      const { challenge } = buildChallenge(addr, AUTH_SECRET);
      const tampered = challenge.slice(0, -4) + '0000';
      expect((await verifyChallenge(tampered, addr, AUTH_SECRET)).ok).toBe(false);
    });

    it('verifyChallenge rejects address mismatch', async () => {
      const addrA = Keypair.random().publicKey();
      const addrB = Keypair.random().publicKey();
      const { challenge } = buildChallenge(addrA, AUTH_SECRET);
      expect((await verifyChallenge(challenge, addrB, AUTH_SECRET)).ok).toBe(false);
    });

    it('verifyChallenge rejects expired challenge', async () => {
      let now = 1_000_000;
      const { challenge } = buildChallenge(Keypair.random().publicKey(), AUTH_SECRET, () => now);
      now += (CHALLENGE_TTL_SECONDS + 1) * 1000;
      const result = await verifyChallenge(challenge, Keypair.random().publicKey(), AUTH_SECRET, () => now);
      expect(result.ok).toBe(false);
    });

    it('verifyChallenge rejects expired challenge (same address)', async () => {
      const addr = Keypair.random().publicKey();
      let now = 1_000_000;
      const { challenge } = buildChallenge(addr, AUTH_SECRET, () => now);
      now += (CHALLENGE_TTL_SECONDS + 1) * 1000;
      const result = await verifyChallenge(challenge, addr, AUTH_SECRET, () => now);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toBe('challenge_expired');
    });

    it('verifyChallenge rejects replayed nonce', async () => {
      const addr = Keypair.random().publicKey();
      const { challenge } = buildChallenge(addr, AUTH_SECRET);
      const r1 = await verifyChallenge(challenge, addr, AUTH_SECRET);
      expect(r1.ok).toBe(true);
      if (r1.ok) expect(await consumeNonce(r1.payload.nonce)).toBe(true);
      const r2 = await verifyChallenge(challenge, addr, AUTH_SECRET);
      expect(r2.ok).toBe(false);
      if (!r2.ok) expect(r2.error).toBe('challenge_replayed');
    });

    it('verifyChallenge with consume: true atomically consumes the nonce', async () => {
      const addr = Keypair.random().publicKey();
      const { challenge } = buildChallenge(addr, AUTH_SECRET);
      const store = new InMemoryAuthStateStore();
      const [r1, r2] = await Promise.all([
        verifyChallenge(challenge, addr, AUTH_SECRET, Date.now, { store, consume: true }),
        verifyChallenge(challenge, addr, AUTH_SECRET, Date.now, { store, consume: true }),
      ]);
      const okCount = [r1, r2].filter((r) => r.ok).length;
      const replayCount = [r1, r2].filter((r) => !r.ok && r.error === 'challenge_replayed').length;
      expect(okCount).toBe(1);
      expect(replayCount).toBe(1);
    });
  });

  describe('jwt module', () => {
    it('issueWalletToken produces a verifiable token', () => {
      const addr = Keypair.random().publicKey();
      const { token } = issueWalletToken(addr, AUTH_SECRET);
      const result = verifyWalletToken(token, AUTH_SECRET);
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.address).toBe(addr);
    });

    it('verifyWalletToken rejects alg:none', () => {
      const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
      const payload = Buffer.from(JSON.stringify({ sub: 'GTEST', iat: 1, exp: 9999999999, jti: 'x' })).toString(
        'base64url',
      );
      const forged = `${header}.${payload}.`;
      expect(verifyWalletToken(forged, AUTH_SECRET).ok).toBe(false);
    });

    it('verifyWalletToken rejects a token signed with a different secret', () => {
      const addr = Keypair.random().publicKey();
      const { token } = issueWalletToken(addr, 'other-secret-32-bytes-long-xxxxxxxxxxxx');
      expect(verifyWalletToken(token, AUTH_SECRET).ok).toBe(false);
    });

    it('verifyWalletToken rejects an expired token', () => {
      let now = 1_000_000;
      const addr = Keypair.random().publicKey();
      const { token } = issueWalletToken(addr, AUTH_SECRET, () => now);
      now += (WALLET_TOKEN_TTL + 1) * 1000;
      expect(verifyWalletToken(token, AUTH_SECRET, () => now).ok).toBe(false);
    });

    it('verifyWalletToken rejects a malformed token (not 3 parts)', () => {
      expect(verifyWalletToken('a.b', AUTH_SECRET).ok).toBe(false);
      expect(verifyWalletToken('a.b.c.d', AUTH_SECRET).ok).toBe(false);
    });

    it('verifyWalletToken rejects a token with empty sub', () => {
      const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
      const payload = Buffer.from(JSON.stringify({ sub: '', iat: 1, exp: 9999999999, jti: 'x' })).toString('base64url');
      const signingInput = `${header}.${payload}`;
      const sig = require('crypto').createHmac('sha256', AUTH_SECRET).update(signingInput).digest('base64url');
      const token = `${signingInput}.${sig}`;
      expect(verifyWalletToken(token, AUTH_SECRET).ok).toBe(false);
    });

    it('verifyWalletToken rejects a token without iat', () => {
      const now = 1_000_000;
      const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
      const payload = Buffer.from(JSON.stringify({ sub: 'GTEST', exp: now + 3600, jti: 'x' })).toString('base64url');
      const signingInput = `${header}.${payload}`;
      const sig = require('crypto').createHmac('sha256', AUTH_SECRET).update(signingInput).digest('base64url');
      const token = `${signingInput}.${sig}`;
      expect(verifyWalletToken(token, AUTH_SECRET, () => now).ok).toBe(false);
    });

    it('verifyWalletToken rejects a token without jti', () => {
      const now = 1_000_000;
      const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
      const payload = Buffer.from(JSON.stringify({ sub: 'GTEST', iat: now, exp: now + 3600 })).toString('base64url');
      const signingInput = `${header}.${payload}`;
      const sig = require('crypto').createHmac('sha256', AUTH_SECRET).update(signingInput).digest('base64url');
      const token = `${signingInput}.${sig}`;
      expect(verifyWalletToken(token, AUTH_SECRET, () => now * 1000).ok).toBe(false);
    });

    it('verifyWalletToken rejects a token with empty jti', () => {
      const now = 1_000_000;
      const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
      const payload = Buffer.from(JSON.stringify({ sub: 'GTEST', iat: now, exp: now + 3600, jti: '' })).toString('base64url');
      const signingInput = `${header}.${payload}`;
      const sig = require('crypto').createHmac('sha256', AUTH_SECRET).update(signingInput).digest('base64url');
      const token = `${signingInput}.${sig}`;
      expect(verifyWalletToken(token, AUTH_SECRET, () => now * 1000).ok).toBe(false);
    });

    it('verifyWalletToken rejects a token with iat more than 60s in the future', () => {
      const now = 1_000_000;
      const iat = now + 61; // 61 seconds in the future
      const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
      const payload = Buffer.from(JSON.stringify({ sub: 'GTEST', iat, exp: iat + 3600, jti: 'x' })).toString('base64url');
      const signingInput = `${header}.${payload}`;
      const sig = require('crypto').createHmac('sha256', AUTH_SECRET).update(signingInput).digest('base64url');
      const token = `${signingInput}.${sig}`;
      expect(verifyWalletToken(token, AUTH_SECRET, () => now * 1000).ok).toBe(false);
    });

    it('verifyWalletToken accepts a token with iat exactly 60s in the future (clock skew)', () => {
      const now = 1_000_000;
      const iat = now + 60; // exactly 60 seconds in the future
      const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
      const payload = Buffer.from(JSON.stringify({ sub: 'GTEST', iat, exp: iat + 3600, jti: 'x' })).toString('base64url');
      const signingInput = `${header}.${payload}`;
      const sig = require('crypto').createHmac('sha256', AUTH_SECRET).update(signingInput).digest('base64url');
      const token = `${signingInput}.${sig}`;
      expect(verifyWalletToken(token, AUTH_SECRET, () => now * 1000).ok).toBe(true);
    });

    it('verifyWalletToken rejects a token with lifetime exceeding WALLET_TOKEN_TTL', () => {
      const now = 1_000_000;
      const iat = now;
      const exp = iat + WALLET_TOKEN_TTL + 1; // 1 second over limit
      const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
      const payload = Buffer.from(JSON.stringify({ sub: 'GTEST', iat, exp, jti: 'x' })).toString('base64url');
      const signingInput = `${header}.${payload}`;
      const sig = require('crypto').createHmac('sha256', AUTH_SECRET).update(signingInput).digest('base64url');
      const token = `${signingInput}.${sig}`;
      expect(verifyWalletToken(token, AUTH_SECRET, () => now * 1000).ok).toBe(false);
    });

    it('verifyWalletToken accepts a token with lifetime exactly WALLET_TOKEN_TTL', () => {
      const now = 1_000_000;
      const iat = now;
      const exp = iat + WALLET_TOKEN_TTL;
      const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
      const payload = Buffer.from(JSON.stringify({ sub: 'GTEST', iat, exp, jti: 'x' })).toString('base64url');
      const signingInput = `${header}.${payload}`;
      const sig = require('crypto').createHmac('sha256', AUTH_SECRET).update(signingInput).digest('base64url');
      const token = `${signingInput}.${sig}`;
      expect(verifyWalletToken(token, AUTH_SECRET, () => now * 1000).ok).toBe(true);
    });

    it('verifyWalletToken rejects a token with non-numeric iat', () => {
      const now = 1_000_000;
      const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
      const payload = Buffer.from(JSON.stringify({ sub: 'GTEST', iat: 'not-a-number', exp: now + 3600, jti: 'x' })).toString('base64url');
      const signingInput = `${header}.${payload}`;
      const sig = require('crypto').createHmac('sha256', AUTH_SECRET).update(signingInput).digest('base64url');
      const token = `${signingInput}.${sig}`;
      expect(verifyWalletToken(token, AUTH_SECRET, () => now * 1000).ok).toBe(false);
    });

    it('verifyWalletToken rejects a token with non-finite iat', () => {
      const now = 1_000_000;
      const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
      const payload = Buffer.from(JSON.stringify({ sub: 'GTEST', iat: Infinity, exp: now + 3600, jti: 'x' })).toString('base64url');
      const signingInput = `${header}.${payload}`;
      const sig = require('crypto').createHmac('sha256', AUTH_SECRET).update(signingInput).digest('base64url');
      const token = `${signingInput}.${sig}`;
      expect(verifyWalletToken(token, AUTH_SECRET, () => now * 1000).ok).toBe(false);
    });

    it('verifyWalletToken rejects a token with typ header that is not JWT', () => {
      const now = 1_000_000;
      const iat = now;
      const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWS' })).toString('base64url');
      const payload = Buffer.from(JSON.stringify({ sub: 'GTEST', iat, exp: iat + 3600, jti: 'x' })).toString('base64url');
      const signingInput = `${header}.${payload}`;
      const sig = require('crypto').createHmac('sha256', AUTH_SECRET).update(signingInput).digest('base64url');
      const token = `${signingInput}.${sig}`;
      expect(verifyWalletToken(token, AUTH_SECRET, () => now * 1000).ok).toBe(false);
    });

    it('verifyWalletToken accepts a freshly issued token', () => {
      const addr = Keypair.random().publicKey();
      const { token } = issueWalletToken(addr, AUTH_SECRET);
      const result = verifyWalletToken(token, AUTH_SECRET);
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.address).toBe(addr);
    });
  });
});

describe('POST /api/v1/auth/logout (wallet token revocation)', () => {
  const create = (app: ReturnType<typeof createApp>, authorization: string) =>
    request(app)
      .post('/api/v1/contracts')
      .set('Authorization', authorization)
      .send({ freelancer: Keypair.random().publicKey(), milestones: [{ amount: 100 }] });

  it('revokes the presented token: later use gets 401 with WWW-Authenticate', async () => {
    const { app } = makeApp();
    const { Authorization } = await authHeader(Keypair.random(), app);
    expect((await create(app, Authorization)).status).toBe(201);

    const logout = await request(app).post('/api/v1/auth/logout').set('Authorization', Authorization);
    expect(logout.status).toBe(204);
    expect(logout.headers['cache-control']).toBe('no-store');

    const after = await create(app, Authorization);
    expect(after.status).toBe(401);
    expect(after.body.error).toBe('unauthorized');
    expect(after.headers['www-authenticate']).toBe('Bearer');

    const again = await request(app).post('/api/v1/auth/logout').set('Authorization', Authorization);
    expect(again.status).toBe(401);
    expect(again.headers['www-authenticate']).toBe('Bearer');
  });

  it('keeps other tokens of the same wallet working', async () => {
    const { app } = makeApp();
    const kp = Keypair.random();
    const first = await authHeader(kp, app);
    const second = await authHeader(kp, app);
    expect(first.Authorization).not.toBe(second.Authorization);
    await request(app).post('/api/v1/auth/logout').set(first).expect(204);
    expect((await create(app, first.Authorization)).status).toBe(401);
    expect((await create(app, second.Authorization)).status).toBe(201);
  });

  it('requires a valid token, even when wallet auth is optional', async () => {
    const legacy = createApp({ store: new EscrowStore(), authSecret: AUTH_SECRET, authRequired: false });
    const missing = await request(legacy).post('/api/v1/auth/logout');
    expect(missing.status).toBe(401);
    expect(missing.headers['www-authenticate']).toBe('Bearer');
    expect((await request(legacy).post('/api/v1/auth/logout').set('Authorization', 'Bearer not.a.jwt')).status).toBe(401);
  });

  it('keeps the token revoked for its whole remaining lifetime', async () => {
    let nowMs = Date.now();
    const now = () => nowMs;
    const { app } = makeApp(now);
    const { token } = issueWalletToken(Keypair.random().publicKey(), AUTH_SECRET, now);
    const claims = verifyWalletToken(token, AUTH_SECRET, now);
    if (!claims.ok) throw new Error('expected a valid token');
    await request(app).post('/api/v1/auth/logout').set('Authorization', `Bearer ${token}`).expect(204);
    // Last instant at which the JWT itself would still be accepted.
    nowMs = claims.exp * 1000 + 999;
    expect(verifyWalletToken(token, AUTH_SECRET, now).ok).toBe(true);
    expect((await create(app, `Bearer ${token}`)).status).toBe(401);
  });

  it('lets revocation entries expire with the token', () => {
    let nowMs = Date.now();
    const now = () => nowMs;
    const { token } = issueWalletToken(Keypair.random().publicKey(), AUTH_SECRET, now);
    const claims = verifyWalletToken(token, AUTH_SECRET, now);
    if (!claims.ok) throw new Error('expected a valid token');
    const list = new TokenRevocationList({ now });
    list.revoke(claims.jti, (claims.exp + 1) * 1000);
    expect(list.isRevoked(claims.jti)).toBe(true);
    expect(list.size).toBe(1);
    nowMs = (claims.exp + 1) * 1000;
    expect(verifyWalletToken(token, AUTH_SECRET, now).ok).toBe(false);
    expect(list.isRevoked(claims.jti)).toBe(false);
    expect(list.size).toBe(0);
  });
});

describe('TokenRevocationList', () => {
  it('skips already-expired tokens and evicts the oldest entry beyond capacity', () => {
    let nowMs = 1_000;
    const list = new TokenRevocationList({ capacity: 2, now: () => nowMs });
    list.revoke('expired', 1_000);
    expect(list.isRevoked('expired')).toBe(false);
    list.revoke('a', 10_000);
    list.revoke('b', 10_000);
    list.revoke('c', 10_000);
    expect(list.isRevoked('a')).toBe(false);
    expect(list.isRevoked('b')).toBe(true);
    expect(list.isRevoked('c')).toBe(true);
    expect(list.size).toBe(2);
    nowMs = 10_000;
    expect(list.size).toBe(0);
  });

  it('exposes jti and exp from verifyWalletToken', () => {
    const { token } = issueWalletToken(Keypair.random().publicKey(), AUTH_SECRET);
    const result = verifyWalletToken(token, AUTH_SECRET);
    expect(result).toMatchObject({ ok: true, jti: expect.any(String), exp: expect.any(Number) });
  });
});

// ---------------------------------------------------------------------------
// Shared AuthStateStore contract test suite
// ---------------------------------------------------------------------------

/**
 * Contract test suite that every AuthStateStore adapter must pass.
 */
export function runAuthStateStoreContractTests(
  name: string,
  createStore: (now: () => number) => AuthStateStore,
) {
  describe(`AuthStateStore contract: ${name}`, () => {
    it('markNonceUsed returns true once and false on replay', async () => {
      const store = createStore(() => 1_000);
      expect(await store.markNonceUsed('nonce-1', 60_000)).toBe(true);
      expect(await store.markNonceUsed('nonce-1', 60_000)).toBe(false);
      expect(await store.markNonceUsed('nonce-2', 60_000)).toBe(true);
    });

    it('markNonceUsed is atomic under concurrent calls', async () => {
      const store = createStore(() => 1_000);
      const results = await Promise.all([
        store.markNonceUsed('race-nonce', 60_000),
        store.markNonceUsed('race-nonce', 60_000),
        store.markNonceUsed('race-nonce', 60_000),
      ]);
      expect(results.filter(Boolean)).toHaveLength(1);
      expect(results.filter((r) => !r)).toHaveLength(2);
    });

    it('markNonceUsed expires entries after ttlMs', async () => {
      let nowMs = 1_000;
      const store = createStore(() => nowMs);
      expect(await store.markNonceUsed('ttl-nonce', 5_000)).toBe(true);
      expect(await store.markNonceUsed('ttl-nonce', 5_000)).toBe(false);
      nowMs += 5_000;
      expect(await store.markNonceUsed('ttl-nonce', 5_000)).toBe(true);
    });

    it('revoke and isRevoked track jti until untilMs and expire afterward', async () => {
      let nowMs = 10_000;
      const store = createStore(() => nowMs);
      expect(await store.isRevoked('jti-1')).toBe(false);
      await store.revoke('jti-1', 20_000);
      expect(await store.isRevoked('jti-1')).toBe(true);
      expect(await store.isRevoked('jti-other')).toBe(false);
      nowMs = 20_000;
      expect(await store.isRevoked('jti-1')).toBe(false);
    });

    it('revoke ignores already-expired tokens', async () => {
      const store = createStore(() => 10_000);
      await store.revoke('jti-expired', 10_000);
      expect(await store.isRevoked('jti-expired')).toBe(false);
    });
  });
}

runAuthStateStoreContractTests('InMemoryAuthStateStore', (now) => new InMemoryAuthStateStore({ now }));

// ---------------------------------------------------------------------------
// Multi-instance shared AuthStateStore integration tests
// ---------------------------------------------------------------------------

describe('shared AuthStateStore across multiple app instances', () => {
  it('rejects a replayed challenge on a second app sharing the same store', async () => {
    const sharedStore = new InMemoryAuthStateStore();
    const appA = createApp({ store: new EscrowStore(), authSecret: AUTH_SECRET, authStateStore: sharedStore });
    const appB = createApp({ store: new EscrowStore(), authSecret: AUTH_SECRET, authStateStore: sharedStore });

    const kp = Keypair.random();
    const challengeRes = await request(appA).get(`/api/v1/auth/challenge?address=${kp.publicKey()}`);
    expect(challengeRes.status).toBe(200);
    const { challenge } = challengeRes.body;
    const signature = Buffer.from(kp.sign(Buffer.from(challenge, 'utf-8'))).toString('base64');

    const first = await request(appA).post('/api/v1/auth/token').send({
      address: kp.publicKey(),
      challenge,
      signature,
    });
    expect(first.status).toBe(200);
    expect(first.body.token).toBeDefined();

    const replayOnB = await request(appB).post('/api/v1/auth/token').send({
      address: kp.publicKey(),
      challenge,
      signature,
    });
    expect(replayOnB.status).toBe(401);
    expect(replayOnB.body.error).toBe('challenge_replayed');
  });

  it('rejects on app B a token revoked by logout on app A', async () => {
    const sharedStore = new InMemoryAuthStateStore();
    const appA = createApp({ store: new EscrowStore(), authSecret: AUTH_SECRET, authStateStore: sharedStore });
    const appB = createApp({ store: new EscrowStore(), authSecret: AUTH_SECRET, authStateStore: sharedStore });

    const kp = Keypair.random();
    const headers = await authHeader(kp, appA);

    // Token works on app B before logout
    const before = await request(appB)
      .post('/api/v1/contracts')
      .set(headers)
      .send({ freelancer: Keypair.random().publicKey(), milestones: [{ amount: 100 }] });
    expect(before.status).toBe(201);

    // Logout on app A
    const logout = await request(appA).post('/api/v1/auth/logout').set(headers);
    expect(logout.status).toBe(204);

    // Token is now rejected on app B
    const after = await request(appB)
      .post('/api/v1/contracts')
      .set(headers)
      .send({ freelancer: Keypair.random().publicKey(), milestones: [{ amount: 100 }] });
    expect(after.status).toBe(401);
    expect(after.body.error).toBe('unauthorized');
    expect(after.headers['www-authenticate']).toBe('Bearer');
  });

  it('consumes nonces atomically: two concurrent token requests with one challenge produce one token', async () => {
    // Async store that yields before resolving to expose any non-atomic check-then-set window
    const backing = new InMemoryAuthStateStore();
    const asyncStore: AuthStateStore = {
      async markNonceUsed(nonce, ttlMs) {
        const acquired = await backing.markNonceUsed(nonce, ttlMs);
        await new Promise((r) => setImmediate(r));
        return acquired;
      },
      async revoke(jti, untilMs) {
        await new Promise((r) => setImmediate(r));
        return backing.revoke(jti, untilMs);
      },
      async isRevoked(jti) {
        await new Promise((r) => setImmediate(r));
        return backing.isRevoked(jti);
      },
    };

    const app = createApp({ store: new EscrowStore(), authSecret: AUTH_SECRET, authStateStore: asyncStore });
    const kp = Keypair.random();
    const challengeRes = await request(app).get(`/api/v1/auth/challenge?address=${kp.publicKey()}`);
    const { challenge } = challengeRes.body;
    const signature = Buffer.from(kp.sign(Buffer.from(challenge, 'utf-8'))).toString('base64');

    const payload = { address: kp.publicKey(), challenge, signature };
    const [r1, r2] = await Promise.all([
      request(app).post('/api/v1/auth/token').send(payload),
      request(app).post('/api/v1/auth/token').send(payload),
    ]);

    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 401]);
    const failed = r1.status === 401 ? r1 : r2;
    expect(failed.body.error).toBe('challenge_replayed');
  });
});
