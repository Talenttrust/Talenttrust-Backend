/** Reputation and reviews: rating, leaderboard, reputation pages, and review listing. */
import { HttpError } from '../amount-error';
import { config } from '../config';
import { assertAllowed } from '../stateMachine';
import { ISO_DATE_RE, MS_PER_DAY, publicContract, toPublic, type StoreContext } from './core';
import { type LeaderboardCache, type RatingHistogram, type Reputation, type ReputationPage, type ReputationRecord, type ReputationSort, type Review, type ReviewRole } from './types';

export const REPUTATION_SORTS: ReputationSort[] = ['score', 'completed', 'average'];

export const round2 = (n: number): number => Math.round(n * 100) / 100;

/** C in the Bayesian score; REPUTATION_PRIOR_WEIGHT (default 5) unless overridden per store. */
export const parsePriorWeight = (override?: number): number =>
  override !== undefined ? override : config.reputationPriorWeight;

export const encodeReputationCursor = (sort: ReputationSort, address: string, windowKey = 'all'): string =>
  Buffer.from(JSON.stringify({ sort, address, window: windowKey }), 'utf8').toString('base64url');

export const decodeReputationCursor = (cursor: string, expectedSort: ReputationSort, expectedWindow = 'all'): string => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid_cursor', 'cursor is malformed');
  }
  if (!parsed || typeof parsed !== 'object') throw new HttpError(400, 'invalid_cursor', 'cursor is malformed');
  const { sort, address, window: cursorWindow } = parsed as { sort?: unknown; address?: unknown; window?: unknown };
  if (sort !== expectedSort || cursorWindow !== expectedWindow || typeof address !== 'string' || !address) {
    throw new HttpError(400, 'invalid_cursor', 'cursor does not match query');
  }
  return address;
};

export function validateComment(store: StoreContext, commentRaw: unknown): string | undefined {
  if (commentRaw === undefined || commentRaw === null) return undefined;
  if (typeof commentRaw !== 'string') {
    throw new HttpError(400, 'invalid_comment', 'comment must be a string');
  }
  const trimmed = commentRaw.trim();
  if (trimmed.length > 1000) {
    throw new HttpError(400, 'invalid_comment', 'comment must be at most 1000 characters');
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new HttpError(400, 'invalid_comment', 'comment must not contain control characters');
  }
  return trimmed.length ? trimmed : undefined;
}

export function validateRating(store: StoreContext, ratingRaw: unknown): number {
  const rating = Number(ratingRaw);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
    throw new HttpError(400, 'invalid_rating', 'rating must be an integer from 1 to 5');
  }
  return rating;
}

export function applyReputation(store: StoreContext, map: Map<string, ReputationRecord>, address: string, rating: number) {
  const r = map.get(address) ?? { completed: 0, total: 0, histogram: [0, 0, 0, 0, 0] as RatingHistogram, lastRatedAt: null };
  r.completed += 1;
  r.total += rating;
  r.histogram[rating - 1] += 1;
  r.lastRatedAt = store.nowIso();
  map.set(address, r);
  store.invalidateLeaderboardCache();
}

export function invalidateLeaderboardCache(store: StoreContext) {
  store.leaderboardCache = null;
  store.windowedLeaderboardCache.clear();
}

/** Record a review and publish `reputation.updated` with the reviewee's new reputation. */
export function createReview(store: StoreContext, 
  id: number,
  input: { reviewer?: unknown; rating?: unknown; comment?: unknown },
): Review {
  const review = store.addReview(id, input);
  const contract = publicContract(toPublic(store.getInternal(id)));
  store.events.emit('reputation.updated', { contract, review, reputation: store.getReputationWithClient(review.reviewee) });
  return review;
}

/** Validate and store a review without emitting events (`rate` publishes `reputation.issued` instead). */
export function addReview(store: StoreContext, 
  id: number,
  input: { reviewer?: unknown; rating?: unknown; comment?: unknown },
): Review {
  const c = store.getInternal(id);
  const { reviewer } = input;
  if (reviewer !== c.client && reviewer !== c.freelancer) {
    throw new HttpError(403, 'forbidden', 'Only the client or freelancer can review this contract');
  }
  if (c.status !== 'Completed' && c.status !== 'Resolved') {
    throw new HttpError('contract_not_completed', `Contract is ${c.status}`);
  }
  const role: ReviewRole =
    reviewer === c.client ? 'client_to_freelancer' : 'freelancer_to_client';
  if (store.reviews.some((r) => r.contractId === id && r.role === role)) {
    throw new HttpError(409, 'already_reviewed', 'Review already submitted for this direction');
  }
  const rating = store.validateRating(input.rating);
  const comment = store.validateComment(input.comment);
  const reviewee = role === 'client_to_freelancer' ? c.freelancer : c.client;
  const review: Review = {
    id: store.nextReviewId++,
    contractId: id,
    reviewer: reviewer as string,
    reviewee,
    role,
    rating,
    createdAt: store.nowIso(),
  };
  if (comment !== undefined) review.comment = comment;
  if (c.status === 'Resolved') review.context = 'disputed';
  store.reviews.push(review);
  if (role === 'client_to_freelancer') {
    store.applyReputation(store.reputation, c.freelancer, rating);
    c.reputationIssued = true;
  } else {
    store.applyReputation(store.clientReputation, c.client, rating);
  }
  store.touch(c);
  return review;
}

/** @security when `caller` is given it must equal contract.client — mirrors issue_reputation's client.require_auth() */
export function rate(store: StoreContext, id: number, ratingRaw: unknown, caller?: string): Reputation {
  const c = store.getInternal(id);
  store.requireClient(c, caller, 'issue reputation');
  assertAllowed('rate', c, { rating: ratingRaw });
  const rating = store.validateRating(ratingRaw);
  store.addReview(id, { reviewer: c.client, rating });
  return store.getReputation(c.freelancer);
}

export function buildLeaderboardCache(store: StoreContext, reputationMap: Map<string, ReputationRecord>, C: number): LeaderboardCache {
  let globalTotal = 0;
  let globalCompleted = 0;
  for (const r of reputationMap.values()) {
    globalTotal += r.total;
    globalCompleted += r.completed;
  }
  const m = globalCompleted > 0 ? globalTotal / globalCompleted : 3;

  const entries: Reputation[] = [];
  for (const [address, r] of reputationMap.entries()) {
    if (r.completed < 1) continue;
    entries.push({
      address,
      completedContracts: r.completed,
      totalRating: r.total,
      averageRating: round2(r.total / r.completed),
      score: round2((C * m + r.total) / (C + r.completed)),
      rank: null,
      histogram: [...r.histogram] as RatingHistogram,
      lastRatedAt: r.lastRatedAt,
    });
  }
  const tieBreak = (a: Reputation, b: Reputation) =>
    b.completedContracts !== a.completedContracts
      ? b.completedContracts - a.completedContracts
      : a.address < b.address
        ? -1
        : a.address > b.address
          ? 1
          : 0;
  const byScore = [...entries].sort((a, b) => (b.score !== a.score ? b.score - a.score : tieBreak(a, b)));
  const byAddress = new Map<string, Reputation>();
  byScore.forEach((entry, idx) => {
    entry.rank = idx + 1;
    byAddress.set(entry.address, entry);
  });
  return {
    priorWeight: C,
    globalMean: m,
    bySort: {
      score: byScore,
      completed: [...byScore].sort(tieBreak),
      average: [...byScore].sort((a, b) => (b.averageRating !== a.averageRating ? b.averageRating - a.averageRating : tieBreak(a, b))),
    },
    byAddress,
  };
}

/** Ranked leaderboard (freelancer ratings), cached per window until the next rating. */
export function getLeaderboardCache(store: StoreContext, window?: { key: string; sinceMs: number }): LeaderboardCache {
  const C = parsePriorWeight(store.priorWeightOverride);
  if (!window) {
    if (store.leaderboardCache && store.leaderboardCache.priorWeight === C) return store.leaderboardCache;
    store.leaderboardCache = store.buildLeaderboardCache(store.reputation, C);
    return store.leaderboardCache;
  }

  const cached = store.windowedLeaderboardCache.get(window.key);
  if (cached && cached.priorWeight === C) return cached;

  const windowedMap = new Map<string, ReputationRecord>();
  for (const review of store.reviews) {
    if (review.role !== 'client_to_freelancer') continue;
    if (Date.parse(review.createdAt) < window.sinceMs) continue;
    const rec = windowedMap.get(review.reviewee) ?? {
      completed: 0,
      total: 0,
      histogram: [0, 0, 0, 0, 0] as RatingHistogram,
      lastRatedAt: null,
    };
    rec.completed += 1;
    rec.total += review.rating;
    rec.histogram[review.rating - 1] += 1;
    if (rec.lastRatedAt === null || review.createdAt > rec.lastRatedAt) {
      rec.lastRatedAt = review.createdAt;
    }
    windowedMap.set(review.reviewee, rec);
  }

  const built = store.buildLeaderboardCache(windowedMap, C);
  store.windowedLeaderboardCache.set(window.key, built);
  return built;
}

export function parseReputationWindow(store: StoreContext, sinceRaw: unknown, windowDaysRaw: unknown): { key: string; sinceMs: number } | undefined {
  const hasSince = sinceRaw !== undefined && sinceRaw !== '';
  const hasWindowDays = windowDaysRaw !== undefined && windowDaysRaw !== '';
  if (hasSince && hasWindowDays) {
    throw new HttpError(400, 'invalid_since', 'since and windowDays are mutually exclusive');
  }
  const nowMs = store.clock().getTime();
  if (hasSince) {
    if (typeof sinceRaw !== 'string' || !ISO_DATE_RE.test(sinceRaw)) {
      throw new HttpError(400, 'invalid_since', 'since must be a valid ISO 8601 date');
    }
    const ms = Date.parse(sinceRaw);
    if (Number.isNaN(ms)) {
      throw new HttpError(400, 'invalid_since', 'since must be a valid ISO 8601 date');
    }
    if (sinceRaw.length === 10 && !new Date(ms).toISOString().startsWith(sinceRaw)) {
      throw new HttpError(400, 'invalid_since', 'since must be a valid calendar date');
    }
    if (ms > nowMs) {
      throw new HttpError(400, 'invalid_since', 'since must not be in the future');
    }
    const canonical = new Date(ms).toISOString();
    return { key: `since:${canonical}`, sinceMs: ms };
  }
  if (hasWindowDays) {
    const n = Number(windowDaysRaw);
    if (typeof windowDaysRaw !== 'string' || !Number.isInteger(n) || n < 1) {
      throw new HttpError(400, 'invalid_since', 'windowDays must be a positive integer');
    }
    return { key: `windowDays:${n}`, sinceMs: nowMs - n * MS_PER_DAY };
  }
  return undefined;
}

export function cloneReputation(store: StoreContext, r: Reputation): Reputation {
  return { ...r, histogram: [...r.histogram] as RatingHistogram };
}

export function getReputation(store: StoreContext, address: string): Reputation {
  const cache = store.getLeaderboardCache();
  const cached = cache.byAddress.get(address);
  if (cached) return store.cloneReputation(cached);
  return {
    address,
    completedContracts: 0,
    totalRating: 0,
    averageRating: 0,
    score: cache.priorWeight > 0 ? round2(cache.globalMean) : 0,
    rank: null,
    histogram: [0, 0, 0, 0, 0],
    lastRatedAt: null,
  };
}

/** Paginated leaderboard: sort=score|completed|average, minCompleted (default 1), limit 1..100, optional since/windowDays. */
export function listReputation(store: StoreContext, 
  query: { sort?: unknown; minCompleted?: unknown; limit?: unknown; cursor?: unknown; since?: unknown; windowDays?: unknown } = {},
): ReputationPage {
  const sortRaw = query.sort === undefined || query.sort === '' ? 'score' : query.sort;
  if (typeof sortRaw !== 'string' || !REPUTATION_SORTS.includes(sortRaw as ReputationSort)) {
    throw new HttpError(400, 'invalid_sort', 'sort must be one of score, completed, average');
  }
  const sort = sortRaw as ReputationSort;

  let minCompleted = 1;
  if (query.minCompleted !== undefined && query.minCompleted !== '') {
    const n = Number(query.minCompleted);
    if (typeof query.minCompleted !== 'string' || !Number.isInteger(n) || n < 0) {
      throw new HttpError(400, 'invalid_min_completed', 'minCompleted must be a non-negative integer');
    }
    minCompleted = n;
  }

  let limit = 20;
  if (query.limit !== undefined && query.limit !== '') {
    const n = Number(query.limit);
    if (typeof query.limit !== 'string' || !Number.isInteger(n) || n < 1 || n > 100) {
      throw new HttpError(400, 'invalid_limit', 'limit must be an integer 1..100');
    }
    limit = n;
  }

  const window = store.parseReputationWindow(query.since, query.windowDays);
  const windowKey = window ? window.key : 'all';

  let cursorAddress: string | undefined;
  if (query.cursor !== undefined && query.cursor !== '') {
    if (typeof query.cursor !== 'string') throw new HttpError(400, 'invalid_cursor', 'cursor must be a string');
    cursorAddress = decodeReputationCursor(query.cursor, sort, windowKey);
  }

  const filtered = store.getLeaderboardCache(window).bySort[sort].filter((r) => r.completedContracts >= minCompleted);
  let startIndex = 0;
  if (cursorAddress !== undefined) {
    const idx = filtered.findIndex((r) => r.address === cursorAddress);
    if (idx === -1) throw new HttpError(400, 'invalid_cursor', 'cursor not found in result set');
    startIndex = idx + 1;
  }
  const slice = filtered.slice(startIndex, startIndex + limit);
  const hasMore = startIndex + limit < filtered.length;
  return {
    data: slice.map((r) => store.cloneReputation(r)),
    page: {
      limit,
      nextCursor: hasMore && slice.length ? encodeReputationCursor(sort, slice[slice.length - 1].address, windowKey) : null,
      hasMore,
    },
  };
}

export function getReputationWithClient(store: StoreContext, address: string): Reputation & {
  asClient: { completedContracts: number; averageRating: number };
} {
  const base = store.getReputation(address);
  const cr = store.clientReputation.get(address) ?? { completed: 0, total: 0 };
  return {
    ...base,
    asClient: {
      completedContracts: cr.completed,
      averageRating: cr.completed ? Math.round((cr.total / cr.completed) * 100) / 100 : 0,
    },
  };
}

export function listReviews(store: StoreContext, 
  address: string,
  filter: { role?: string; limit?: number; cursor?: number } = {},
): { reviews: Review[]; nextCursor: number | null } {
  if (filter.limit !== undefined && (!Number.isInteger(filter.limit) || filter.limit < 1 || filter.limit > 100)) {
    throw new HttpError(400, 'invalid_limit', 'limit must be an integer between 1 and 100');
  }
  if (filter.cursor !== undefined && (!Number.isInteger(filter.cursor) || filter.cursor < 1)) {
    throw new HttpError(400, 'invalid_cursor', 'cursor must be a positive integer');
  }
  const limit = filter.limit ?? 20;
  const all = store.reviews
    .filter((r) => r.reviewee === address)
    .filter((r) => !filter.role || r.role === filter.role)
    .sort((a, b) => b.id - a.id);
  const cursor = filter.cursor;
  const start = cursor ? all.findIndex((r) => r.id < cursor) : 0;
  const slice = all.slice(start < 0 ? 0 : start, start < 0 ? 0 : start + limit);
  const nextCursor = start < 0 ? null : start + limit < all.length ? slice[slice.length - 1]?.id ?? null : null;
  return { reviews: slice, nextCursor };
}
