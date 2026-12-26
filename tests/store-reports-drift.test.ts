import { reconcileParity } from '../src/store/reports';
import { createStoreState } from '../src/store/core';

const contract = {
  id: 1,
  title: 'Test contract',
  client: 'client',
  freelancer: 'freelancer',
  token: 'XLM',
  milestones: [{ index: 0, title: '', amount: 100n, released: false }],
  totalAmount: 100n,
  fundedAmount: 0n,
  releasedAmount: 0n,
  status: 'Created' as const,
  reputationIssued: false,
  chain: {
    escrowId: 'escrow-1',
    linkedAt: new Date().toISOString(),
    lastVerifiedAt: new Date().toISOString(),
    status: 'unverified' as const,
    drift: [],
  },
  version: 1,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

describe('reconcileParity drift events', () => {
  it('emits only when a contract enters drift, then emits again after recovery', async () => {
    const state = createStoreState();
    state.contracts.set(contract.id, contract);
    const events: any[] = [];
    state.events.on((event) => events.push(event));
    let parityStatus: 'in_sync' | 'drift' = 'drift';
    const store = {
      ...state,
      checkParity: async () => {
        contract.chain.status = parityStatus;
        return { status: parityStatus, drift: parityStatus === 'drift' ? [{ field: 'status', api: 'Created', chain: 'Funded' }] : [], checkedAt: new Date().toISOString(), latestLedger: 1 };
      },
    } as any;

    await reconcileParity(store, {} as any);
    await reconcileParity(store, {} as any);
    expect(events.filter((event) => event.eventType === 'contract.drift_detected')).toHaveLength(1);

    parityStatus = 'in_sync';
    await reconcileParity(store, {} as any);
    parityStatus = 'drift';
    await reconcileParity(store, {} as any);
    expect(events.filter((event) => event.eventType === 'contract.drift_detected')).toHaveLength(2);
  });
});
