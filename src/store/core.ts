/** Shared store state, context, and cross-cutting helpers (clock, audit, events, milestone parsing) used by every store module. */
import { checkedAdd, parseAmount } from '../amount';
import { HttpError } from '../amount-error';
import { AuditStore, type AuditAction, type AuditContext, type AuditState } from '../audit';
import { StoreEventEmitter } from '../events';
import { type AllowedAction } from '../stateMachine';
import { type Clock, type ContractRevision, type ContractStatus, type Cursor, type Dispute, type DisputeQueue, type DisputeRecord, type DisputeSort, type DisputeStatusFilter, type DisputeView, type DriftItem, type EscrowContract, type InternalContract, type InternalTemplate, type LeaderboardCache, type Milestone, type MutationRecorder, type QueryFilters, type Reputation, type ReputationPage, type ReputationRecord, type Review, type StatementRow, type StoreInternalState, type Template } from './types';

export type EscrowStoreOptions = Clock | StoreEventEmitter | { clock?: Clock; priorWeight?: number; events?: StoreEventEmitter };

export interface StoreState {
  contracts: Map<number, InternalContract>;
  reputation: Map<string, ReputationRecord>;
  clientReputation: Map<string, ReputationRecord>;
  leaderboardCache: LeaderboardCache | null;
  windowedLeaderboardCache: Map<string, LeaderboardCache>;
  priorWeightOverride?: number;
  readonly clock: Clock;
  readonly events: StoreEventEmitter;
  reviews: Review[];
  nextReviewId: number;
  nextId: number;
  templates: Map<number, InternalTemplate>;
  nextTemplateId: number;
  mutationRecorder: MutationRecorder;
  audit: AuditStore;
  auditContext: AuditContext | undefined;
}

export interface StoreOperations {
  emitEvent(action: string, contractId: number, args: unknown[], result: unknown): void;
  withAuditContext<T>(ctx: AuditContext, fn: () => T): T;
  auditState(id: number): AuditState | undefined;
  recordAudit(action: AuditAction, contractId: number, before: AuditState | undefined, args: unknown[]): void;
  setMutationRecorder(recorder: MutationRecorder): void;
  now(): Date;
  nowIso(): string;
  currentTime(): string;
  validateCreationDeadline(value: unknown, now: number): string;
  expireIfDue(c: InternalContract, now?: Date): InternalContract;
  list(filter?: { status?: string; party?: string; linked?: boolean }): EscrowContract[];
  query(opts: { filters?: QueryFilters; sort?: string; limit?: number; after?: Cursor }): {
    data: EscrowContract[];
    hasMore: boolean;
    nextCursor: Cursor | null;
  };
  getInternal(id: number): InternalContract;
  get(id: number): EscrowContract;
  create(input: {
    title?: unknown;
    client?: unknown;
    freelancer?: unknown;
    token?: unknown;
    milestones?: unknown;
    fundingDeadline?: unknown;
    templateId?: unknown;
    budget?: unknown;
  }): EscrowContract;
  edit(id: number, input: { client?: unknown; title?: unknown; milestones?: unknown }): EscrowContract;
  getRevisions(id: number): ContractRevision[];
  delete(id: number, clientRaw: unknown): void;
  allowedActions(id: number, as?: string): { status: ContractStatus; actions: AllowedAction[] };
  requireClient(c: InternalContract, caller: string | undefined, action: string): void;
  touch(c: InternalContract): EscrowContract;
  deposit(id: number, amountRaw: unknown, caller?: string): EscrowContract;
  release(id: number, index: number, caller?: string): EscrowContract;
  openDispute(id: number, raisedByRaw: unknown, reason: unknown, caller?: string): EscrowContract;
  resolveDispute(id: number, freelancerBpsRaw: unknown, resolvedBy?: string): EscrowContract;
  cancel(id: number, caller?: string): EscrowContract;
  validateComment(commentRaw: unknown): string | undefined;
  validateRating(ratingRaw: unknown): number;
  applyReputation(map: Map<string, ReputationRecord>, address: string, rating: number): void;
  invalidateLeaderboardCache(): void;
  createReview(id: number, input: { reviewer?: unknown; rating?: unknown; comment?: unknown }): Review;
  addReview(id: number, input: { reviewer?: unknown; rating?: unknown; comment?: unknown }): Review;
  extendDeadline(id: number, client: unknown, fundingDeadline: unknown): EscrowContract;
  sweepExpired(): number[];
  rate(id: number, ratingRaw: unknown, caller?: string): Reputation;
  linkEscrow(id: number, escrowIdRaw: unknown, chainReader: import('../chain').ChainReader): Promise<EscrowContract>;
  checkParity(id: number, chainReader: import('../chain').ChainReader): Promise<{
    status: 'in_sync' | 'drift';
    drift: DriftItem[];
    checkedAt: string;
    latestLedger: number;
  }>;
  reconcileParity(chainReader: import('../chain').ChainReader, options?: { concurrency?: number; timeBudgetMs?: number }): Promise<{
    checked: number;
    inSync: number;
    drifted: number;
    unreachable: number;
    driftedContractIds: number[];
    timedOut: boolean;
  }>;
  buildLeaderboardCache(reputationMap: Map<string, ReputationRecord>, C: number): LeaderboardCache;
  getLeaderboardCache(window?: { key: string; sinceMs: number }): LeaderboardCache;
  parseReputationWindow(sinceRaw: unknown, windowDaysRaw: unknown): { key: string; sinceMs: number } | undefined;
  cloneReputation(r: Reputation): Reputation;
  getReputation(address: string): Reputation;
  listReputation(query?: { sort?: unknown; minCompleted?: unknown; limit?: unknown; cursor?: unknown; since?: unknown; windowDays?: unknown }): ReputationPage;
  getReputationWithClient(address: string): Reputation & {
    asClient: { completedContracts: number; averageRating: number };
  };
  toDisputeRecord(c: InternalContract, now: Date, slaHours: number): DisputeRecord;
  compareDisputes(sort: DisputeSort, a: { held: bigint; openedAt: string; id: number }, b: { held: bigint; openedAt: string; id: number }): number;
  listDisputes(opts: {
    status: DisputeStatusFilter;
    sort: DisputeSort;
    overdueOnly: boolean;
    limit: number;
    cursor?: string;
    now: Date;
    slaHours: number;
  }): DisputeQueue;
  getDispute(contractId: number, now: Date, slaHours: number): DisputeView;
  getInternalTemplate(id: number): InternalTemplate;
  parseTemplateMilestones(mode: unknown, raw: unknown): InternalTemplate['milestones'];
  resolveTemplate(t: InternalTemplate, budgetRaw: unknown): InternalContract['milestones'];
  listTemplates(filter?: { owner?: string }): Template[];
  getTemplate(id: number): Template;
  createTemplate(input: { owner?: unknown; name?: unknown; description?: unknown; mode?: unknown; milestones?: unknown }): Template;
  updateTemplate(id: number, owner: unknown, input: { name?: unknown; description?: unknown; mode?: unknown; milestones?: unknown }): Template;
  deleteTemplate(id: number, owner: unknown): void;
  getStatement(address: string, from: Date, to: Date, role: 'client' | 'freelancer' | 'all'): StatementRow[];
  stats(): { contracts: number; byStatus: Record<string, number>; byToken: Record<string, { contracts: number; totalEscrowedUnits: string; totalReleasedUnits: string }>; totalEscrowed: number; totalEscrowedUnits: string; totalReleased: number; totalReleasedUnits: string };
  listReviews(address: string, filter?: { role?: string; limit?: number; cursor?: number }): { reviews: Review[]; nextCursor: number | null };
  exportState(): StoreInternalState;
  importState(state: StoreInternalState): void;
  seed(): void;
}

/** Shared mutable state plus every store operation; internal cross-calls go
 * through this context so public mutations still pass through the facade
 * (and its audit/metrics instrumentation) exactly as before the split. */
export type StoreContext = StoreState & StoreOperations;

export function createStoreState(clockOrOptions: EscrowStoreOptions = () => new Date()): StoreState {
  let clock: Clock = () => new Date();
  let events = new StoreEventEmitter();
  let priorWeightOverride: number | undefined;
  if (typeof clockOrOptions === 'function') {
    clock = clockOrOptions;
  } else if (clockOrOptions instanceof StoreEventEmitter) {
    events = clockOrOptions;
  } else {
    clock = clockOrOptions.clock ?? clock;
    events = clockOrOptions.events ?? events;
    priorWeightOverride = clockOrOptions.priorWeight;
  }
  return {
    contracts: new Map<number, InternalContract>(),
    reputation: new Map<string, ReputationRecord>(),
    clientReputation: new Map<string, ReputationRecord>(),
    leaderboardCache: null,
    windowedLeaderboardCache: new Map(),
    priorWeightOverride,
    clock,
    events,
    reviews: [],
    nextReviewId: 1,
    nextId: 1,
    templates: new Map<number, InternalTemplate>(),
    nextTemplateId: 1,
    mutationRecorder: () => undefined,
    audit: new AuditStore(),
    auditContext: undefined,
  };
}

export const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?$/;

export const MS_PER_DAY = 86_400_000;

/**
 * Public projection of a contract for HTTP responses: dispute reasons are
 * confidential and only served by the admin dispute routes.
 */
export function publicContract<T extends { dispute?: Dispute }>(c: T): T {
  if (!c.dispute) return c;
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { reason: _reason, ...disputeRest } = c.dispute;
  return { ...c, dispute: disputeRest as Dispute };
}

export const MAX_MILESTONES = 20;

export const HOUR_MS = 60 * 60 * 1000;

export const DAY_MS = 24 * HOUR_MS;

export const DEFAULT_FUNDING_WINDOW_MS = 14 * DAY_MS;

export const MAX_FUNDING_WINDOW_MS = 90 * DAY_MS;

/** Store methods counted by escrow_mutations_total, mapped to their `action` label. */
export const INSTRUMENTED_MUTATIONS: Array<[string, string]> = [
  ['create', 'create'],
  ['deposit', 'deposit'],
  ['release', 'release'],
  ['openDispute', 'dispute'],
  ['resolveDispute', 'resolve'],
  ['cancel', 'cancel'],
  ['rate', 'rate'],
  ['edit', 'edit'],
  ['extendDeadline', 'extend_deadline'],
  ['delete', 'withdraw'],
];

export const parseIsoMillis = (value: unknown): number | undefined => {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
  ) {
    return undefined;
  }
  const millis = Date.parse(value);
  return Number.isFinite(millis) ? millis : undefined;
};

export const MAX_REVISIONS = 50;

/** Validate a milestones array into internal (bigint) milestones. */
export function parseMilestones(input: unknown): InternalContract['milestones'] {
  if (!Array.isArray(input) || input.length === 0) {
    throw new HttpError(400, 'invalid_milestones', 'milestones must be a non-empty array');
  }
  if (input.length > MAX_MILESTONES) {
    throw new HttpError(400, 'invalid_milestones', `at most ${MAX_MILESTONES} milestones`);
  }
  return input.map((m: unknown, index: number) => {
    const raw =
      typeof m === 'number' || typeof m === 'string' || typeof m === 'boolean'
        ? { amount: m }
        : ((m ?? {}) as { title?: unknown; amount?: unknown });
    const amount = parseAmount(raw.amount, `milestone ${index} amount`);
    return {
      index,
      title: typeof raw.title === 'string' && raw.title ? raw.title : `Milestone ${index + 1}`,
      amount,
      released: false,
    };
  });
}

/** Sum milestone amounts with overflow check (mirrors contract checked_add). */
export function sumMilestones(milestones: InternalContract['milestones']): bigint {
  let total = 0n;
  for (let i = 0; i < milestones.length; i++) {
    total = checkedAdd(total, milestones[i].amount, `milestone ${i} amount`);
  }
  return total;
}

/** JSON-safe snapshot of milestones for revision history. */
export const publicMilestones = (milestones: InternalContract['milestones']): Milestone[] =>
  milestones.map((m) => ({
    index: m.index,
    title: m.title,
    amount: Number(m.amount),
    amountUnits: m.amount.toString(),
    released: m.released,
  }));

/** Project an internal contract to the public API shape. */
export function toPublic(c: InternalContract): EscrowContract {
  return {
    id: c.id,
    title: c.title,
    client: c.client,
    freelancer: c.freelancer,
    token: c.token,
    milestones: publicMilestones(c.milestones),
    totalAmount: Number(c.totalAmount),    // deprecated
    totalAmountUnits: c.totalAmount.toString(),
    fundedAmount: Number(c.fundedAmount),  // deprecated
    fundedAmountUnits: c.fundedAmount.toString(),
    releasedAmount: Number(c.releasedAmount), // deprecated
    releasedAmountUnits: c.releasedAmount.toString(),
    status: c.status,
    reputationIssued: c.reputationIssued,
    dispute: c.dispute,
    chain: c.chain,
    revision: c.revision,
    version: c.version,
    templateId: c.templateId,
    templateVersion: c.templateVersion,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
    fundingDeadline: c.fundingDeadline,
    expiredAt: c.expiredAt,
    refundableAmount: c.refundableAmount === undefined ? undefined : Number(c.refundableAmount),
    refundableAmountUnits: c.refundableAmount?.toString(),
  };
}

/** Publish the webhook event for a successful mutation (dispute reasons stay confidential). */
export function emitEvent(store: StoreContext, action: string, contractId: number, args: unknown[], result: unknown) {
  const internal = store.contracts.get(contractId);
  if (!internal) return;
  const contract = publicContract(toPublic(internal));
  switch (action) {
    case 'create':
      store.events.emit('contract.created', { contract });
      break;
    case 'deposit':
      store.events.emit(contract.status === 'Funded' ? 'contract.funded' : 'contract.updated', { contract });
      break;
    case 'release':
      store.events.emit('milestone.released', { contract, milestone: contract.milestones[Number(args[1])] });
      break;
    case 'dispute':
      store.events.emit('dispute.raised', { contract, dispute: contract.dispute });
      break;
    case 'resolve':
      store.events.emit('dispute.resolved', { contract, dispute: contract.dispute });
      break;
    case 'cancel':
      store.events.emit('contract.cancelled', { contract });
      break;
    case 'rate':
      store.events.emit('reputation.issued', { contract, reputation: result as Record<string, unknown> });
      break;
  }
}

/**
 * Run `fn` with the given actor/request id attached to any audit entries it
 * creates (store methods are synchronous, so the context cannot leak).
 */
export function withAuditContext<T>(store: StoreContext, ctx: AuditContext, fn: () => T): T {
  const previous = store.auditContext;
  store.auditContext = ctx;
  try {
    return fn();
  } finally {
    store.auditContext = previous;
  }
}

export function auditState(store: StoreContext, id: number): AuditState | undefined {
  const c = store.contracts.get(id);
  if (!c) return undefined;
  return {
    status: c.status,
    fundedAmount: Number(c.fundedAmount),
    releasedAmount: Number(c.releasedAmount),
    fundedAmountUnits: c.fundedAmount.toString(),
    releasedAmountUnits: c.releasedAmount.toString(),
  };
}

export function recordAudit(store: StoreContext, action: AuditAction, contractId: number, before: AuditState | undefined, args: unknown[]) {
  // For 'withdraw' the contract has already been deleted; use the before snapshot for both states.
  const isWithdrawn = action === 'withdraw';
  const c = store.contracts.get(contractId);
  const after = isWithdrawn
    ? { status: 'Withdrawn', fundedAmount: 0, releasedAmount: 0, fundedAmountUnits: '0', releasedAmountUnits: '0' }
    : store.auditState(contractId);
  if (!isWithdrawn && (!c || !after)) return;
  const prev = before ?? { status: 'N/A', fundedAmount: 0, releasedAmount: 0, fundedAmountUnits: '0', releasedAmountUnits: '0' };
  const delta = (field: 'fundedAmountUnits' | 'releasedAmountUnits') => BigInt((after as AuditState)[field]!) - BigInt(prev[field]!);
  let details: Record<string, unknown> = {};
  if (action === 'create') details = { title: c!.title, totalAmount: Number(c!.totalAmount), totalAmountUnits: c!.totalAmount.toString() };
  else if (action === 'deposit') details = { amount: Number(delta('fundedAmountUnits')), amountUnits: delta('fundedAmountUnits').toString() };
  else if (action === 'release') {
    details = { index: args[1], amount: Number(delta('releasedAmountUnits')), amountUnits: delta('releasedAmountUnits').toString() };
  } else if (action === 'dispute') details = { raisedBy: c!.dispute?.raisedBy }; // reason stays confidential
  else if (action === 'resolve') {
    const held = BigInt(prev.fundedAmountUnits!) - BigInt(prev.releasedAmountUnits!);
    const toFreelancer = delta('releasedAmountUnits');
    details = {
      freelancerBps: c!.dispute?.freelancerBps,
      toFreelancer: Number(toFreelancer),
      toClient: Number(held - toFreelancer),
      toFreelancerUnits: toFreelancer.toString(),
      toClientUnits: (held - toFreelancer).toString(),
    };
  } else if (action === 'rate') details = { rating: Number(args[1]) };
  else if (action === 'edit') {
    // args[1] is the input object; expose only changed field names (not values)
    const input = args[1] as { title?: unknown; milestones?: unknown } | undefined;
    const changedFields: string[] = [];
    if (input && Object.prototype.hasOwnProperty.call(input, 'title')) changedFields.push('title');
    if (input && Object.prototype.hasOwnProperty.call(input, 'milestones')) changedFields.push('milestones');
    details = { changedFields, revision: c!.revision };
  } else if (action === 'extend_deadline') {
    // args[2] is the new fundingDeadline ISO string
    details = { newDeadline: c!.fundingDeadline };
  }
  // 'withdraw' leaves details empty — no sensitive contract data
  const ctx = store.auditContext ?? {};
  store.audit.append({
    contractId,
    action,
    ctx: { ...ctx, actor: ctx.actor ?? (action === 'dispute' ? c?.dispute?.raisedBy : undefined) },
    before: prev,
    after: after as AuditState,
    details,
    at: store.nowIso(),
  });
}

/** Install a callback invoked once per mutation with its action and result (`ok` or error code). */
export function setMutationRecorder(store: StoreContext, recorder: MutationRecorder): void {
  store.mutationRecorder = recorder;
}

export function now(store: StoreContext): Date {
  return store.clock();
}

export function nowIso(store: StoreContext): string {
  return store.now().toISOString();
}

export function currentTime(store: StoreContext): string {
  return store.nowIso();
}

export function validateCreationDeadline(store: StoreContext, value: unknown, now: number): string {
  if (value === undefined) return new Date(now + DEFAULT_FUNDING_WINDOW_MS).toISOString();
  const deadline = parseIsoMillis(value);
  if (deadline === undefined || deadline < now + HOUR_MS || deadline > now + MAX_FUNDING_WINDOW_MS) {
    throw new HttpError(400, 'invalid_deadline', 'fundingDeadline must be 1 hour to 90 days in the future');
  }
  return new Date(deadline).toISOString();
}

/** Lazily expire a still-unfunded contract whose funding deadline has passed; refunds partial funding. */
export function expireIfDue(store: StoreContext, c: InternalContract, now = store.now()): InternalContract {
  if (c.status === 'Created' && now.getTime() >= Date.parse(c.fundingDeadline)) {
    c.status = 'Expired';
    c.expiredAt = now.toISOString();
    const held = c.fundedAmount - c.releasedAmount;
    c.refundableAmount = held > 0n ? held : 0n;
    c.fundedAmount = c.releasedAmount;
    c.updatedAt = now.toISOString();
    c.version += 1;
  }
  return c;
}

export function getInternal(store: StoreContext, id: number): InternalContract {
  const c = store.contracts.get(id);
  if (!c) throw new HttpError(404, 'contract_not_found', `Contract ${id} not found`);
  return store.expireIfDue(c);
}

/**
 * Party check used when the request is authenticated (wallet auth). Mirrors
 * the contract's `require_auth()` rules. `caller === undefined` means the
 * request was not authenticated (auth disabled) and keeps legacy behaviour.
 */
export function requireClient(store: StoreContext, c: InternalContract, caller: string | undefined, action: string) {
  if (caller !== undefined && caller !== c.client) {
    throw new HttpError(403, 'forbidden', `Only the contract client can ${action}`);
  }
}

/** Single point that records a successful state change: bumps `version` and `updatedAt`. */
export function touch(store: StoreContext, c: InternalContract): EscrowContract {
  c.version += 1;
  c.updatedAt = store.nowIso();
  return toPublic(c);
}
