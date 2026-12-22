import request from 'supertest';
import { createApp } from '../src/app';
import { EscrowStore } from '../src/store';
import type { ChainReader, ChainReaderResult, OnChainEscrow } from '../src/chain';

describe('TalentTrust API', () => {
  const app = createApp({ store: new EscrowStore() });

  describe('ETag and optimistic concurrency', () => {
    it('serves ETag and Cache-Control: no-cache, supports If-None-Match 304, and bumps after mutation', async () => {
      const created = await request(app)
        .post('/api/v1/contracts')
        .send({ client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAIYXFV', freelancer: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAI27NF', milestones: [{ amount: 500 }] });
      expect(created.status).toBe(201);
      const contractId = created.body.id;
      expect(created.body.version).toBe(1);
      expect(created.header.etag).toBe(`"${contractId}-1"`);

      // First GET /contracts/:id
      const res1 = await request(app).get(`/api/v1/contracts/${contractId}`);
      expect(res1.status).toBe(200);
      expect(res1.header['cache-control']).toBe('no-cache');
      const etag1 = res1.header.etag;
      expect(etag1).toBe(`"${contractId}-1"`);

      // Second GET with If-None-Match -> 304 with no body
      const res2 = await request(app)
        .get(`/api/v1/contracts/${contractId}`)
        .set('If-None-Match', etag1);
      expect(res2.status).toBe(304);
      expect(res2.text).toBe('');

      // Deposit bumps mutation and version
      const depRes = await request(app)
        .post(`/api/v1/contracts/${contractId}/deposit`)
        .set('If-Match', etag1)
        .send({ amount: 500 });
      expect(depRes.status).toBe(200);
      expect(depRes.body.version).toBe(2);
      expect(depRes.header.etag).toBe(`"${contractId}-2"`);

      // Same previous If-None-Match now returns 200 with new ETag
      const res3 = await request(app)
        .get(`/api/v1/contracts/${contractId}`)
        .set('If-None-Match', etag1);
      expect(res3.status).toBe(200);
      expect(res3.header.etag).toBe(`"${contractId}-2"`);
      expect(res3.body.version).toBe(2);
    });

    it('rejects stale If-Match on release with 412 and does not release', async () => {
      const created = await request(app)
        .post('/api/v1/contracts')
        .send({ client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHMCP3', freelancer: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAI4HUV', milestones: [{ amount: 750 }] });
      const contractId = created.body.id;
      await request(app).post(`/api/v1/contracts/${contractId}/deposit`).send({ amount: 750 });

      // Stale If-Match (e.g. initial version "id-1" or "1-0")
      const staleEtag = `"${contractId}-1"`;
      const res412 = await request(app)
        .post(`/api/v1/contracts/${contractId}/milestones/0/release`)
        .set('If-Match', staleEtag);

      expect(res412.status).toBe(412);
      expect(res412.headers['content-type']).toContain('application/problem+json');
      expect(res412.header.etag).toBe(`"${contractId}-2"`);
      expect(res412.body).toMatchObject({
        type: 'https://talenttrust-backend.vercel.app/errors/precondition_failed',
        title: 'Precondition failed',
        status: 412,
        detail: 'Precondition failed',
        error: 'precondition_failed',
        message: 'Precondition failed',
        currentVersion: 2,
        requestId: expect.any(String),
      });

      // Verify contract was not released and version did not bump
      const check = await request(app).get(`/api/v1/contracts/${contractId}`);
      expect(check.body.milestones[0].released).toBe(false);
      expect(check.body.version).toBe(2);
    });

    it('always passes with If-Match: *', async () => {
      const created = await request(app)
        .post('/api/v1/contracts')
        .send({ client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAI6P4F', freelancer: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAJBYLG', milestones: [{ amount: 300 }] });
      const contractId = created.body.id;

      const dep = await request(app)
        .post(`/api/v1/contracts/${contractId}/deposit`)
        .set('If-Match', '*')
        .send({ amount: 300 });
      expect(dep.status).toBe(200);
      expect(dep.body.version).toBe(2);
      expect(dep.header.etag).toBe(`"${contractId}-2"`);
    });

    it('failed mutation does not bump version', async () => {
      const created = await request(app)
        .post('/api/v1/contracts')
        .send({ client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAJDQDW', freelancer: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAJFI2G', milestones: [{ amount: 100 }] });
      const contractId = created.body.id;

      // Fail deposit with negative amount
      await request(app)
        .post(`/api/v1/contracts/${contractId}/deposit`)
        .send({ amount: -50 })
        .expect(400);

      const check = await request(app).get(`/api/v1/contracts/${contractId}`);
      expect(check.body.version).toBe(1);
    });

    it('list ETag supports 304, changes when any listed contract changes, and changes when filter changes', async () => {
      const listStore = new EscrowStore();
      const testApp = createApp({ store: listStore });

      const c1 = await request(testApp)
        .post('/api/v1/contracts')
        .send({ client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAJHASW', freelancer: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAJIZJG', milestones: [{ amount: 100 }] });
      const c2 = await request(testApp)
        .post('/api/v1/contracts')
        .send({ client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAJKRBW', freelancer: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAJMJYG', milestones: [{ amount: 200 }] });

      // List all
      const list1 = await request(testApp).get('/api/v1/contracts');
      expect(list1.status).toBe(200);
      const etagList1 = list1.header.etag;
      expect(etagList1).toBeDefined();

      // List with If-None-Match -> 304
      const list304 = await request(testApp)
        .get('/api/v1/contracts')
        .set('If-None-Match', etagList1);
      expect(list304.status).toBe(304);
      expect(list304.text).toBe('');

      // Filter changes -> list ETag changes
      const listFilter = await request(testApp).get('/api/v1/contracts?party=GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAJHASW');
      expect(listFilter.status).toBe(200);
      const etagFilter = listFilter.header.etag;
      expect(etagFilter).not.toBe(etagList1);

      // Any listed contract changes -> list ETag changes
      await request(testApp).post(`/api/v1/contracts/${c1.body.id}/deposit`).send({ amount: 50 });
      const listAfterMut = await request(testApp).get('/api/v1/contracts');
      expect(listAfterMut.header.etag).not.toBe(etagList1);
    });

    it('enforces REQUIRE_IF_MATCH -> 428 when enabled', async () => {
      const originalEnv = process.env.REQUIRE_IF_MATCH;
      try {
        process.env.REQUIRE_IF_MATCH = 'true';
        const requireApp = createApp({ store: new EscrowStore() });

        const created = await request(requireApp)
          .post('/api/v1/contracts')
          .send({ client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAJOBQW', freelancer: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAJR2PH', milestones: [{ amount: 100 }] });
        const contractId = created.body.id;

        // Mutation without If-Match should fail with 428
        const res428 = await request(requireApp)
          .post(`/api/v1/contracts/${contractId}/deposit`)
          .send({ amount: 50 });
        expect(res428.status).toBe(428);
        expect(res428.headers['content-type']).toContain('application/problem+json');
        expect(res428.body).toMatchObject({
          type: 'https://talenttrust-backend.vercel.app/errors/precondition_required',
          title: 'Precondition required',
          status: 428,
          detail: 'If-Match header is required',
          error: 'precondition_required',
          message: 'If-Match header is required',
          requestId: expect.any(String),
        });

        // Mutation with valid If-Match succeeds
        const resOk = await request(requireApp)
          .post(`/api/v1/contracts/${contractId}/deposit`)
          .set('If-Match', `"${contractId}-1"`)
          .send({ amount: 50 });
        expect(resOk.status).toBe(200);
      } finally {
        if (originalEnv === undefined) {
          delete process.env.REQUIRE_IF_MATCH;
        } else {
          process.env.REQUIRE_IF_MATCH = originalEnv;
        }
      }
    });

    it('GET /parity does not invalidate If-Match for a subsequent deposit', async () => {
      const escrow: OnChainEscrow = {
        client: 'GCLIENT_PARITY',
        freelancer: 'GFREE_PARITY',
        token: 'XLM',
        totalAmount: '500',
        fundedAmount: '0',
        releasedAmount: '0',
        status: 'Created',
        milestones: [{ index: 0, amount: '500', released: false }],
        reputationIssued: false,
      };
      const chainReader: ChainReader = {
        async getContract(escrowId: string): Promise<ChainReaderResult | null> {
          if (escrowId !== 'ESCROW-ETAG-1') return null;
          return { contract: escrow, latestLedger: 12345 };
        },
      };
      const parityApp = createApp(new EscrowStore(), chainReader);

      const created = await request(parityApp)
        .post('/api/v1/contracts')
        .send({ client: 'GCLIENT_PARITY', freelancer: 'GFREE_PARITY', token: 'XLM', milestones: [{ amount: 500 }] })
        .expect(201);
      const contractId = created.body.id;

      await request(parityApp)
        .post(`/api/v1/contracts/${contractId}/link`)
        .send({ escrowId: 'ESCROW-ETAG-1' })
        .expect(200);

      const before = await request(parityApp).get(`/api/v1/contracts/${contractId}`).expect(200);
      const etagBefore = before.header.etag;

      await request(parityApp).get(`/api/v1/contracts/${contractId}/parity`).expect(200);

      // ETag is unchanged and deposit with the old If-Match succeeds
      const after = await request(parityApp).get(`/api/v1/contracts/${contractId}`).expect(200);
      expect(after.header.etag).toBe(etagBefore);

      const dep = await request(parityApp)
        .post(`/api/v1/contracts/${contractId}/deposit`)
        .set('If-Match', etagBefore)
        .send({ amount: 500 });
      expect(dep.status).toBe(200);
      expect(dep.body.version).toBe(before.body.version + 1);
    });
  });
});
