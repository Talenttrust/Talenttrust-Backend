import express from 'express';
import request from 'supertest';
import { createApp } from '../src/app';
import { EscrowStore } from '../src/store';
import { MemoryIdempotencyStore, StoredResponse, fingerprint, idempotency } from '../src/idempotency';
import { Keypair } from '@stellar/stellar-sdk';
import { authHeader } from './helpers/auth';

type App = ReturnType<typeof createApp>;
const parties = { client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGR5QI', freelancer: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGTVYY' };
const create = (app: App, milestones: unknown[] = [100]) =>
  request(app).post('/api/v1/contracts').send({ ...parties, milestones });
const entry = (over: Partial<StoredResponse> = {}): StoredResponse => ({
  fingerprint: 'f',
  status: 200,
  body: {},
  headers: {},
  createdAt: Date.now(),
  ...over,
});

/** Blocks inside set() until released, so a request stays "in flight". */
class GatedStore extends MemoryIdempotencyStore {
  entered: Promise<void>;
  release!: () => void;
  private enter!: () => void;
  private gate: Promise<void>;
  constructor() {
    super();
    this.entered = new Promise((r) => (this.enter = r));
    this.gate = new Promise((r) => (this.release = r));
  }
  async set(key: string, value: StoredResponse) {
    this.enter();
    await this.gate;
    return super.set(key, value);
  }
}

describe('Idempotency-Key', () => {
  let store: EscrowStore;
  let app: App;
  beforeEach(() => {
    store = new EscrowStore();
    app = createApp({ store });
  });
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('applies a retried deposit once and replays the response', async () => {
    const { body: c } = await create(app, [200]).expect(201);
    const url = `/api/v1/contracts/${c.id}/deposit`;
    const first = await request(app).post(url).set('Idempotency-Key', 'dep-1').send({ amount: 50 }).expect(200);
    const second = await request(app).post(url).set('Idempotency-Key', 'dep-1').send({ amount: 50 }).expect(200);
    expect(first.headers['idempotent-replayed']).toBeUndefined();
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(second.body).toEqual(first.body);
    expect(store.get(c.id).fundedAmount).toBe(50);
  });

  it('replays the exact ETag of an idempotent deposit', async () => {
    const { body: c } = await create(app, [200]).expect(201);
    const url = `/api/v1/contracts/${c.id}/deposit`;
    const first = await request(app).post(url).set('Idempotency-Key', 'etag-1').send({ amount: 50 }).expect(200);
    expect(first.headers.etag).toBeDefined();
    expect(first.headers['idempotent-replayed']).toBeUndefined();
    const second = await request(app).post(url).set('Idempotency-Key', 'etag-1').send({ amount: 50 }).expect(200);
    expect(second.headers.etag).toBe(first.headers.etag);
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(second.status).toBe(first.status);
    expect(second.body).toEqual(first.body);
    // No receipt was requested, so replay must not fabricate one.
    expect(second.headers.receipt).toBeUndefined();
  });

  it('replays the exact Receipt header of an idempotent ?receipt=true deposit', async () => {
    const { body: c } = await create(app, [200]).expect(201);
    const url = `/api/v1/contracts/${c.id}/deposit?receipt=true`;
    const first = await request(app).post(url).set('Idempotency-Key', 'receipt-1').send({ amount: 50 }).expect(200);
    expect(typeof first.headers.receipt).toBe('string');
    const second = await request(app).post(url).set('Idempotency-Key', 'receipt-1').send({ amount: 50 }).expect(200);
    expect(second.headers.receipt).toBe(first.headers.receipt);
    expect(second.headers.etag).toBe(first.headers.etag);
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(second.status).toBe(first.status);
    expect(second.body).toEqual(first.body);
  });

  it('replays a Location header captured from the original response', async () => {
    let calls = 0;
    const a = express();
    a.use(express.json());
    a.post('/api/v1/things', idempotency(new MemoryIdempotencyStore()), (_req, res) => {
      calls += 1;
      res.status(201).setHeader('Location', '/api/v1/things/1').json({ id: 1 });
    });
    const first = await request(a).post('/api/v1/things').set('Idempotency-Key', 'loc-1').expect(201);
    const second = await request(a).post('/api/v1/things').set('Idempotency-Key', 'loc-1').expect(201);
    expect(first.headers.location).toBe('/api/v1/things/1');
    expect(second.headers.location).toBe('/api/v1/things/1');
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(calls).toBe(1);
  });

  it('replays a snapshot, not the live contract state', async () => {
    const { body: c } = await create(app).expect(201);
    const url = `/api/v1/contracts/${c.id}/deposit`;
    const first = await request(app).post(url).set('Idempotency-Key', 'k').send({ amount: 50 }).expect(200);
    await request(app).post(url).send({ amount: 25 }).expect(200);
    const replay = await request(app).post(url).set('Idempotency-Key', 'k').send({ amount: 50 }).expect(200);
    expect(replay.body).toEqual(first.body);
    expect(replay.body.fundedAmount).toBe(50);
    expect(store.get(c.id).fundedAmount).toBe(75);
  });

  it('does not create a duplicate contract on retry', async () => {
    const a = await create(app).set('Idempotency-Key', 'c1').expect(201);
    const b = await create(app).set('Idempotency-Key', 'c1').expect(201);
    expect(b.headers['idempotent-replayed']).toBe('true');
    expect(b.body.id).toBe(a.body.id);
    expect(store.list()).toHaveLength(1);
  });

  it('keeps old behaviour without a key', async () => {
    const { body: c } = await create(app, [200]).expect(201);
    const url = `/api/v1/contracts/${c.id}/deposit`;
    await request(app).post(url).send({ amount: 50 }).expect(200);
    await request(app).post(url).send({ amount: 50 }).expect(200);
    expect(store.get(c.id).fundedAmount).toBe(100);
  });

  it('returns 422 when the key is reused with a different body', async () => {
    const { body: c } = await create(app, [200]).expect(201);
    const url = `/api/v1/contracts/${c.id}/deposit`;
    await request(app).post(url).set('Idempotency-Key', 'k').send({ amount: 50 }).expect(200);
    const r = await request(app).post(url).set('Idempotency-Key', 'k').send({ amount: 60 }).expect(422);
    expect(r.body.error).toBe('idempotency_key_reused');
    expect(store.get(c.id).fundedAmount).toBe(50);
  });

  it('scopes keys by path', async () => {
    const a = (await create(app, [100])).body;
    const b = (await create(app, [100])).body;
    await request(app).post(`/api/v1/contracts/${a.id}/deposit`).set('Idempotency-Key', 'k').send({ amount: 10 }).expect(200);
    const r = await request(app).post(`/api/v1/contracts/${b.id}/deposit`).set('Idempotency-Key', 'k').send({ amount: 10 }).expect(200);
    expect(r.headers['idempotent-replayed']).toBeUndefined();
    expect(store.get(b.id).fundedAmount).toBe(10);
  });

  it('returns 409 + Retry-After while the first request is in flight', async () => {
    const gated = new GatedStore();
    const gatedApp = createApp({ store, idempotencyStore: gated });
    const first = create(gatedApp).set('Idempotency-Key', 'k').then((r) => r);
    await gated.entered;
    const dup = await create(gatedApp).set('Idempotency-Key', 'k');
    expect(dup.status).toBe(409);
    expect(dup.body.error).toBe('idempotency_request_in_progress');
    expect(dup.headers['retry-after']).toBe('1');
    gated.release();
    expect((await first).status).toBe(201);
    const after = await create(gatedApp).set('Idempotency-Key', 'k');
    expect(after.status).toBe(201);
    expect(after.headers['idempotent-replayed']).toBe('true');
    expect(store.list()).toHaveLength(1);
  });

  it('replays 4xx responses instead of re-executing', async () => {
    const { body: c } = await create(app, [100]).expect(201);
    const url = `/api/v1/contracts/${c.id}/deposit`;
    const spy = jest.spyOn(store, 'deposit');
    const first = await request(app).post(url).set('Idempotency-Key', 'k').send({ amount: 150 }).expect(409);
    expect(first.body.error).toBe('over_funded');
    const second = await request(app).post(url).set('Idempotency-Key', 'k').send({ amount: 150 }).expect(409);
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(second.body).toEqual(first.body);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('does not cache 5xx responses', async () => {
    const { body: c } = await create(app).expect(201);
    const url = `/api/v1/contracts/${c.id}/cancel`;
    jest.spyOn(store, 'cancel').mockImplementationOnce(() => {
      throw new Error('boom');
    });
    await request(app).post(url).set('Idempotency-Key', 'k').expect(500);
    const retry = await request(app).post(url).set('Idempotency-Key', 'k').expect(200);
    expect(retry.headers['idempotent-replayed']).toBeUndefined();
    const again = await request(app).post(url).set('Idempotency-Key', 'k').expect(200);
    expect(again.headers['idempotent-replayed']).toBe('true');
  });

  it.each(['a'.repeat(256), 'clé'])('rejects invalid key %#', async (k) => {
    const r = await create(app).set('Idempotency-Key', k);
    expect(r.status).toBe(400);
    expect(r.body.error).toBe('invalid_idempotency_key');
  });

  it('accepts a 255-char key', async () => {
    await create(app).set('Idempotency-Key', 'a'.repeat(255)).expect(201);
  });

  it('IDEMPOTENCY_REQUIRED makes the header mandatory on POST only', async () => {
    const strict = createApp({ store: new EscrowStore(), idempotencyRequired: true });
    const r = await create(strict);
    expect(r.status).toBe(400);
    expect(r.body.error).toBe('idempotency_key_required');
    const created = await create(strict).set('Idempotency-Key', 'k').expect(201);
    await request(strict).get('/api/v1/contracts').expect(200);
    // PATCH, PUT and DELETE do not require Idempotency-Key even when IDEMPOTENCY_REQUIRED=true.
    await request(strict)
      .patch(`/api/v1/contracts/${created.body.id}`)
      .send({ client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGR5QI', title: 'Updated' })
      .expect(200);
    await request(strict)
      .delete(`/api/v1/contracts/${created.body.id}`)
      .send({ client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGR5QI' })
      .expect(204);
    const tpl = await request(strict)
      .post('/api/v1/templates')
      .set('Idempotency-Key', 'tpl-create')
      .send({ owner: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGR5QI', name: 'Plan', mode: 'fixed', milestones: [{ amount: 100 }] })
      .expect(201);
    await request(strict)
      .put(`/api/v1/templates/${tpl.body.id}`)
      .send({ owner: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGR5QI', name: 'Renamed' })
      .expect(200);
    await request(strict)
      .delete(`/api/v1/templates/${tpl.body.id}`)
      .send({ owner: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGR5QI' })
      .expect(200);
  });

  it('replays a retried PATCH contract edit without re-applying', async () => {
    const { body: c } = await create(app, [100]).expect(201);
    const url = `/api/v1/contracts/${c.id}`;
    const body = { client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGR5QI', title: 'Revised title' };
    const first = await request(app).patch(url).set('Idempotency-Key', 'patch-1').send(body).expect(200);
    const second = await request(app).patch(url).set('Idempotency-Key', 'patch-1').send(body).expect(200);
    expect(first.headers['idempotent-replayed']).toBeUndefined();
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(second.body).toEqual(first.body);
    expect(second.headers.etag).toBe(first.headers.etag);
    expect(store.get(c.id).revision).toBe(2);
    // Reusing the same key with a different PATCH body returns 422.
    const mismatch = await request(app)
      .patch(url)
      .set('Idempotency-Key', 'patch-1')
      .send({ client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGR5QI', title: 'Different title' })
      .expect(422);
    expect(mismatch.body.error).toBe('idempotency_key_reused');
  });

  it('replays a retried PUT template update without bumping version twice', async () => {
    const { body: tpl } = await request(app)
      .post('/api/v1/templates')
      .send({ owner: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGR5QI', name: 'V1', mode: 'fixed', milestones: [{ amount: 100 }] })
      .expect(201);
    const url = `/api/v1/templates/${tpl.id}`;
    const first = await request(app).put(url).set('Idempotency-Key', 'put-1').send({ owner: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGR5QI', name: 'V2' }).expect(200);
    const second = await request(app).put(url).set('Idempotency-Key', 'put-1').send({ owner: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGR5QI', name: 'V2' }).expect(200);
    expect(first.body.version).toBe(2);
    expect(first.headers['idempotent-replayed']).toBeUndefined();
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(second.body).toEqual(first.body);
    expect(store.getTemplate(tpl.id).version).toBe(2);
  });

  it('replays 200 on a retried DELETE instead of returning 404', async () => {
    const { body: tpl } = await request(app)
      .post('/api/v1/templates')
      .send({ owner: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGR5QI', name: 'ToDelete', mode: 'fixed', milestones: [{ amount: 100 }] })
      .expect(201);
    const url = `/api/v1/templates/${tpl.id}`;
    const first = await request(app).delete(url).set('Idempotency-Key', 'del-tpl-1').send({ owner: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGR5QI' }).expect(200);
    const second = await request(app).delete(url).set('Idempotency-Key', 'del-tpl-1').send({ owner: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGR5QI' }).expect(200);
    expect(first.headers['idempotent-replayed']).toBeUndefined();
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(second.body).toEqual(first.body);
    // Without the idempotency key, the deleted template returns 404.
    await request(app).delete(url).send({ owner: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGR5QI' }).expect(404);
  });

  it('replays 204 on a retried DELETE contract withdrawal instead of returning 404', async () => {
    const { body: c } = await create(app, [100]).expect(201);
    const url = `/api/v1/contracts/${c.id}`;
    const first = await request(app).delete(url).set('Idempotency-Key', 'del-c-1').send({ client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGR5QI' }).expect(204);
    const second = await request(app).delete(url).set('Idempotency-Key', 'del-c-1').send({ client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGR5QI' }).expect(204);
    expect(first.headers['idempotent-replayed']).toBeUndefined();
    expect(second.headers['idempotent-replayed']).toBe('true');
  });

  it('fingerprints empty DELETE body as {} and replays 200 instead of 404', async () => {
    expect(fingerprint(undefined)).toBe(fingerprint({}));
    expect(fingerprint(null)).toBe(fingerprint({}));
    expect(fingerprint('')).toBe(fingerprint({}));

    let exists = true;
    const a = express();
    a.use(express.json());
    a.use(idempotency(new MemoryIdempotencyStore()));
    a.delete('/api/v1/items/1', (_req, res) => {
      if (!exists) {
        res.status(404).json({ error: 'not_found' });
        return;
      }
      exists = false;
      res.status(200).json({ deleted: true });
    });
    const first = await request(a).delete('/api/v1/items/1').set('Idempotency-Key', 'del-empty').expect(200);
    const second = await request(a).delete('/api/v1/items/1').set('Idempotency-Key', 'del-empty').expect(200);
    expect(first.body).toEqual({ deleted: true });
    expect(second.body).toEqual({ deleted: true });
    expect(second.headers['idempotent-replayed']).toBe('true');
  });

  it('scopes keys by method+path so PATCH and DELETE on the same path do not collide', async () => {
    const { body: c } = await create(app, [100]).expect(201);
    const url = `/api/v1/contracts/${c.id}`;
    const patched = await request(app)
      .patch(url)
      .set('Idempotency-Key', 'same-key')
      .send({ client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGR5QI', title: 'Edited' })
      .expect(200);
    const deleted = await request(app)
      .delete(url)
      .set('Idempotency-Key', 'same-key')
      .send({ client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGR5QI' })
      .expect(204);
    expect(patched.headers['idempotent-replayed']).toBeUndefined();
    expect(deleted.headers['idempotent-replayed']).toBeUndefined();
  });

  it('leaves GET requests untouched even when Idempotency-Key is sent', async () => {
    const { body: c } = await create(app, [100]).expect(201);
    const url = `/api/v1/contracts/${c.id}`;
    const first = await request(app).get(url).set('Idempotency-Key', 'get-key').expect(200);
    await request(app).patch(url).send({ client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGR5QI', title: 'Changed' }).expect(200);
    const second = await request(app).get(url).set('Idempotency-Key', 'get-key').expect(200);
    expect(first.headers['idempotent-replayed']).toBeUndefined();
    expect(second.headers['idempotent-replayed']).toBeUndefined();
    expect(second.body.title).toBe('Changed');
  });

  it('treats reordered JSON keys as the same request', async () => {
    expect(fingerprint({ a: 1, b: { c: 2, d: 3 } })).toBe(fingerprint({ b: { d: 3, c: 2 }, a: 1 }));
    expect(fingerprint({ a: [1, 2] })).not.toBe(fingerprint({ a: [2, 1] }));
    const a = await request(app)
      .post('/api/v1/contracts')
      .set('Idempotency-Key', 'k')
      .send({ client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGR5QI', freelancer: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGTVYY', milestones: [100] })
      .expect(201);
    const b = await request(app)
      .post('/api/v1/contracts')
      .set('Idempotency-Key', 'k')
      .send({ milestones: [100], freelancer: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGTVYY', client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGR5QI' })
      .expect(201);
    expect(b.headers['idempotent-replayed']).toBe('true');
    expect(b.body.id).toBe(a.body.id);
  });

  it('scopes keys by authenticated principal', async () => {
    let calls = 0;
    const a = express();
    a.use(express.json());
    a.use((req, _res, next) => {
      Object.assign(req, { user: { id: req.header('x-user') } });
      next();
    });
    a.post('/api/v1/x', idempotency(new MemoryIdempotencyStore()), (_req, res) => {
      res.status(201).json({ n: ++calls });
    });
    const post = (u: string) => request(a).post('/api/v1/x').set('x-user', u).set('Idempotency-Key', 'k');
    const alice = await post('alice');
    const bob = await post('bob');
    const alice2 = await post('alice');
    expect(bob.body.n).toBe(2);
    expect(bob.headers['idempotent-replayed']).toBeUndefined();
    expect(alice2.body).toEqual(alice.body);
    expect(alice2.headers['idempotent-replayed']).toBe('true');
  });

  it('scopes replay entries by wallet from the real challenge and token flow', async () => {
    const authSecret = 'idempotency-test-secret-that-is-long-enough';
    const walletApp = createApp({ store: new EscrowStore(), authSecret });
    const alice = await authHeader(Keypair.random(), walletApp);
    const bob = await authHeader(Keypair.random(), walletApp);
    const body = { freelancer: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGTVYY', milestones: [100] };
    const post = (authorization: string) => request(walletApp)
      .post('/api/v1/contracts')
      .set('Authorization', authorization)
      .set('Idempotency-Key', 'same-wallet-key')
      .send(body);

    const first = await post(alice.Authorization).expect(201);
    const secondWallet = await post(bob.Authorization).expect(201);
    const replay = await post(alice.Authorization).expect(201);

    expect(secondWallet.headers['idempotent-replayed']).toBeUndefined();
    expect(secondWallet.body.id).not.toBe(first.body.id);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(replay.body.id).toBe(first.body.id);
  });

  it('does not fail idempotency processing for an invalid bearer token', async () => {
    const authSecret = 'idempotency-test-secret-that-is-long-enough';
    const walletApp = createApp({ store: new EscrowStore(), authSecret });
    const response = await request(walletApp)
      .post('/api/v1/contracts')
      .set('Authorization', 'Bearer invalid-token')
      .set('Idempotency-Key', 'invalid-bearer')
      .send({ client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGR5QI', freelancer: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGTVYY', milestones: [100] });
    expect(response.status).toBe(401);
    expect(response.body.error).toBe('unauthorized');
  });

  it('uses IDEMPOTENCY_TTL_MS to expire response snapshots', async () => {
    process.env.IDEMPOTENCY_TTL_MS = '1000';
    let now = 10_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const configuredStore = new EscrowStore();
      const configuredApp = createApp(configuredStore);
      const { body: c } = await create(configuredApp, [200]).expect(201);
      const url = `/api/v1/contracts/${c.id}/deposit`;
      await request(configuredApp).post(url).set('Idempotency-Key', 'ttl-key').send({ amount: 50 }).expect(200);
      now += 1001;
      await request(configuredApp).post(url).set('Idempotency-Key', 'ttl-key').send({ amount: 50 }).expect(200);
      expect(configuredStore.get(c.id).fundedAmount).toBe(100);
    } finally {
      delete process.env.IDEMPOTENCY_TTL_MS;
    }
  });

  it('uses IDEMPOTENCY_MAX_ENTRIES to evict older response snapshots', async () => {
    process.env.IDEMPOTENCY_MAX_ENTRIES = '1';
    try {
      const configuredApp = createApp(new EscrowStore());
      const first = await create(configuredApp).set('Idempotency-Key', 'capacity-1').expect(201);
      await create(configuredApp).set('Idempotency-Key', 'capacity-2').expect(201);
      const retry = await create(configuredApp).set('Idempotency-Key', 'capacity-1').expect(201);
      expect(retry.body.id).not.toBe(first.body.id);
      expect(retry.headers['idempotent-replayed']).toBeUndefined();
    } finally {
      delete process.env.IDEMPOTENCY_MAX_ENTRIES;
    }
  });

  it.each([
    ['IDEMPOTENCY_TTL_MS', '0'],
    ['IDEMPOTENCY_TTL_MS', 'invalid'],
    ['IDEMPOTENCY_MAX_ENTRIES', '-1'],
    ['IDEMPOTENCY_MAX_ENTRIES', '1.5'],
  ])('fails fast when %s is invalid', (name, value) => {
    process.env[name] = value;
    try {
      expect(() => createApp(new EscrowStore())).toThrow(`Invalid ${name}`);
    } finally {
      delete process.env[name];
    }
  });

  it('uses the injected clock for stored createdAt values', async () => {
    const store = new MemoryIdempotencyStore();
    const set = jest.spyOn(store, 'set');
    const a = express();
    a.use(express.json());
    a.use(idempotency(store, { now: () => 1234 }));
    a.post('/json', (_req, res) => res.status(201).json({ ok: true }));
    a.delete('/empty', (_req, res) => res.status(204).end());

    await request(a).post('/json').set('Idempotency-Key', 'json-key').expect(201);
    await request(a).delete('/empty').set('Idempotency-Key', 'empty-key').expect(204);

    expect(set).toHaveBeenCalledTimes(2);
    expect(set.mock.calls[0][1].createdAt).toBe(1234);
    expect(set.mock.calls[1][1].createdAt).toBe(1234);
  });
});

describe('MemoryIdempotencyStore', () => {
  afterEach(() => jest.useRealTimers());

  it('expires entries after the TTL (default 24h)', async () => {
    jest.useFakeTimers().setSystemTime(0);
    const s = new MemoryIdempotencyStore();
    await s.set('k', entry());
    jest.setSystemTime(24 * 60 * 60 * 1000 - 1);
    expect(await s.get('k')).toBeDefined();
    jest.setSystemTime(24 * 60 * 60 * 1000 + 1);
    expect(await s.get('k')).toBeUndefined();
    expect(s.size).toBe(0);
  });

  it('evicts the least recently used entry at capacity', async () => {
    const s = new MemoryIdempotencyStore(60_000, 2);
    await s.set('a', entry());
    await s.set('b', entry());
    await s.get('a'); // a is now most recent
    await s.set('c', entry());
    expect(await s.get('b')).toBeUndefined();
    expect(await s.get('a')).toBeDefined();
    expect(await s.get('c')).toBeDefined();
  });

  it('stays bounded under a flood of unique keys', async () => {
    const s = new MemoryIdempotencyStore(60_000, 100);
    for (let i = 0; i < 1000; i++) await s.set(`k${i}`, entry());
    expect(s.size).toBe(100);
  });

  it('lock is exclusive until unlock', async () => {
    const s = new MemoryIdempotencyStore();
    expect(await s.lock('k')).toBe(true);
    expect(await s.lock('k')).toBe(false);
    await s.unlock('k');
    expect(await s.lock('k')).toBe(true);
  });
});

describe('OpenAPI', () => {
  it('documents Idempotency-Key, 409 and 422 on every POST, PATCH, PUT and DELETE', async () => {
    const spec = (await request(createApp({ store: new EscrowStore() })).get('/openapi.json').expect(200)).body;
    expect(spec.openapi).toBe('3.0.3');
    expect(spec.components.parameters.IdempotencyKey.name).toBe('Idempotency-Key');
    const methods = ['post', 'patch', 'put', 'delete'] as const;
    const ops: Array<[string, string, Record<string, any>]> = []; // eslint-disable-line @typescript-eslint/no-explicit-any
    for (const [path, item] of Object.entries<Record<string, any>>(spec.paths)) { // eslint-disable-line @typescript-eslint/no-explicit-any
      for (const method of methods) {
        if (item[method]) ops.push([path, method, item[method]]);
      }
      if (item.get) {
        expect(item.get.parameters ?? []).not.toContainEqual({ $ref: '#/components/parameters/IdempotencyKey' });
      }
    }
    const counts = Object.fromEntries(methods.map((m) => [m, ops.filter(([, method]) => method === m).length]));
    expect(counts).toEqual({ post: 20, patch: 2, put: 1, delete: 3 });
    for (const [path, , op] of ops) {
      expect(op.parameters).toContainEqual({ $ref: '#/components/parameters/IdempotencyKey' });
      expect(Object.keys(op.responses)).toEqual(expect.arrayContaining(['400', '409', '422']));
      for (const r of Object.values<{ $ref?: string }>(op.responses)) {
        if (r.$ref) expect(spec.components.responses[r.$ref.split('/').pop()!]).toBeDefined();
      }
      expect(path).toMatch(/^\/api\/v1\//);
    }
  });
});
