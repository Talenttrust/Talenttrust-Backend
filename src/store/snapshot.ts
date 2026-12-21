/** Snapshot export/import. The serialized format is unchanged from the pre-split store. */
import { type StoreContext } from './core';
import { type StoreInternalState } from './types';

/** Export raw internal state for snapshot persistence. */
export function exportState(store: StoreContext): StoreInternalState {
  return {
    contracts: Array.from(store.contracts.values()),
    templates: Array.from(store.templates.values()),
    reputation: Object.fromEntries(store.reputation.entries()),
    clientReputation: Object.fromEntries(store.clientReputation.entries()),
    reviews: structuredClone(store.reviews),
    nextId: store.nextId,
    nextReviewId: store.nextReviewId,
    nextTemplateId: store.nextTemplateId,
    audit: store.audit.toSnapshot(),
  };
}

/** Replace all internal state from a validated snapshot. */
export function importState(store: StoreContext, state: StoreInternalState): void {
  store.contracts = new Map(state.contracts.map((c) => [c.id, c]));
  store.templates = new Map(state.templates.map((t) => [t.id, t]));
  store.reputation = new Map(Object.entries(state.reputation).map(([k, v]) => [k, structuredClone(v)]));
  store.clientReputation = new Map(Object.entries(state.clientReputation).map(([k, v]) => [k, structuredClone(v)]));
  store.reviews = structuredClone(state.reviews);
  store.nextId = state.nextId;
  store.nextReviewId = state.nextReviewId;
  store.nextTemplateId = state.nextTemplateId;
  store.invalidateLeaderboardCache();
  store.audit.loadSnapshot(state.audit);
}
