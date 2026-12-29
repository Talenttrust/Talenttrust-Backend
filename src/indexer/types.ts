/**
 * Types for the event indexer.
 * Decoded contract events from the Soroban escrow contract.
 */

export interface EventMetadata {
  id: string;
  ledger: number;
  ledgerClosedAt: string;
  txHash: string;
}

export const EVENT_TYPES = [
  'Created',
  'Deposit',
  'Release',
  'Dispute',
  'Resolved',
  'Cancel',
  'Reputation',
  'Paused',
  'Init',
  'Unknown',
] as const;

export type EventType = (typeof EVENT_TYPES)[number];

export type EscrowEvent =
  | { type: 'Created'; data: CreatedEvent }
  | { type: 'Deposit'; data: DepositEvent }
  | { type: 'Release'; data: ReleaseEvent }
  | { type: 'Dispute'; data: DisputeEvent }
  | { type: 'Resolved'; data: ResolvedEvent }
  | { type: 'Cancel'; data: CancelEvent }
  | { type: 'Reputation'; data: ReputationEvent }
  | { type: 'Paused'; data: PausedEvent }
  | { type: 'Init'; data: InitEvent }
  | { type: 'Unknown'; data: UnknownEvent };

export interface CreatedEvent {
  escrowId: string;
  client: string;
  freelancer: string;
  total: string;
}

export interface DepositEvent {
  escrowId: string;
  amount: string;
}

export interface ReleaseEvent {
  escrowId: string;
  index: number;
  amount: string;
}

export interface DisputeEvent {
  escrowId: string;
  caller: string;
}

export interface ResolvedEvent {
  escrowId: string;
  toFreelancer: string;
  toClient: string;
}

export interface CancelEvent {
  escrowId: string;
  refund: string;
}

export interface ReputationEvent {
  escrowId: string;
  freelancer: string;
  rating: number;
}

export interface PausedEvent {
  paused: boolean;
}

export interface InitEvent {
  admin: string;
}

export interface UnknownEvent {
  topics: string[];
  value: string;
}

export interface IndexedEvent extends EventMetadata {
  event: EscrowEvent;
}

export function escrowIdOf(event: EscrowEvent): string | undefined {
  switch (event.type) {
    case 'Created':
    case 'Deposit':
    case 'Release':
    case 'Dispute':
    case 'Resolved':
    case 'Cancel':
    case 'Reputation':
      return event.data.escrowId;
    case 'Paused':
    case 'Init':
    case 'Unknown':
      return undefined;
  }
}

export interface EventStoreState {
  cursor: string | null;
  events: IndexedEvent[];
}

export interface EventQueryFilter {
  escrowId?: string;
  type?: string;
  fromLedger?: number;
  toLedger?: number;
  txHash?: string;
  limit?: number;
  cursor?: string;
}

export interface EventStore {
  getCursor(): string | null;
  setCursor(cursor: string): void;
  clearCursor(): void;
  append(events: IndexedEvent[]): IndexedEvent[];
  query(filter: EventQueryFilter): { data: IndexedEvent[]; nextCursor?: string };
  exportState(): EventStoreState;
  importState(state: EventStoreState): void;
  /**
   * Return up to `limit` events for an escrow that sort after a position in the
   * caller's order. `compareToPosition` must be monotonic over the escrow bucket.
   */
  getEscrowHistoryAfter?(
    escrowId: string,
    limit: number,
    compareToPosition: (event: IndexedEvent) => number,
  ): IndexedEvent[];
}

export interface RunOnceOptions {
  limit?: number;
  maxPages?: number;
  timeBudgetMs?: number;
}

export interface RunOnceResult {
  processed: number;
  pages: number;
  cursor: string;
  latestLedger: number;
}

export interface IndexerState {
  cursor: string | null;
  lastRunAt: string | null;
  lastError: string | null;
  eventsStored: number;
  lagLedgers: number;
  latestLedger: number | null;
  lastIndexedLedger: number | null;
  gapDetected: boolean;
}

export interface GetEventsResponse {
  events: Array<{
    id: string;
    ledger: number;
    ledgerClosedAt: string;
    txHash: string;
    topic: string[];
    value: string;
  }>;
  cursor: string;
  latestLedger: number;
}
