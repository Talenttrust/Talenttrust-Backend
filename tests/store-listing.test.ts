import { compareContracts, isAfterCursor, matchesFilters, parseSort } from '../src/store/listing';
import type { InternalContract } from '../src/store/types';

function makeContract(overrides: Partial<InternalContract> = {}): InternalContract {
  return {
    id: 1,
    title: 'Alpha Website',
    client: 'GCLIENT',
    freelancer: 'GFREELANCER',
    token: 'USDC',
    milestones: [],
    totalAmount: 100n,
    fundedAmount: 0n,
    releasedAmount: 0n,
    status: 'Created',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  } as InternalContract;
}

describe('parseSort', () => {
  it('parses ascending and descending sort fields', () => {
    expect(parseSort('createdAt')).toEqual({ field: 'createdAt', desc: false });
    expect(parseSort('-totalAmount')).toEqual({ field: 'totalAmount', desc: true });
    expect(parseSort('-updatedAt')).toEqual({ field: 'updatedAt', desc: true });
  });

  it('rejects unknown sort fields with a 400 invalid_query error', () => {
    expect(() => parseSort('title')).toThrow(expect.objectContaining({ status: 400, code: 'invalid_query' }));
    expect(() => parseSort('-')).toThrow(expect.objectContaining({ status: 400, code: 'invalid_query' }));
    expect(() => parseSort('')).toThrow(expect.objectContaining({ status: 400, code: 'invalid_query' }));
  });
});

describe('matchesFilters', () => {
  const contract = makeContract();

  it('matches when no filters are given', () => {
    expect(matchesFilters(contract, undefined)).toBe(true);
    expect(matchesFilters(contract, {})).toBe(true);
  });

  it('filters by status, token, and title search', () => {
    expect(matchesFilters(contract, { status: ['Created', 'Funded'] })).toBe(true);
    expect(matchesFilters(contract, { status: ['Funded'] })).toBe(false);
    expect(matchesFilters(contract, { token: 'USDC' })).toBe(true);
    expect(matchesFilters(contract, { token: 'XLM' })).toBe(false);
    expect(matchesFilters(contract, { q: 'alpha' })).toBe(true);
    expect(matchesFilters(contract, { q: 'beta' })).toBe(false);
  });

  it('filters by party, honoring the role when given', () => {
    expect(matchesFilters(contract, { party: 'GCLIENT' })).toBe(true);
    expect(matchesFilters(contract, { party: 'GFREELANCER' })).toBe(true);
    expect(matchesFilters(contract, { party: 'GOTHER' })).toBe(false);
    expect(matchesFilters(contract, { party: 'GCLIENT', role: 'client' })).toBe(true);
    expect(matchesFilters(contract, { party: 'GCLIENT', role: 'freelancer' })).toBe(false);
    expect(matchesFilters(contract, { party: 'GFREELANCER', role: 'freelancer' })).toBe(true);
  });

  it('filters by creation window and chain linkage', () => {
    expect(matchesFilters(contract, { createdAfter: '2025-12-31T00:00:00.000Z' })).toBe(true);
    expect(matchesFilters(contract, { createdAfter: '2026-01-02T00:00:00.000Z' })).toBe(false);
    expect(matchesFilters(contract, { createdBefore: '2026-01-02T00:00:00.000Z' })).toBe(true);
    expect(matchesFilters(contract, { createdBefore: '2025-12-31T00:00:00.000Z' })).toBe(false);
    expect(matchesFilters(contract, { linked: false })).toBe(true);
    expect(matchesFilters(contract, { linked: true })).toBe(false);
    const linked = makeContract({ chain: { escrowId: '3' } as InternalContract['chain'] });
    expect(matchesFilters(linked, { linked: true })).toBe(true);
  });
});

describe('compareContracts', () => {
  it('orders by the sort field, ascending or descending', () => {
    const older = makeContract({ id: 1, createdAt: '2026-01-01T00:00:00.000Z' });
    const newer = makeContract({ id: 2, createdAt: '2026-01-02T00:00:00.000Z' });
    expect(compareContracts(older, newer, 'createdAt', false)).toBeLessThan(0);
    expect(compareContracts(older, newer, 'createdAt', true)).toBeGreaterThan(0);
    const sorted = [newer, older].sort((a, b) => compareContracts(a, b, 'createdAt', false));
    expect(sorted.map((c) => c.id)).toEqual([1, 2]);
  });

  it('compares totalAmount numerically and breaks ties by id', () => {
    const small = makeContract({ id: 2, totalAmount: 9n });
    const large = makeContract({ id: 1, totalAmount: 100n });
    expect(compareContracts(small, large, 'totalAmount', false)).toBeLessThan(0);
    expect(compareContracts(small, large, 'totalAmount', true)).toBeGreaterThan(0);
    const a = makeContract({ id: 1 });
    const b = makeContract({ id: 2 });
    expect(compareContracts(a, b, 'createdAt', false)).toBeLessThan(0);
    expect(compareContracts(a, b, 'createdAt', true)).toBeLessThan(0);
    expect(compareContracts(a, a, 'createdAt', false)).toBe(0);
  });
});

describe('isAfterCursor', () => {
  it('keeps only rows strictly after the cursor in ascending order', () => {
    const cursor = { sort: 'createdAt', lastValue: '2026-01-01T00:00:00.000Z', lastId: 1 };
    expect(isAfterCursor(makeContract({ id: 2, createdAt: '2026-01-02T00:00:00.000Z' }), cursor, 'createdAt', false)).toBe(true);
    expect(isAfterCursor(makeContract({ id: 1 }), cursor, 'createdAt', false)).toBe(false);
    expect(isAfterCursor(makeContract({ id: 2 }), cursor, 'createdAt', false)).toBe(true);
    expect(isAfterCursor(makeContract({ id: 3, createdAt: '2025-12-31T00:00:00.000Z' }), cursor, 'createdAt', false)).toBe(false);
  });

  it('reverses the value comparison for descending order, keeping the id tiebreak', () => {
    const cursor = { sort: '-totalAmount', lastValue: '100', lastId: 5 };
    expect(isAfterCursor(makeContract({ id: 6, totalAmount: 9n }), cursor, 'totalAmount', true)).toBe(true);
    expect(isAfterCursor(makeContract({ id: 6, totalAmount: 200n }), cursor, 'totalAmount', true)).toBe(false);
    expect(isAfterCursor(makeContract({ id: 6, totalAmount: 100n }), cursor, 'totalAmount', true)).toBe(true);
    expect(isAfterCursor(makeContract({ id: 5, totalAmount: 100n }), cursor, 'totalAmount', true)).toBe(false);
  });
});
