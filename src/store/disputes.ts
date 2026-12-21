/** Dispute operations and the admin dispute-queue views/cursors. */
import { HttpError } from '../amount-error';
import { TRANSITIONS, assertAllowed } from '../stateMachine';
import { type StoreContext } from './core';
import { type DisputeCursor, type DisputeQueue, type DisputeRecord, type DisputeSort, type DisputeStatusFilter, type DisputeView, type EscrowContract, type InternalContract } from './types';

export const DEFAULT_DISPUTE_LIMIT = 20;

export const MAX_DISPUTE_LIMIT = 100;

export const encodeDisputeCursor = (c: DisputeCursor): string => Buffer.from(JSON.stringify(c)).toString('base64url');

export const decodeDisputeCursor = (raw: string): DisputeCursor => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid_cursor', 'cursor is not a valid queue cursor');
  }
  const c = parsed as { s?: unknown; k?: unknown; i?: unknown };
  if (
    (c?.s !== 'oldest' && c?.s !== 'newest' && c?.s !== 'value') ||
    typeof c?.k !== 'string' ||
    !Number.isInteger(c?.i) ||
    (c.i as number) < 1
  ) {
    throw new HttpError(400, 'invalid_cursor', 'cursor is not a valid queue cursor');
  }
  if (c.s === 'value' && !/^(0|[1-9][0-9]*)$/.test(c.k)) {
    throw new HttpError(400, 'invalid_cursor', 'cursor is not a valid queue cursor');
  }
  return { s: c.s, k: c.k, i: c.i as number };
};

/**
 * @security when `caller` (authenticated address) is given it must be the
 * client or freelancer — mirrors caller.require_auth(). A body `raisedBy` is
 * accepted for backwards compatibility but rejected (403) if it differs.
 */
export function openDispute(store: StoreContext, id: number, raisedByRaw: unknown, reason: unknown, caller?: string): EscrowContract {
  const c = store.getInternal(id);
  let raisedBy = raisedByRaw;
  if (caller !== undefined) {
    if (caller !== c.client && caller !== c.freelancer) {
      throw new HttpError(403, 'forbidden', 'Only the client or freelancer can open a dispute');
    }
    if (raisedByRaw !== undefined && raisedByRaw !== caller) {
      throw new HttpError(403, 'forbidden', 'raisedBy must match the authenticated address');
    }
    raisedBy = caller;
  }
  assertAllowed('dispute', c, { raisedBy });
  c.status = TRANSITIONS.dispute.nextStatus(c);
  c.dispute = {
    raisedBy: raisedBy as string,
    reason: typeof reason === 'string' && reason ? reason : 'No reason given',
    openedAt: store.nowIso(),
  };
  return store.touch(c);
}

/** `resolvedBy` is the id of the scoped API key that authorised the resolution, if any. */
export function resolveDispute(store: StoreContext, id: number, freelancerBpsRaw: unknown, resolvedBy?: string): EscrowContract {
  const c = store.getInternal(id);
  assertAllowed('resolve', c, { freelancerBps: freelancerBpsRaw });
  const bps = Number(freelancerBpsRaw);
  // Mirror the contract's integer arithmetic exactly:
  //   to_freelancer = held * bps / 10000  (integer division — truncation)
  //   to_client     = held - to_freelancer
  //   to_freelancer + to_client == held  (always)
  const held = c.fundedAmount - c.releasedAmount;
  const toFreelancer = (held * BigInt(bps)) / 10000n;
  c.releasedAmount = c.releasedAmount + toFreelancer;
  c.status = TRANSITIONS.resolve.nextStatus(c);
  if (c.dispute) {
    c.dispute.freelancerBps = bps;
    c.dispute.resolvedAt = store.nowIso();
    if (resolvedBy !== undefined) c.dispute.resolvedBy = resolvedBy;
  }
  return store.touch(c);
}

export function toDisputeRecord(store: StoreContext, c: InternalContract, now: Date, slaHours: number): DisputeRecord {
  const dispute = c.dispute;
  if (!dispute) throw new HttpError(404, 'dispute_not_found', `No dispute for contract ${c.id}`);
  const openedMs = Date.parse(dispute.openedAt);
  const deadlineMs = openedMs + slaHours * 3_600_000;
  const open = c.status === 'Disputed';
  // Once resolved, the held balance has been split between the parties.
  const held = open ? c.fundedAmount - c.releasedAmount : 0n;
  const view: DisputeView = {
    contractId: c.id,
    title: c.title,
    client: c.client,
    freelancer: c.freelancer,
    raisedBy: dispute.raisedBy,
    raisedByRole: dispute.raisedBy === c.client ? 'client' : 'freelancer',
    reason: dispute.reason,
    openedAt: dispute.openedAt,
    ageHours: Math.max(0, Math.round(((now.getTime() - openedMs) / 3_600_000) * 100) / 100),
    held: Number(held),
    heldUnits: held.toString(),
    slaDeadline: new Date(deadlineMs).toISOString(),
    overdue: open && now.getTime() > deadlineMs,
  };
  if (dispute.resolvedAt !== undefined) view.resolvedAt = dispute.resolvedAt;
  if (dispute.freelancerBps !== undefined) view.freelancerBps = dispute.freelancerBps;
  return { view, held, open };
}

/** Sort key comparison; ties always break by contractId (newest: descending). */
export function compareDisputes(store: StoreContext, sort: DisputeSort, a: { held: bigint; openedAt: string; id: number }, b: { held: bigint; openedAt: string; id: number }): number {
  if (sort === 'value') {
    if (a.held !== b.held) return a.held > b.held ? -1 : 1;
    return a.id - b.id;
  }
  const byOpened = a.openedAt < b.openedAt ? -1 : a.openedAt > b.openedAt ? 1 : 0;
  if (byOpened !== 0) return sort === 'newest' ? -byOpened : byOpened;
  return sort === 'newest' ? b.id - a.id : a.id - b.id;
}

/** Admin dispute queue: every contract that has (had) a dispute, with SLA tracking. */
export function listDisputes(store: StoreContext, opts: {
  status: DisputeStatusFilter;
  sort: DisputeSort;
  overdueOnly: boolean;
  limit: number;
  cursor?: string;
  now: Date;
  slaHours: number;
}): DisputeQueue {
  const { status, sort, overdueOnly, limit, cursor, now, slaHours } = opts;
  const records: DisputeRecord[] = [];
  let open = 0;
  let overdue = 0;
  let totalHeld = 0n;
  for (const c of store.contracts.values()) {
    if (!c.dispute) continue;
    const record = store.toDisputeRecord(c, now, slaHours);
    records.push(record);
    if (record.open) {
      open += 1;
      totalHeld += record.held;
      if (record.view.overdue) overdue += 1;
    }
  }
  const key = (r: DisputeRecord) => ({ held: r.held, openedAt: r.view.openedAt, id: r.view.contractId });
  records.sort((a, b) => store.compareDisputes(sort, key(a), key(b)));
  const filtered = records.filter(
    (r) => (status === 'all' || (status === 'open' ? r.open : !r.open)) && (!overdueOnly || r.view.overdue),
  );
  let from = 0;
  if (cursor !== undefined) {
    const cur = decodeDisputeCursor(cursor);
    if (cur.s !== sort) throw new HttpError(400, 'invalid_cursor', 'cursor does not match the requested sort');
    const after = { held: sort === 'value' ? BigInt(cur.k) : 0n, openedAt: cur.k, id: cur.i };
    const idx = filtered.findIndex((r) => store.compareDisputes(sort, key(r), after) > 0);
    from = idx === -1 ? filtered.length : idx;
  }
  const page = filtered.slice(from, from + limit);
  const last = page[page.length - 1];
  const nextCursor =
    last && from + limit < filtered.length
      ? encodeDisputeCursor({ s: sort, k: sort === 'value' ? last.held.toString() : last.view.openedAt, i: last.view.contractId })
      : null;
  return {
    data: page.map((r) => r.view),
    summary: { open, overdue, totalHeld: Number(totalHeld) },
    page: { limit, count: page.length, nextCursor },
  };
}

export function getDispute(store: StoreContext, contractId: number, now: Date, slaHours: number): DisputeView {
  const c = store.contracts.get(contractId);
  if (!c || !c.dispute) throw new HttpError(404, 'dispute_not_found', `No dispute for contract ${contractId}`);
  return store.toDisputeRecord(c, now, slaHours).view;
}
