/** Public and internal types for the escrow store. Extracted from src/store.ts (issue #1785); src/store.ts re-exports the public names so existing imports are unchanged. */
import { type AuditSnapshot } from '../audit';
import { SORT_FIELDS } from './listing';

export type ContractStatus =
  | 'Created'
  | 'Funded'
  | 'Completed'
  | 'Disputed'
  | 'Resolved'
  | 'Cancelled'
  | 'Expired';

export type SortSpec =
  | 'createdAt'
  | '-createdAt'
  | 'updatedAt'
  | '-updatedAt'
  | 'totalAmount'
  | '-totalAmount';

/** Keyset cursor: the sort it was issued for plus the last row's sort value and id. */
export interface Cursor {
  sort: string;
  lastValue: string;
  lastId: number;
}

export interface QueryFilters {
  status?: string[];
  party?: string;
  role?: 'client' | 'freelancer';
  token?: string;
  createdAfter?: string;
  createdBefore?: string;
  linked?: boolean;
  q?: string;
}

export type TemplateMode = 'fixed' | 'percent';

/** Template milestone: a fixed amount (base units) or a share of the budget in basis points. */
export interface TemplateMilestone {
  title: string;
  /** @deprecated lossy above 2^53; use amountUnits */
  amount?: number;
  amountUnits?: string;
  percentBps?: number;
}

export interface Template {
  id: number;
  owner: string;
  name: string;
  description?: string;
  mode: TemplateMode;
  milestones: TemplateMilestone[];
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface InternalTemplate extends Omit<Template, 'milestones'> {
  milestones: Array<{ title: string; amount?: bigint; percentBps?: number }>;
}

export interface Milestone {
  index: number;
  title: string;
  /** @deprecated lossy above 2^53; use amountUnits */
  amount: number | string;
  /** Canonical decimal-string representation of the milestone amount (base units). */
  amountUnits: string;
  released: boolean;
}

export interface Dispute {
  raisedBy: string;
  reason: string;
  openedAt: string;
  freelancerBps?: number;
  resolvedAt?: string;
  /** API key id that resolved the dispute (when scoped API keys are configured). */
  resolvedBy?: string;
}

export interface DriftItem {
  field: string;
  api: unknown;
  chain: unknown;
}

export interface ChainInfo {
  escrowId: string;
  linkedAt: string;
  lastVerifiedAt: string;
  status: 'in_sync' | 'drift' | 'unverified';
  drift: DriftItem[];
}

export interface EscrowContract {
  id: number;
  title: string;
  client: string;
  freelancer: string;
  token: string;
  milestones: Milestone[];
  /** @deprecated lossy above 2^53; use totalAmountUnits */
  totalAmount: number | string;
  /** Canonical decimal-string total (base units). */
  totalAmountUnits: string;
  /** @deprecated lossy above 2^53; use fundedAmountUnits */
  fundedAmount: number | string;
  /** Canonical decimal-string funded amount (base units). */
  fundedAmountUnits: string;
  /** @deprecated lossy above 2^53; use releasedAmountUnits */
  releasedAmount: number | string;
  /** Canonical decimal-string released amount (base units). */
  releasedAmountUnits: string;
  status: ContractStatus;
  reputationIssued: boolean;
  dispute?: Dispute;
  chain?: ChainInfo;
  /** Term revision number; starts at 1 and increments on every edit. */
  revision: number;
  /** Entity version for ETag / If-Match; starts at 1 and increments on every state change. */
  version: number;
  /** Template the milestones were generated from, if any (and its version at the time). */
  templateId?: number;
  templateVersion?: number;
  createdAt: string;
  updatedAt: string;
  /** Contracts still `Created` (not fully funded) at this instant expire. */
  fundingDeadline: string;
  expiredAt?: string;
  /** @deprecated lossy above 2^53; use refundableAmountUnits */
  refundableAmount?: number;
  /** Amount returned to the client when a partially funded contract expired (base units). */
  refundableAmountUnits?: string;
}

export interface ContractRevision {
  revision: number;
  at: string;
  changes: Array<{ field: 'title' | 'milestones'; from: unknown; to: unknown }>;
}

/** One row of a party's activity statement (CSV/JSON export). */
export interface StatementRow {
  contract_id: string;
  title: string;
  role: 'client' | 'freelancer';
  counterparty: string;
  token: string;
  status: ContractStatus;
  /** @deprecated lossy above 2^53; use total_amount_units */
  total_amount: number;
  funded_amount: number;
  released_amount: number;
  outstanding_amount: number;
  /** Exact base-unit amounts as decimal strings. */
  total_amount_units: string;
  funded_amount_units: string;
  released_amount_units: string;
  outstanding_amount_units: string;
  dispute_freelancer_bps: number | null;
  created_at: string;
  updated_at: string;
}

export type RatingHistogram = [number, number, number, number, number];

export type ReputationSort = 'score' | 'completed' | 'average';

export interface Reputation {
  address: string;
  completedContracts: number;
  totalRating: number;
  averageRating: number;
  /** Bayesian score: round2((C * m + total) / (C + completed)), m = global mean rating (3 when none). */
  score: number;
  /** 1-based rank by score among rated freelancers; null when unrated. */
  rank: number | null;
  /** Count of 1★..5★ ratings. */
  histogram: RatingHistogram;
  lastRatedAt: string | null;
}

export interface ReputationPage {
  data: Reputation[];
  page: { limit: number; nextCursor: string | null; hasMore: boolean };
}

export interface ReputationRecord {
  completed: number;
  total: number;
  histogram: RatingHistogram;
  lastRatedAt: string | null;
}

export interface LeaderboardCache {
  priorWeight: number;
  globalMean: number;
  bySort: Record<ReputationSort, Reputation[]>;
  byAddress: Map<string, Reputation>;
}

export type ReviewRole = 'client_to_freelancer' | 'freelancer_to_client';

export interface Review {
  id: number;
  contractId: number;
  reviewer: string;
  reviewee: string;
  role: ReviewRole;
  rating: number;
  comment?: string;
  context?: 'disputed';
  createdAt: string;
}

export type DisputeStatusFilter = 'open' | 'resolved' | 'all';

export type DisputeSort = 'oldest' | 'newest' | 'value';

/** Admin view of a dispute (includes the confidential reason). */
export interface DisputeView {
  contractId: number;
  title: string;
  client: string;
  freelancer: string;
  raisedBy: string;
  raisedByRole: 'client' | 'freelancer';
  reason: string;
  openedAt: string;
  ageHours: number;
  /** @deprecated lossy above 2^53; use heldUnits */
  held: number;
  /** Escrow value still held while the dispute is open (base units); 0 once resolved. */
  heldUnits: string;
  slaDeadline: string;
  overdue: boolean;
  resolvedAt?: string;
  freelancerBps?: number;
}

export interface DisputeQueue {
  data: DisputeView[];
  summary: { open: number; overdue: number; totalHeld: number };
  page: { limit: number; count: number; nextCursor: string | null };
}

export interface DisputeRecord {
  view: DisputeView;
  held: bigint;
  open: boolean;
}

export interface DisputeCursor {
  s: DisputeSort;
  k: string;
  i: number;
}

/** Internal store record — keeps bigints for arithmetic. */
export interface InternalContract {
  id: number;
  title: string;
  client: string;
  freelancer: string;
  token: string;
  milestones: Array<{
    index: number;
    title: string;
    amount: bigint;
    released: boolean;
  }>;
  totalAmount: bigint;
  fundedAmount: bigint;
  releasedAmount: bigint;
  status: ContractStatus;
  reputationIssued: boolean;
  dispute?: Dispute;
  chain?: ChainInfo;
  revision: number;
  revisions: ContractRevision[];
  version: number;
  templateId?: number;
  templateVersion?: number;
  createdAt: string;
  updatedAt: string;
  fundingDeadline: string;
  expiredAt?: string;
  refundableAmount?: bigint;
}

export type Clock = () => Date;

export type MutationRecorder = (action: string, result: string) => void;

export interface StoreInternalState {
  contracts: InternalContract[];
  templates: InternalTemplate[];
  reputation: Record<string, ReputationRecord>;
  clientReputation: Record<string, ReputationRecord>;
  reviews: Review[];
  nextId: number;
  nextReviewId: number;
  nextTemplateId: number;
  audit: AuditSnapshot;
}

export type SortField = (typeof SORT_FIELDS)[number];
