
import { StrKey } from '@stellar/stellar-sdk';
import { HttpError } from './amount-error';
import { AuditStore, type AuditAction, type AuditContext } from './audit';
import { config, envInt } from './config';
import { StoreEventEmitter } from './events';
import { type AllowedAction } from './stateMachine';
import { cancel, create, deleteContract, deposit, edit, extendDeadline, get, getAllowedActions, getRevisions, linkEscrow, release, seed, sweepExpired } from './store/contracts';
import { INSTRUMENTED_MUTATIONS, auditState, createStoreState, currentTime, emitEvent, expireIfDue, getInternal, now, nowIso, recordAudit, requireClient, setMutationRecorder, touch, type StoreContext, validateCreationDeadline, withAuditContext } from './store/core';
import { compareDisputes, getDispute, listDisputes, openDispute, resolveDispute, toDisputeRecord } from './store/disputes';
import { list, query } from './store/listing';
import { checkParity, getStatement, reconcileParity, stats } from './store/reports';
import { addReview, applyReputation, buildLeaderboardCache, cloneReputation, createReview, getLeaderboardCache, getReputation, getReputationWithClient, invalidateLeaderboardCache, listReputation, listReviews, parseReputationWindow, rate, validateComment, validateRating } from './store/reputation';
import { exportState, importState } from './store/snapshot';
import { createTemplate, deleteTemplate, getInternalTemplate, getTemplate, listTemplates, parseTemplateMilestones, resolveTemplate, updateTemplate } from './store/templates';
import { type Clock, type ContractRevision, type ContractStatus, type Cursor, type DisputeQueue, type DisputeSort, type DisputeStatusFilter, type DisputeView, type DriftItem, type EscrowContract, type MutationRecorder, type QueryFilters, type Reputation, type ReputationPage, type Review, type StatementRow, type StoreInternalState, type Template } from './store/types';

export { publicContract } from './store/core';
export { DEFAULT_DISPUTE_LIMIT, MAX_DISPUTE_LIMIT } from './store/disputes';
export { LIST_STATUSES } from './store/listing';
export type { ContractStatus, SortSpec, Cursor, QueryFilters, TemplateMode, TemplateMilestone, Template, InternalTemplate, Milestone, Dispute, DriftItem, ChainInfo, EscrowContract, ContractRevision, StatementRow, RatingHistogram, ReputationSort, Reputation, ReputationPage, ReputationRecord, ReviewRole, Review, DisputeStatusFilter, DisputeSort, DisputeView, DisputeQueue, InternalContract, Clock, MutationRecorder, StoreInternalState } from './store/types';
export { HttpError } from './amount-error';

export interface TemplateListResult {
  data: Template[];
  page: { limit: number; nextCursor: string | null; hasMore: boolean };
}

const DEFAULT_TEMPLATE_LIMIT = 20;
const MAX_TEMPLATE_LIMIT = 100;

const encodeTemplateCursor = (id: number): string =>
  Buffer.from(JSON.stringify({ id }), 'utf8').toString('base64url');

const decodeTemplateCursor = (cursor: string): number => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid_cursor', 'cursor is malformed');
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new HttpError(400, 'invalid_cursor', 'cursor is malformed');
  }
  const { id } = parsed as { id?: unknown };
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) {
    throw new HttpError(400, 'invalid_cursor', 'cursor is malformed');
  }
  return id;
};


/**
 * EscrowStore facade (issue #1785).
 *
 * The implementation lives in focused modules under src/store/ (types, core,
 * listing, contracts, disputes, reputation, templates, reports, snapshot);
 * this class only owns the shared state/context, the audit/metrics mutation
 * instrumentation, and one delegating method per public operation. Public
 * names are re-exported below so existing imports from './store' are
 * unchanged, and the snapshot format is untouched.
 */
export class EscrowStore {
  private contractsByEscrowId = new Map<string, number>();
  readonly events: StoreEventEmitter;
  audit: AuditStore;
  private readonly ctx: StoreContext;

  /** Monotonic counter bumped on every state change; snapshot persistence uses it as a dirty marker. */
  private changeVersion = 0;

  constructor(
    clockOrOptions: Clock | StoreEventEmitter | { clock?: Clock; priorWeight?: number; events?: StoreEventEmitter } = () => new Date(),
  ) {
    const state = createStoreState(clockOrOptions);
    this.audit = state.audit;
    this.events = state.events;
    const ctx: StoreContext = {
      ...state,
      emitEvent: (...args) => emitEvent(ctx, ...args),
      withAuditContext: (...args) => this.withAuditContext(...args),
      auditState: (...args) => auditState(ctx, ...args),
      recordAudit: (...args) => recordAudit(ctx, ...args),
      setMutationRecorder: (...args) => this.setMutationRecorder(...args),
      now: (...args) => now(ctx, ...args),
      nowIso: (...args) => nowIso(ctx, ...args),
      currentTime: (...args) => this.currentTime(...args),
      validateCreationDeadline: (...args) => validateCreationDeadline(ctx, ...args),
      expireIfDue: (...args) => expireIfDue(ctx, ...args),
      list: (...args) => this.list(...args),
      query: (...args) => this.query(...args),
      getInternal: (...args) => getInternal(ctx, ...args),
      get: (...args) => this.get(...args),
      create: (...args) => this.create(...args),
      edit: (...args) => this.edit(...args),
      getRevisions: (...args) => this.getRevisions(...args),
      delete: (...args) => this.delete(...args),
      allowedActions: (...args) => this.allowedActions(...args),
      requireClient: (...args) => requireClient(ctx, ...args),
      touch: (...args) => touch(ctx, ...args),
      deposit: (...args) => this.deposit(...args),
      release: (...args) => this.release(...args),
      openDispute: (...args) => this.openDispute(...args),
      resolveDispute: (...args) => this.resolveDispute(...args),
      cancel: (...args) => this.cancel(...args),
      validateComment: (...args) => validateComment(ctx, ...args),
      validateRating: (...args) => validateRating(ctx, ...args),
      applyReputation: (...args) => applyReputation(ctx, ...args),
      invalidateLeaderboardCache: (...args) => invalidateLeaderboardCache(ctx, ...args),
      createReview: (...args) => this.createReview(...args),
      addReview: (...args) => addReview(ctx, ...args),
      extendDeadline: (...args) => this.extendDeadline(...args),
      sweepExpired: (...args) => this.sweepExpired(...args),
      rate: (...args) => this.rate(...args),
      linkEscrow: (...args) => this.linkEscrow(...args),
      checkParity: (...args) => this.checkParity(...args),
      reconcileParity: (...args) => this.reconcileParity(...args),
      buildLeaderboardCache: (...args) => buildLeaderboardCache(ctx, ...args),
      getLeaderboardCache: (...args) => getLeaderboardCache(ctx, ...args),
      parseReputationWindow: (...args) => parseReputationWindow(ctx, ...args),
      cloneReputation: (...args) => cloneReputation(ctx, ...args),
      getReputation: (...args) => this.getReputation(...args),
      listReputation: (...args) => this.listReputation(...args),
      getReputationWithClient: (...args) => this.getReputationWithClient(...args),
      toDisputeRecord: (...args) => toDisputeRecord(ctx, ...args),
      compareDisputes: (...args) => compareDisputes(ctx, ...args),
      listDisputes: (...args) => this.listDisputes(...args),
      getDispute: (...args) => this.getDispute(...args),
      getInternalTemplate: (...args) => getInternalTemplate(ctx, ...args),
      parseTemplateMilestones: (...args) => parseTemplateMilestones(ctx, ...args),
      resolveTemplate: (...args) => resolveTemplate(ctx, ...args),
      listTemplates: (...args) => this.listTemplates(...args),
      getTemplate: (...args) => this.getTemplate(...args),
      createTemplate: (...args) => this.createTemplate(...args),
      updateTemplate: (...args) => this.updateTemplate(...args),
      deleteTemplate: (...args) => this.deleteTemplate(...args),
      getStatement: (...args) => this.getStatement(...args),
      stats: (...args) => this.stats(...args),
      listReviews: (...args) => this.listReviews(...args),
      exportState: (...args) => this.exportState(...args),
      importState: (...args) => this.importState(...args),
      seed: (...args) => this.seed(...args),
    };
    // audit/events stay live views of the facade fields: callers (and tests)
    // may replace store.audit, and operations must see the replacement.
    Object.defineProperties(ctx, {
      audit: {
        get: () => this.audit,
        set: (value: AuditStore) => { this.audit = value; },
        enumerable: true,
        configurable: true,
      },
      events: { get: () => this.events, enumerable: true, configurable: true },
    });
    this.ctx = ctx;
  // State fields were runtime properties of EscrowStore before the split
  // (TypeScript `private` is compile-time only); keep them reachable on the
  // facade as live views of the context so existing runtime access works.
  Object.defineProperties(this, Object.fromEntries([
    'contracts',
    'reputation',
    'clientReputation',
    'leaderboardCache',
    'windowedLeaderboardCache',
    'priorWeightOverride',
    'clock',
    'reviews',
    'nextReviewId',
    'nextId',
    'templates',
    'nextTemplateId',
    'mutationRecorder',
    'auditContext',
  ].map((field) => [field, {
    get: () => (ctx as unknown as Record<string, unknown>)[field],
    set: (value: unknown) => { (ctx as unknown as Record<string, unknown>)[field] = value; },
    enumerable: true,
    configurable: true,
  }])));
    for (const [method, action] of INSTRUMENTED_MUTATIONS) {
      const self = this as unknown as Record<string, (...args: unknown[]) => unknown>;
      const original = self[method].bind(this);
      self[method] = (...args: unknown[]) => {
        const contractId = method === 'create' ? undefined : (args[0] as number);
        const before = contractId === undefined ? undefined : ctx.auditState(contractId);
        const beforeVersion = contractId === undefined ? undefined : this.contracts.get(contractId)?.version;
        const beforeInternal = action === 'withdraw' && contractId !== undefined ? this.contracts.get(contractId) : undefined;
        const beforePublic = beforeInternal ? publicContract(toPublic(beforeInternal)) : undefined;
        let result: unknown;
        try {
          result = original(...args);
        } catch (err) {
          ctx.mutationRecorder(action, err instanceof HttpError ? err.code : 'error');
          throw err;
        }
        this.markChanged();
        ctx.mutationRecorder(action, 'ok');
        const affectedId = contractId ?? (result as { id: number }).id;
        ctx.recordAudit(action as AuditAction, affectedId, before, args);
        ctx.emitEvent(action, affectedId, args, result);
        // Skip audit entry for no-op edits where no contract fields changed (version unchanged).
        const isNoopEdit =
          action === 'edit' &&
          beforeVersion !== undefined &&
          this.contracts.get(affectedId)?.version === beforeVersion;
        if (!isNoopEdit) {
          this.recordAudit(action as AuditAction, affectedId, before, args);
        }
        this.emitEvent(action, affectedId, args, result, beforePublic);
        return result;
      };
    }
  }

  private emitEvent(action: string, contractId: number, args: unknown[], result: unknown, beforePublic?: EscrowContract) {
    if (action === 'withdraw') {
      if (beforePublic) this.events.emit('contract.withdrawn', { contract: beforePublic });
      return;
    }

  /** Monotonic marker of the last state change (cheap: a single counter read). */
  stateVersion(): number {
    return this.changeVersion;
  }

  /** Record that the store state changed, so snapshot persistence knows it must write. */
  private markChanged(): void {
    this.changeVersion += 1;
  }

  /**
   * Run `fn` with the given actor/request id attached to any audit entries it
   * creates (store methods are synchronous, so the context cannot leak).
   */
  withAuditContext<T>(ctx: AuditContext, fn: () => T): T {
      return withAuditContext(this.ctx, ctx, fn);
    } else if (action === 'expire') {
      details = { expiredAt: c!.expiredAt, refundableAmountUnits: (c!.refundableAmount ?? 0n).toString() };
    // 'withdraw' leaves details empty — no sensitive contract data.
    // Expiry is triggered by reads/sweeps, never attributed to the caller.
      ctx: {
        ...ctx,
        actor:
          action === 'expire'
            ? undefined
            : (ctx.actor ?? (action === 'dispute' ? c?.dispute?.raisedBy : undefined)),
      },
  }

  /** Install a callback invoked once per mutation with its action and result (`ok` or error code). */
  setMutationRecorder(recorder: MutationRecorder): void {
      setMutationRecorder(this.ctx, recorder);
  }

  currentTime(): string {
      this.markChanged();
      return currentTime(this.ctx);
      const before = this.auditState(c.id);
      this.recordAudit('expire', c.id, before, []);
      this.events.emit('contract.expired', { contract: publicContract(toPublic(c)) });
  }

  list(filter: { status?: string; party?: string; linked?: boolean } = {}): EscrowContract[] {
      return list(this.ctx, filter);
  }

  /** Filtered, sorted, keyset-paginated listing (ties broken by id). */
  query(opts: { filters?: QueryFilters; sort?: string; limit?: number; after?: Cursor }): {
    data: EscrowContract[];
    hasMore: boolean;
    nextCursor: Cursor | null;
  } {
      return query(this.ctx, opts);
  }

  get(id: number): EscrowContract {
      return get(this.ctx, id);
  }

  /** O(1) lookup of a linked contract by its on-chain escrow id. */
  findByEscrowId(escrowId: string): EscrowContract | undefined {
    const id = this.contractsByEscrowId.get(escrowId);
    if (id === undefined) return undefined;
    const c = this.contracts.get(id);
    if (!c || c.chain?.escrowId !== escrowId) {
      this.contractsByEscrowId.delete(escrowId);
      return undefined;
    }
    return toPublic(this.expireIfDue(c));
  }

  create(input: {
    title?: unknown;
    client?: unknown;
    freelancer?: unknown;
    token?: unknown;
    milestones?: unknown;
    fundingDeadline?: unknown;
    templateId?: unknown;
    budget?: unknown;
  }): EscrowContract {
      return create(this.ctx, input);
    if (typeof client !== 'string' || !StrKey.isValidEd25519PublicKey(client)) {
      throw new HttpError(400, 'invalid_address', 'client must be a valid Stellar G... public key');
    }
    if (typeof freelancer !== 'string' || !StrKey.isValidEd25519PublicKey(freelancer)) {
      throw new HttpError(400, 'invalid_address', 'freelancer must be a valid Stellar G... public key');
    if (input.token !== undefined && input.token !== '') {
      if (typeof input.token !== 'string' || (input.token !== 'XLM' && !StrKey.isValidContract(input.token))) {
        throw new HttpError(400, 'invalid_address', 'token must be XLM or a valid Stellar C... contract id');
      }
    }
  }

  edit(
    id: number,
    input: { client?: unknown; title?: unknown; milestones?: unknown },
  ): EscrowContract {
      return edit(this.ctx, id, input);
    if (changes.length === 0) {
      return toPublic(c);
    }

  }

  getRevisions(id: number): ContractRevision[] {
      return getRevisions(this.ctx, id);
  }

  delete(id: number, clientRaw: unknown): void {
      deleteContract(this.ctx, id, clientRaw);
    if (c.chain?.escrowId) {
      this.contractsByEscrowId.delete(c.chain.escrowId);
    }
    this.markChanged();
  }

  /** Allowed actions for contract `id` per the shared state machine (`as` only affects the dispute party check). */
  allowedActions(id: number, as?: string): { status: ContractStatus; actions: AllowedAction[] } {
    this.markChanged();
      return getAllowedActions(this.ctx, id, as);
  }

  /** @security when `caller` is given it must equal contract.client — mirrors deposit_funds's client.require_auth() */
  deposit(id: number, amountRaw: unknown, caller?: string): EscrowContract {
      return deposit(this.ctx, id, amountRaw, caller);
  }

  /** @security when `caller` is given it must equal contract.client — mirrors release_milestone's client.require_auth() */
  release(id: number, index: number, caller?: string): EscrowContract {
      return release(this.ctx, id, index, caller);
  }

  /**
   * @security when `caller` (authenticated address) is given it must be the
   * client or freelancer — mirrors caller.require_auth(). A body `raisedBy` is
   * accepted for backwards compatibility but rejected (403) if it differs.
   */
  openDispute(id: number, raisedByRaw: unknown, reason: unknown, caller?: string): EscrowContract {
      return openDispute(this.ctx, id, raisedByRaw, reason, caller);
  }

  /** `resolvedBy` is the id of the scoped API key that authorised the resolution, if any. */
  resolveDispute(id: number, freelancerBpsRaw: unknown, resolvedBy?: string): EscrowContract {
      return resolveDispute(this.ctx, id, freelancerBpsRaw, resolvedBy);
  }

  /** @security when `caller` is given it must equal contract.client — mirrors cancel_contract's client.require_auth() */
  cancel(id: number, caller?: string): EscrowContract {
      return cancel(this.ctx, id, caller);
  }

  /** Record a review and publish `reputation.updated` with the reviewee's new reputation. */
  createReview(
    id: number,
    input: { reviewer?: unknown; rating?: unknown; comment?: unknown },
  ): Review {
      return createReview(this.ctx, id, input);
  }

  /** Client-only: move the funding deadline later (at most 90 days from now). */
  extendDeadline(id: number, client: unknown, fundingDeadline: unknown): EscrowContract {
      return extendDeadline(this.ctx, id, client, fundingDeadline);
  }

  /** Expire every due unfunded contract; returns the ids expired by this sweep (idempotent). */
  sweepExpired(): number[] {
      return sweepExpired(this.ctx);
  }

  /** @security when `caller` is given it must equal contract.client — mirrors issue_reputation's client.require_auth() */
  rate(id: number, ratingRaw: unknown, caller?: string): Reputation {
      return rate(this.ctx, id, ratingRaw, caller);
  }

  async linkEscrow(
    id: number,
    escrowIdRaw: unknown,
    chainReader: import('./chain').ChainReader,
    caller?: string,
  ): Promise<EscrowContract> {
      return linkEscrow(this.ctx, id, escrowIdRaw, chainReader);
    this.requireClient(c, caller, 'link escrow');
    const existingId = this.contractsByEscrowId.get(escrowId);
    if (existingId !== undefined && existingId !== id && this.contracts.has(existingId)) {
      throw new HttpError(
        409,
        'chain_escrow_taken',
        `On-chain escrow ${escrowId} is already linked to contract ${existingId}`,
      );
    this.contractsByEscrowId.set(escrowId, c.id);
  }

  async checkParity(
    id: number,
    chainReader: import('./chain').ChainReader,
  ): Promise<{
    status: 'in_sync' | 'drift';
    drift: DriftItem[];
    checkedAt: string;
    latestLedger: number;
  }> {
      return checkParity(this.ctx, id, chainReader);
  }

  /**
   * Check parity for a single linked contract and emit `contract.drift_detected`
   * when drift is found. Shared by `reconcileParity` and event-driven parity checks.
   */
  async checkParityAndEmitDrift(
    id: number,
    chainReader: import('./chain').ChainReader,
  ): Promise<{
    status: 'in_sync' | 'drift';
    drift: DriftItem[];
    checkedAt: string;
    latestLedger: number;
  }> {
    const wasDrifting = this.contracts.get(id)?.chain?.status === 'drift';
    const parity = await this.checkParity(id, chainReader);
    if (parity.status === 'drift' && !wasDrifting) {
      const c = this.contracts.get(id);
      if (c) {
        this.events.emit('contract.drift_detected', {
          contractId: c.id,
          escrowId: c.chain?.escrowId,
          drift: parity.drift,
          checkedAt: parity.checkedAt,
          latestLedger: parity.latestLedger,
          contract: publicContract(toPublic(c)),
        });
      }
    }
    return parity;
  }

  /**
   * Reconcile parity for all linked contracts with bounded concurrency and a
   * time budget. Least recently verified contracts are checked first so
   * consecutive budget-limited runs cover the whole set. A chain failure for
   * one contract is recorded and does not abort the run. Emits
   * `contract.drift_detected` for each drifted contract.
   */
  async reconcileParity(
    chainReader: import('./chain').ChainReader,
    options: { concurrency?: number; timeBudgetMs?: number } = {},
  ): Promise<{
    checked: number;
    inSync: number;
    drifted: number;
    unreachable: number;
    skipped: number;
    driftedContractIds: number[];
    timedOut: boolean;
  }> {
      return reconcileParity(this.ctx, chainReader, options);
    const lastVerifiedMs = (c: InternalContract): number => {
      const raw = c.chain?.lastVerifiedAt;
      if (!raw) return Number.NEGATIVE_INFINITY;
      const ms = Date.parse(raw);
      return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
    };
      .sort((a, b) => {
        const aVerified = lastVerifiedMs(a);
        const bVerified = lastVerifiedMs(b);
        if (aVerified !== bVerified) return aVerified < bVerified ? -1 : 1;
        return a.id - b.id;
      });
          this.checkParityAndEmitDrift(c.id, chainReader),
        if (cursor >= linked.length) return;
    const skipped = linked.length - cursor;
    if (skipped > 0) timedOut = true;
      skipped,
  }

  getReputation(address: string): Reputation {
      return getReputation(this.ctx, address);
  }

  /** Paginated leaderboard: sort=score|completed|average, minCompleted (default 1), limit 1..100, optional since/windowDays. */
  listReputation(
    query: { sort?: unknown; minCompleted?: unknown; limit?: unknown; cursor?: unknown; since?: unknown; windowDays?: unknown } = {},
  ): ReputationPage {
      return listReputation(this.ctx, query);
  }

  getReputationWithClient(address: string): Reputation & {
    asClient: { completedContracts: number; averageRating: number };
  } {
      return getReputationWithClient(this.ctx, address);
  }

  /** Admin dispute queue: every contract that has (had) a dispute, with SLA tracking. */
  listDisputes(opts: {
    status: DisputeStatusFilter;
    sort: DisputeSort;
    overdueOnly: boolean;
    limit: number;
    cursor?: string;
    now: Date;
    slaHours: number;
  }): DisputeQueue {
      return listDisputes(this.ctx, opts);
  }

  getDispute(contractId: number, now: Date, slaHours: number): DisputeView {
      return getDispute(this.ctx, contractId, now, slaHours);
  }

      return listTemplates(this.ctx, filter);
  listTemplates(filter: { owner?: string; limit?: number; cursor?: string } = {}): TemplateListResult {
    const limit = filter.limit ?? DEFAULT_TEMPLATE_LIMIT;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_TEMPLATE_LIMIT) {
      throw new HttpError(400, 'invalid_limit', `limit must be an integer between 1 and ${MAX_TEMPLATE_LIMIT}`);
    }
    const afterId = filter.cursor !== undefined ? decodeTemplateCursor(filter.cursor) : undefined;
    const matching = [...this.templates.values()]
      .filter((t) => (!filter.owner || t.owner === filter.owner) && (afterId === undefined || t.id > afterId))
      .sort((a, b) => a.id - b.id);
    const hasMore = matching.length > limit;
    const slice = hasMore ? matching.slice(0, limit) : matching;
    const nextCursor = hasMore && slice.length > 0 ? encodeTemplateCursor(slice[slice.length - 1].id) : null;
    return {
      data: slice.map(toPublicTemplate),
      page: { limit, nextCursor, hasMore },
    };
  }

  getTemplate(id: number): Template {
      return getTemplate(this.ctx, id);
  }

  createTemplate(input: { owner?: unknown; name?: unknown; description?: unknown; mode?: unknown; milestones?: unknown }): Template {
      return createTemplate(this.ctx, input);
    if (typeof owner !== 'string' || !StrKey.isValidEd25519PublicKey(owner)) {
      throw new HttpError(400, 'invalid_address', 'owner must be a valid Stellar G... public key');
    }
    const maxTemplates = envInt('MAX_TEMPLATES_PER_OWNER', { default: 100 });
    let ownerCount = 0;
    for (const existing of this.templates.values()) {
      if (existing.owner === owner) ownerCount += 1;
    }
    if (ownerCount >= maxTemplates) {
      throw new HttpError(409, 'template_limit_reached', `Owner cannot have more than ${maxTemplates} templates`);
    }
    this.markChanged();
  }

  /** Owner-only; bumps `version`. Contracts already created keep their copied milestones. */
  updateTemplate(
    id: number,
    owner: unknown,
    input: { name?: unknown; description?: unknown; mode?: unknown; milestones?: unknown },
  ): Template {
    this.markChanged();
      return updateTemplate(this.ctx, id, owner, input);
  }

  deleteTemplate(id: number, owner: unknown): void {
    this.markChanged();
      deleteTemplate(this.ctx, id, owner);
  }

  /**
   * Statement rows for `address` (as client and/or freelancer) for contracts created in
   * [from, to). Dispute reasons are never included.
   */
  getStatement(address: string, from: Date, to: Date, role: 'client' | 'freelancer' | 'all'): StatementRow[] {
      return getStatement(this.ctx, address, from, to, role);
  }

  stats() {
      return stats(this.ctx);
  }

  listReviews(
    address: string,
    filter: { role?: string; limit?: number; cursor?: number } = {},
  ): { reviews: Review[]; nextCursor: number | null } {
      return listReviews(this.ctx, address, filter);
  }

  /** Export raw internal state for snapshot persistence. */
  exportState(): StoreInternalState {
      return exportState(this.ctx);
  }

  /** Replace all internal state from a validated snapshot. */
  importState(state: StoreInternalState): void {
    this.markChanged();
      importState(this.ctx, state);
    this.contractsByEscrowId = new Map();
    for (const c of state.contracts) {
      if (c.chain?.escrowId) this.contractsByEscrowId.set(c.chain.escrowId, c.id);
    }
  }

  /** Seed a few demo engagements so the API is explorable out of the box. */
  seed(): this {
    const demoClientA = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 1));
    const demoFreelancerA = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 2));
    const demoClientB = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 3));
    const demoFreelancerB = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 4));
    const demoToken = StrKey.encodeContract(Buffer.alloc(32, 5));

      seed(this.ctx);
      return this;
      client: demoClientA,
      freelancer: demoFreelancerA,
      token: demoToken,
      client: demoClientB,
      freelancer: demoFreelancerB,
      token: demoToken,
  }
}
