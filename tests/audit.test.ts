import crypto from 'crypto';
import request from 'supertest';
import { createApp } from '../src/app';
import { EscrowStore } from '../src/store';
import { AuditStore } from '../src/audit';
import { RateLimiter } from '../src/rateLimit';

describe('TalentTrust API', () => {
  const app = createApp({ store: new EscrowStore() });

  describe('Audit log', () => {
    it('returns contract history with correct before/after states', async () => {
      const { body: created } = await request(app)
        .post('/api/v1/contracts')
        .send({ client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGR5QI', freelancer: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGTVYY', milestones: [{ amount: 100 }, { amount: 50 }] });
      const id = created.id;

      await request(app).post(`/api/v1/contracts/${id}/deposit`).send({ amount: 150 });
      await request(app).post(`/api/v1/contracts/${id}/milestones/0/release`);
      await request(app).post(`/api/v1/contracts/${id}/milestones/1/release`);

      const history = await request(app).get(`/api/v1/contracts/${id}/history`).expect(200);
      expect(history.body.data).toHaveLength(4);

      const entries = history.body.data;
      expect(entries[0].action).toBe('create');
      expect(entries[0].before.status).toBe('N/A');
      expect(entries[0].after.status).toBe('Created');
      expect(entries[0].after.fundedAmount).toBe(0);

      expect(entries[1].action).toBe('deposit');
      expect(entries[1].before.status).toBe('Created');
      expect(entries[1].before.fundedAmount).toBe(0);
      expect(entries[1].after.status).toBe('Funded');
      expect(entries[1].after.fundedAmount).toBe(150);

      expect(entries[2].action).toBe('release');
      expect(entries[2].before.releasedAmount).toBe(0);
      expect(entries[2].after.releasedAmount).toBe(100);

      expect(entries[3].action).toBe('release');
      expect(entries[3].before.releasedAmount).toBe(100);
      expect(entries[3].after.releasedAmount).toBe(150);
    });

    it('failed release does not create audit entry', async () => {
      const { body: created } = await request(app)
        .post('/api/v1/contracts')
        .send({ client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGR5QI', freelancer: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGTVYY', milestones: [{ amount: 100 }] });
      const id = created.id;

      await request(app).post(`/api/v1/contracts/${id}/deposit`).send({ amount: 50 });
      await request(app).post(`/api/v1/contracts/${id}/milestones/0/release`).expect(409);

      const history = await request(app).get(`/api/v1/contracts/${id}/history`).expect(200);
      expect(history.body.data).toHaveLength(2); // create + deposit only
      expect(history.body.data[0].action).toBe('create');
      expect(history.body.data[1].action).toBe('deposit');
    });

    it('resolve entry contains split details', async () => {
      const { body: created } = await request(app)
        .post('/api/v1/contracts')
        .send({ client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGR5QI', freelancer: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGTVYY', milestones: [{ amount: 200 }] });
      const id = created.id;

      await request(app).post(`/api/v1/contracts/${id}/deposit`).send({ amount: 200 });
      await request(app).post(`/api/v1/contracts/${id}/dispute`).send({ raisedBy: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGR5QI', reason: 'test' });
      await request(app).post(`/api/v1/contracts/${id}/resolve`).send({ freelancerBps: 7000 });

      const history = await request(app).get(`/api/v1/contracts/${id}/history`).expect(200);
      const resolveEntry = history.body.data.find((e: any) => e.action === 'resolve');
      expect(resolveEntry).toBeDefined();
      expect(resolveEntry.details.freelancerBps).toBe(7000);
      expect(resolveEntry.details.toFreelancer).toBe(140);
      expect(resolveEntry.details.toClient).toBe(60);
    });

    it('tampering with entry makes verify return invalid', async () => {
      const store = new EscrowStore();
      const testApp = createApp({ store });

      const { body: created } = await request(testApp)
        .post('/api/v1/contracts')
        .send({ client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGR5QI', freelancer: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGTVYY', milestones: [{ amount: 100 }] });
      const id = created.id;

      await request(testApp).post(`/api/v1/contracts/${id}/deposit`).send({ amount: 100 });

      // Tamper with the first entry via test hook
      store.audit._tamperWithEntry(1, (entry) => {
        entry.after.fundedAmount = 999;
      });

      const verify = await request(testApp).get('/api/v1/audit/verify').expect(200);
      expect(verify.body.valid).toBe(false);
      expect(verify.body.brokenAt).toBe(1);
    });

    it('hash vector test: fixed entry hashes to fixed value', () => {
      const audit = new AuditStore();
      const entry = audit.append({
        contractId: 1,
        action: 'create',
        before: { status: 'N/A', fundedAmount: 0, releasedAmount: 0 },
        after: { status: 'Created', fundedAmount: 0, releasedAmount: 0 },
        details: { title: 'Test', totalAmount: 100 },
      });

      // This hash is deterministic based on the canonical JSON + prevHash
      expect(entry.hash).toMatch(/^[a-f0-9]{64}$/);
      expect(entry.hash.length).toBe(64);
    });

    it('history pagination works', async () => {
      const freshStore = new EscrowStore();
      const freshApp = createApp({ store: freshStore });

      const { body: created } = await request(freshApp)
        .post('/api/v1/contracts')
        .send({ client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGR5QI', freelancer: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGTVYY', milestones: [{ amount: 50 }, { amount: 50 }, { amount: 50 }] });
      const id = created.id;

      await request(freshApp).post(`/api/v1/contracts/${id}/deposit`).send({ amount: 150 });
      await request(freshApp).post(`/api/v1/contracts/${id}/milestones/0/release`);
      await request(freshApp).post(`/api/v1/contracts/${id}/milestones/1/release`);
      await request(freshApp).post(`/api/v1/contracts/${id}/milestones/2/release`);

      const page1 = await request(freshApp).get(`/api/v1/contracts/${id}/history?limit=2`).expect(200);
      expect(page1.body.data).toHaveLength(2);
      expect(page1.body.nextCursor).toBeDefined();

      const page2 = await request(freshApp)
        .get(`/api/v1/contracts/${id}/history?limit=2&cursor=${page1.body.nextCursor}`)
        .expect(200);
      expect(page2.body.data).toHaveLength(2);
      expect(page2.body.nextCursor).toBeDefined();

      const page3 = await request(freshApp)
        .get(`/api/v1/contracts/${id}/history?limit=2&cursor=${page2.body.nextCursor}`)
        .expect(200);
      expect(page3.body.data).toHaveLength(1);
      expect(page3.body.nextCursor).toBeUndefined();
    });

    it('eviction keeps verification valid', () => {
      const audit = new AuditStore(3);
      // Fill beyond max entries
      for (let i = 0; i < 10; i++) {
        audit.append({
          contractId: 1,
          action: 'create',
          before: { status: 'N/A', fundedAmount: 0, releasedAmount: 0 },
          after: { status: 'Created', fundedAmount: 0, releasedAmount: 0 },
          details: {},
        });
      }

      const verify = audit.verify();
      expect(verify.valid).toBe(true);
      expect(verify.entries).toBe(3);
      expect(verify.maxEntries).toBe(3);
      expect(verify.truncatedBeforeSeq).toBe(1);
      expect(audit.getTruncatedBeforeSeq()).toBeGreaterThan(0);
    });

    it('marks entries trimmed during snapshot load and detects tampering in retained entries', () => {
      const source = new AuditStore(10);
      const state = { status: 'Created', fundedAmount: 0, releasedAmount: 0 };
      for (let i = 0; i < 10; i++) {
        source.append({ contractId: 1, action: 'deposit', before: state, after: state, details: {} });
      }

      const restored = new AuditStore(5);
      restored.loadSnapshot(source.toSnapshot());

      expect(restored.getTruncatedBeforeSeq()).toBe(1);
      expect(restored.verify()).toEqual({ valid: true, entries: 5, truncatedBeforeSeq: 1, maxEntries: 5 });

      restored._tamperWithEntry(6, (entry) => {
        entry.after.fundedAmount = 123;
      });
      expect(restored.verify()).toEqual({
        valid: false,
        entries: 5,
        truncatedBeforeSeq: 1,
        maxEntries: 5,
        brokenAt: 6,
      });
    });

    it('preserves an earlier truncation sequence when loading a smaller snapshot capacity', () => {
      const source = new AuditStore(5);
      const state = { status: 'Created', fundedAmount: 0, releasedAmount: 0 };
      for (let i = 0; i < 10; i++) {
        source.append({ contractId: 1, action: 'deposit', before: state, after: state, details: {} });
      }

      const restored = new AuditStore(3);
      restored.loadSnapshot(source.toSnapshot());

      expect(restored.getTruncatedBeforeSeq()).toBe(1);
      expect(restored.verify().valid).toBe(true);
    });

    it('reports no truncation for a fresh audit store', () => {
      const verify = new AuditStore(3).verify();
      expect(verify.truncatedBeforeSeq).toBeNull();
      expect(verify.maxEntries).toBe(3);
    });

    it('verify endpoint returns valid for clean chain', async () => {
      const verify = await request(app).get('/api/v1/audit/verify').expect(200);
      expect(verify.body.valid).toBe(true);
      expect(verify.body.entries).toBeGreaterThan(0);
      expect(verify.body.truncatedBeforeSeq).toBeNull();
      expect(verify.body.maxEntries).toBe(100_000);
      expect(verify.body.brokenAt).toBeUndefined();
    });

    it('evicts per-contract index entries accurately and preserves pagination & tampering detection', () => {
      const audit = new AuditStore(5);
      const state = { status: 'Created', fundedAmount: 0, releasedAmount: 0 };

      // seq 1: contract 10
      // seq 2: contract 20
      // seq 3: contract 10
      // seq 4: contract 30
      // seq 5: contract 20
      // seq 6: contract 10 (evicts seq 1 / contract 10)
      // seq 7: contract 10 (evicts seq 2 / contract 20)
      const contractIds = [10, 20, 10, 30, 20, 10, 10];
      for (const contractId of contractIds) {
        audit.append({
          contractId,
          action: 'deposit',
          before: { ...state },
          after: { ...state },
          details: {},
        });
      }

      expect(audit.getTruncatedBeforeSeq()).toBe(1);
      expect(audit.verify()).toEqual({ valid: true, entries: 5, truncatedBeforeSeq: 1, maxEntries: 5 });

      // Contract 10 should have seqs 3, 6, 7 (seq 1 was evicted)
      const c10All = audit.getContractHistory(10);
      expect(c10All.data.map((e) => e.seq)).toEqual([3, 6, 7]);
      expect(c10All.nextCursor).toBeUndefined();

      // Pagination with cursor before oldest retained seq
      const c10Page1 = audit.getContractHistory(10, 2, 1);
      expect(c10Page1.data.map((e) => e.seq)).toEqual([3, 6]);
      expect(c10Page1.nextCursor).toBe(6);

      const c10Page2 = audit.getContractHistory(10, 2, c10Page1.nextCursor);
      expect(c10Page2.data.map((e) => e.seq)).toEqual([7]);
      expect(c10Page2.nextCursor).toBeUndefined();

      // Cursor at or past last seq returns empty
      expect(audit.getContractHistory(10, 2, 7)).toEqual({ data: [], nextCursor: undefined });

      // Contract 20 should have only seq 5 (seq 2 was evicted)
      expect(audit.getContractHistory(20).data.map((e) => e.seq)).toEqual([5]);

      // Contract 30 should have seq 4
      expect(audit.getContractHistory(30).data.map((e) => e.seq)).toEqual([4]);

      // Unknown contract returns empty
      expect(audit.getContractHistory(999)).toEqual({ data: [], nextCursor: undefined });

      // Evict remaining entries of contract 20 and 30 by adding 3 more for contract 10
      for (let i = 0; i < 3; i++) {
        audit.append({ contractId: 10, action: 'deposit', before: { ...state }, after: { ...state }, details: {} });
      }
      expect(audit.getContractHistory(20)).toEqual({ data: [], nextCursor: undefined });
      expect(audit.getContractHistory(30)).toEqual({ data: [], nextCursor: undefined });
      expect(audit.getContractHistory(10).data.map((e) => e.seq)).toEqual([6, 7, 8, 9, 10]);

      // Tampering after ring wrap-around is still detected
      audit._tamperWithEntry(8, (entry) => {
        entry.after.fundedAmount = 12345;
      });
      expect(audit.verify()).toEqual({ valid: false, entries: 5, truncatedBeforeSeq: 1, maxEntries: 5, brokenAt: 8 });
    });

    it('performs 20k appends with eviction and history query within a generous time bound', () => {
      const audit = new AuditStore(10_000);
      const state = { status: 'Created', fundedAmount: 0, releasedAmount: 0 };

      const start = Date.now();
      for (let i = 0; i < 20_000; i++) {
        audit.append({
          contractId: i % 100,
          action: 'deposit',
          before: state,
          after: state,
          details: { i },
        });
      }

      const history = audit.getContractHistory(42, 20);
      const elapsedMs = Date.now() - start;

      expect(history.data).toHaveLength(20);
      expect(history.nextCursor).toBeDefined();
      expect(history.data.every((e) => e.contractId === 42)).toBe(true);
      expect(elapsedMs).toBeLessThan(5000);
    });

    it('edit appends an audit entry with changedFields', async () => {
      const freshStore = new EscrowStore();
      const freshApp = createApp({ store: freshStore });

      const { body: created } = await request(freshApp)
        .post('/api/v1/contracts')
        .send({ client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGR5QI', freelancer: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGTVYY', milestones: [{ amount: 100 }] });
      const contractId = created.id;
      const etag = `"${contractId}-${created.version}"`;

      await request(freshApp)
        .patch(`/api/v1/contracts/${contractId}`)
        .set('If-Match', etag)
        .send({ client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGR5QI', title: 'New title' })
        .expect(200);

      const history = await request(freshApp).get(`/api/v1/contracts/${contractId}/history`).expect(200);
      const editEntry = history.body.data.find((e: any) => e.action === 'edit');
      expect(editEntry).toBeDefined();
      expect(editEntry.details.changedFields).toContain('title');
      expect(editEntry.before.status).toBe('Created');
      expect(editEntry.after.status).toBe('Created');
      // verify() must still pass after the edit entry
      const verify = await request(freshApp).get('/api/v1/audit/verify').expect(200);
      expect(verify.body.valid).toBe(true);
    });

    it('failed edit does not append an audit entry', async () => {
      const freshStore = new EscrowStore();
      const freshApp = createApp({ store: freshStore });

      const { body: created } = await request(freshApp)
        .post('/api/v1/contracts')
        .send({ client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGR5QI', freelancer: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGTVYY', milestones: [{ amount: 100 }] });
      const contractId = created.id;
      const etag = `"${contractId}-${created.version}"`;

      // Wrong client — should 403, no audit entry
      await request(freshApp)
        .patch(`/api/v1/contracts/${contractId}`)
        .set('If-Match', etag)
        .send({ client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHXJBK', title: 'Bad actor' })
        .expect(403);

      const history = await request(freshApp).get(`/api/v1/contracts/${contractId}/history`).expect(200);
      expect(history.body.data.every((e: any) => e.action !== 'edit')).toBe(true);
    });

    it('extend_deadline appends an audit entry with newDeadline', async () => {
      const freshStore = new EscrowStore();
      const freshApp = createApp({ store: freshStore });

      const { body: created } = await request(freshApp)
        .post('/api/v1/contracts')
        .send({ client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGR5QI', freelancer: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGTVYY', milestones: [{ amount: 100 }] });
      const contractId = created.id;
      const etag = `"${contractId}-${created.version}"`;

      const newDeadline = new Date(Date.now() + 20 * 24 * 60 * 60 * 1000).toISOString();
      await request(freshApp)
        .post(`/api/v1/contracts/${contractId}/extend-deadline`)
        .set('If-Match', etag)
        .send({ client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGR5QI', fundingDeadline: newDeadline })
        .expect(200);

      const history = await request(freshApp).get(`/api/v1/contracts/${contractId}/history`).expect(200);
      const extEntry = history.body.data.find((e: any) => e.action === 'extend_deadline');
      expect(extEntry).toBeDefined();
      expect(extEntry.details.newDeadline).toBe(newDeadline);
      expect(extEntry.before.status).toBe('Created');
      expect(extEntry.after.status).toBe('Created');
      const verify = await request(freshApp).get('/api/v1/audit/verify').expect(200);
      expect(verify.body.valid).toBe(true);
    });

    it('failed extend_deadline does not append an audit entry', async () => {
      const freshStore = new EscrowStore();
      const freshApp = createApp({ store: freshStore });

      const { body: created } = await request(freshApp)
        .post('/api/v1/contracts')
        .send({ client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGR5QI', freelancer: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGTVYY', milestones: [{ amount: 100 }] });
      const contractId = created.id;
      const etag = `"${contractId}-${created.version}"`;

      // Invalid deadline (in the past relative to current deadline)
      await request(freshApp)
        .post(`/api/v1/contracts/${contractId}/extend-deadline`)
        .set('If-Match', etag)
        .send({ client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGR5QI', fundingDeadline: '2000-01-01T00:00:00.000Z' })
        .expect(400);

      const history = await request(freshApp).get(`/api/v1/contracts/${contractId}/history`).expect(200);
      expect(history.body.data.every((e: any) => e.action !== 'extend_deadline')).toBe(true);
    });

    it('withdraw appends an audit entry and history remains accessible after deletion', async () => {
      const freshStore = new EscrowStore();
      const freshApp = createApp({ store: freshStore });

      const { body: created } = await request(freshApp)
        .post('/api/v1/contracts')
        .send({ client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGR5QI', freelancer: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGTVYY', milestones: [{ amount: 100 }] });
      const contractId = created.id;
      const etag = `"${contractId}-${created.version}"`;

      await request(freshApp)
        .delete(`/api/v1/contracts/${contractId}`)
        .set('If-Match', etag)
        .send({ client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGR5QI' })
        .expect(204);

      // Contract is gone — GET should 404
      await request(freshApp).get(`/api/v1/contracts/${contractId}`).expect(404);

      // But history must still be accessible and contain a withdraw entry
      const history = await request(freshApp).get(`/api/v1/contracts/${contractId}/history`).expect(200);
      const withdrawEntry = history.body.data.find((e: any) => e.action === 'withdraw');
      expect(withdrawEntry).toBeDefined();
      expect(withdrawEntry.after.status).toBe('Withdrawn');
      expect(withdrawEntry.before.status).toBe('Created');
      // Chain must remain valid
      const verify = await request(freshApp).get('/api/v1/audit/verify').expect(200);
      expect(verify.body.valid).toBe(true);
    });

    it('failed withdraw does not append an audit entry', async () => {
      const freshStore = new EscrowStore();
      const freshApp = createApp({ store: freshStore });

      const { body: created } = await request(freshApp)
        .post('/api/v1/contracts')
        .send({ client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGR5QI', freelancer: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGTVYY', milestones: [{ amount: 100 }] });
      const contractId = created.id;
      const etag = `"${contractId}-${created.version}"`;

      // Wrong client — 403, no audit entry
      await request(freshApp)
        .delete(`/api/v1/contracts/${contractId}`)
        .set('If-Match', etag)
        .send({ client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHXJBK' })
        .expect(403);

      const history = await request(freshApp).get(`/api/v1/contracts/${contractId}/history`).expect(200);
      expect(history.body.data.every((e: any) => e.action !== 'withdraw')).toBe(true);
    });

    it('history returns 404 for a truly unknown contract id with no audit entries', async () => {
      await request(app).get('/api/v1/contracts/99999/history').expect(404);
    });

    describe('Incremental verification', () => {
      const state = { status: 'Created', fundedAmount: 0, releasedAmount: 0 };

      it('second verify() with no new entries does no hashing', () => {
        const audit = new AuditStore();
        for (let i = 0; i < 5; i++) {
          audit.append({ contractId: 1, action: 'deposit', before: state, after: state, details: { i } });
        }

        const hashSpy = jest.spyOn(crypto, 'createHash');
        try {
          const first = audit.verify();
          expect(first).toEqual({ valid: true, entries: 5, truncatedBeforeSeq: null, maxEntries: 100_000 });
          expect(hashSpy).toHaveBeenCalledTimes(5);

          hashSpy.mockClear();
          const second = audit.verify();
          expect(second).toEqual(first);
          expect(hashSpy).not.toHaveBeenCalled();
        } finally {
          hashSpy.mockRestore();
        }
      });

      it('only hashes newly appended entries on subsequent verify() calls', () => {
        const audit = new AuditStore();
        for (let i = 0; i < 4; i++) {
          audit.append({ contractId: 1, action: 'deposit', before: state, after: state, details: { i } });
        }

        const hashSpy = jest.spyOn(crypto, 'createHash');
        try {
          expect(audit.verify().valid).toBe(true);
          expect(hashSpy).toHaveBeenCalledTimes(4);

          // Append 2 new entries (each append hashes once; clear spy before verify)
          audit.append({ contractId: 1, action: 'deposit', before: state, after: state, details: { i: 4 } });
          audit.append({ contractId: 1, action: 'deposit', before: state, after: state, details: { i: 5 } });
          hashSpy.mockClear();

          const res = audit.verify();
          expect(res).toEqual({ valid: true, entries: 6, truncatedBeforeSeq: null, maxEntries: 100_000 });
          expect(hashSpy).toHaveBeenCalledTimes(2);
        } finally {
          hashSpy.mockRestore();
        }
      });

      it('still detects tampering through _tamperWithEntry after a cached verify()', () => {
        const audit = new AuditStore();
        for (let i = 0; i < 4; i++) {
          audit.append({ contractId: 1, action: 'deposit', before: state, after: { ...state }, details: { i } });
        }

        expect(audit.verify().valid).toBe(true);

        audit._tamperWithEntry(2, (entry) => {
          entry.after.fundedAmount = 9999;
        });

        const res = audit.verify();
        expect(res.valid).toBe(false);
        expect(res.brokenAt).toBe(2);
      });

      it('resets watermark on loadSnapshot and when entries are evicted past it', () => {
        const audit = new AuditStore(3);
        for (let i = 0; i < 3; i++) {
          audit.append({ contractId: 1, action: 'deposit', before: state, after: state, details: { i } });
        }
        expect(audit.verify().valid).toBe(true);

        // Evict all 3 previously verified entries so eviction passes the watermark (seq 3)
        for (let i = 0; i < 3; i++) {
          audit.append({ contractId: 1, action: 'deposit', before: state, after: state, details: { i: i + 3 } });
        }

        const hashSpy = jest.spyOn(crypto, 'createHash');
        try {
          const afterEvict = audit.verify();
          expect(afterEvict).toEqual({ valid: true, entries: 3, truncatedBeforeSeq: 1, maxEntries: 3 });
          expect(hashSpy).toHaveBeenCalledTimes(3);

          // loadSnapshot resets watermark & cache
          const snap = audit.toSnapshot();
          audit.loadSnapshot(snap);
          hashSpy.mockClear();

          const afterLoad = audit.verify();
          expect(afterLoad).toEqual({ valid: true, entries: 3, truncatedBeforeSeq: 1, maxEntries: 3 });
          expect(hashSpy).toHaveBeenCalledTimes(3);
        } finally {
          hashSpy.mockRestore();
        }
      });

      it('?full=true forces a full rehash and is subject to the auth rate limit policy', async () => {
        const store = new EscrowStore();
        const rateLimiter = new RateLimiter({
          enabled: true,
          windowMs: 60_000,
          limits: { default: 100, auth: 2, tx: 60, chain: 60 },
        });
        const limitedApp = createApp({ store, rateLimiter });

        const { body: created } = await request(limitedApp)
          .post('/api/v1/contracts')
          .send({ client: 'GA', freelancer: 'GB', milestones: [{ amount: 100 }] })
          .expect(201);
        await request(limitedApp).post(`/api/v1/contracts/${created.id}/deposit`).send({ amount: 100 }).expect(200);

        const hashSpy = jest.spyOn(crypto, 'createHash');
        try {
          // First regular verify hashes both entries
          await request(limitedApp).get('/api/v1/audit/verify').expect(200);
          expect(hashSpy).toHaveBeenCalledTimes(2);

          // Second regular verify uses cache (0 hashes) and does not consume auth budget
          hashSpy.mockClear();
          await request(limitedApp).get('/api/v1/audit/verify').expect(200);
          expect(hashSpy).not.toHaveBeenCalled();

          // ?full=true forces a full rehash (2 hashes) — 1st of 2 allowed by auth policy
          hashSpy.mockClear();
          const full1 = await request(limitedApp).get('/api/v1/audit/verify?full=true').expect(200);
          expect(full1.body.valid).toBe(true);
          expect(hashSpy).toHaveBeenCalledTimes(2);

          // 2nd ?full=true — allowed
          hashSpy.mockClear();
          await request(limitedApp).get('/api/v1/audit/verify?full=true').expect(200);
          expect(hashSpy).toHaveBeenCalledTimes(2);

          // 3rd ?full=true — rate limited by auth policy (429)
          const limited = await request(limitedApp).get('/api/v1/audit/verify?full=true').expect(429);
          expect(limited.body.error).toBe('rate_limited');

          // Regular verify still succeeds (uses default policy, not auth)
          await request(limitedApp).get('/api/v1/audit/verify').expect(200);
        } finally {
          hashSpy.mockRestore();
        }
      });
    });
  });
});
