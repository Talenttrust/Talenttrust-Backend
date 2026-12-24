import request from 'supertest';
import { createApp } from '../src/app';
import { EscrowStore } from '../src/store';
import { InMemoryEventStore } from '../src/indexer/store';

const CHAIN_EVENT_COUNT = 620;

async function buildLinkedTimeline(chainEventCount = CHAIN_EVENT_COUNT) {
  const store = new EscrowStore();
  const eventStore = new InMemoryEventStore();
  const app = createApp(store, eventStore);

  const linked = store.create({
    title: 'Busy escrow',
    client: 'G_TIMELINE_CLIENT',
    freelancer: 'G_TIMELINE_FREELANCER',
    milestones: [{ title: 'Work', amount: 100 }],
  });

  await store.linkEscrow(linked.id, '77', {
    getContract: async () => ({
      contract: {
        client: linked.client,
        freelancer: linked.freelancer,
        token: linked.token,
        totalAmount: linked.totalAmountUnits,
        fundedAmount: linked.fundedAmountUnits,
        releasedAmount: linked.releasedAmountUnits,
        status: 'Created',
        milestones: linked.milestones.map((milestone) => ({
          amount: milestone.amountUnits,
          released: milestone.released,
        })),
        reputationIssued: linked.reputationIssued,
      },
      latestLedger: 1,
    }),
  });

  const base = Date.parse('2024-02-01T00:00:00.000Z');
  const events = Array.from({ length: chainEventCount }, (_, i) => ({
    id: `chain-${String(i).padStart(4, '0')}`,
    ledger: 1000 + i,
    ledgerClosedAt: new Date(base + i * 1000).toISOString(),
    txHash: `hash-${i}`,
    event: { type: 'Deposit' as const, data: { escrowId: '77', amount: String(i + 1) } },
  }));
  eventStore.append(events);

  // Interleave audit entries that fall between chain events.
  const state = { status: 'Created', fundedAmount: 0, releasedAmount: 0, fundedAmountUnits: '0', releasedAmountUnits: '0' };
  for (let i = 0; i < 20; i += 1) {
    store.audit.append({
      contractId: linked.id,
      action: 'deposit',
      before: state,
      after: state,
      details: {},
      at: new Date(base + i * 30_000 - 500).toISOString(),
    });
  }

  return { app, store, eventStore, contractId: linked.id };
}

describe('GET /api/v1/contracts/:id/timeline bounded merge', () => {
  it('pages through many events with no duplicates or gaps and bounded reads', async () => {
    const { app, eventStore, contractId } = await buildLinkedTimeline();
    const querySpy = jest.spyOn(eventStore, 'query');
    const boundedSpy = jest.spyOn(eventStore, 'getEscrowHistoryAfter');

    const limit = 50;
    const seen: string[] = [];
    const chainLedgers: number[] = [];
    let cursor: string | null = null;
    let pages = 0;

    do {
      const url: string = `/api/v1/contracts/${contractId}/timeline?limit=${limit}${
        cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''
      }`;
      const res = await request(app).get(url).expect(200);
      expect(res.body.data.length).toBeLessThanOrEqual(limit);
      for (const item of res.body.data) {
        if (item.source === 'chain') {
          chainLedgers.push(item.payload.ledger);
          seen.push(`chain:${item.payload.id}`);
        } else {
          seen.push(`api:${item.payload.seq}`);
        }
      }
      pages += 1;
      cursor = res.body.page.nextCursor;
    } while (cursor);

    // 620 chain events + 20 manual audit entries + the create audit entry.
    expect(seen).toHaveLength(CHAIN_EVENT_COUNT + 20 + 1);
    expect(new Set(seen).size).toBe(seen.length);

    // Chain records must be in ascending ledger order with no gaps.
    expect(chainLedgers).toEqual(Array.from({ length: CHAIN_EVENT_COUNT }, (_, i) => 1000 + i));

    // Each page reads at most limit + 1 events from the escrow bucket.
    expect(boundedSpy).toHaveBeenCalledTimes(pages);
    for (const call of boundedSpy.mock.calls) {
      expect(call[1]).toBeLessThanOrEqual(limit + 1);
    }
    // The full-history query loop is never used.
    expect(querySpy).not.toHaveBeenCalled();
  });

  it('keeps pagination correct when starting from a cursor in the middle', async () => {
    const { app, contractId } = await buildLinkedTimeline(120);
    const limit = 10;

    const first = await request(app).get(`/api/v1/contracts/${contractId}/timeline?limit=${limit}`).expect(200);
    let cursor: string | null = first.body.page.nextCursor;
    let steps = 0;
    while (steps < 5 && cursor) {
      const next: request.Response = await request(app)
        .get(`/api/v1/contracts/${contractId}/timeline?limit=${limit}&cursor=${encodeURIComponent(cursor)}`)
        .expect(200);
      const firstItem = next.body.data[0];
      expect(firstItem).toBeDefined();
      steps += 1;
      cursor = next.body.page.nextCursor;
    }
    expect(steps).toBe(5);
  });
});
