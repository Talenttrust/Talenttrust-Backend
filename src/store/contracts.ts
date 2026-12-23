/** Contract lifecycle operations: create, edit, fund, release, cancel, link, expire, and demo seeding. */
import { checkedAdd, parseAmount } from '../amount';
import { HttpError } from '../amount-error';
import { TRANSITIONS, allowedActions, assertAllowed, type AllowedAction } from '../stateMachine';
import { MAX_FUNDING_WINDOW_MS, MAX_REVISIONS, parseIsoMillis, parseMilestones, publicContract, publicMilestones, sumMilestones, toPublic, type StoreContext } from './core';
import { type ContractRevision, type ContractStatus, type DriftItem, type EscrowContract, type InternalContract, type InternalTemplate } from './types';

export function get(store: StoreContext, id: number): EscrowContract {
  return toPublic(store.getInternal(id));
}

export function create(store: StoreContext, input: {
  title?: unknown;
  client?: unknown;
  freelancer?: unknown;
  token?: unknown;
  milestones?: unknown;
  fundingDeadline?: unknown;
  templateId?: unknown;
  budget?: unknown;
}): EscrowContract {
  const { client, freelancer } = input;
  if (typeof client !== 'string' || typeof freelancer !== 'string' || !client || !freelancer) {
    throw new HttpError(400, 'invalid_parties', 'client and freelancer are required strings');
  }
  if (client === freelancer) {
    throw new HttpError(400, 'invalid_parties', 'client and freelancer must differ');
  }
  let milestones: InternalContract['milestones'];
  let template: InternalTemplate | undefined;
  if (input.templateId !== undefined) {
    if (input.milestones !== undefined) {
      throw new HttpError(400, 'invalid_contract', 'Cannot provide both templateId and milestones');
    }
    const tid = Number(input.templateId);
    if (!Number.isInteger(tid) || tid <= 0) {
      throw new HttpError(400, 'invalid_template', 'templateId must be a positive integer');
    }
    template = store.getInternalTemplate(tid);
    milestones = store.resolveTemplate(template, input.budget);
  } else {
    if (input.budget !== undefined) {
      throw new HttpError(400, 'invalid_budget', 'budget must not be provided when using milestones directly');
    }
    milestones = parseMilestones(input.milestones);
  }
  const totalAmount = sumMilestones(milestones);

  const nowDate = store.now();
  const fundingDeadline = store.validateCreationDeadline(input.fundingDeadline, nowDate.getTime());
  const now = nowDate.toISOString();
  const c: InternalContract = {
    id: store.nextId++,
    title: typeof input.title === 'string' && input.title ? input.title : 'Untitled engagement',
    client,
    freelancer,
    token: typeof input.token === 'string' && input.token ? input.token : 'XLM',
    milestones,
    totalAmount,
    fundedAmount: 0n,
    releasedAmount: 0n,
    status: 'Created',
    reputationIssued: false,
    revision: 1,
    version: 1,
    revisions: [],
    createdAt: now,
    updatedAt: now,
    fundingDeadline,
    templateId: template?.id,
    templateVersion: template?.version,
  };
  store.contracts.set(c.id, c);
  return toPublic(c);
}

export function edit(store: StoreContext, 
  id: number,
  input: { client?: unknown; title?: unknown; milestones?: unknown },
): EscrowContract {
  const c = store.getInternal(id);
  if (input.client !== c.client) {
    throw new HttpError(403, 'forbidden', 'Only the client can edit this contract');
  }
  if (c.status !== 'Created' || c.fundedAmount !== 0n) {
    throw new HttpError(409, 'contract_locked', 'Contract terms can only be edited before funding');
  }
  const hasTitle = Object.prototype.hasOwnProperty.call(input, 'title');
  const hasMilestones = Object.prototype.hasOwnProperty.call(input, 'milestones');
  if (!hasTitle && !hasMilestones) {
    throw new HttpError(400, 'empty_patch', 'At least one of title or milestones must be provided');
  }

  const changes: ContractRevision['changes'] = [];
  let title: string | undefined;
  let milestones: InternalContract['milestones'] | undefined;
  let totalAmount: bigint | undefined;
  if (hasTitle) {
    title = typeof input.title === 'string' && input.title ? input.title : 'Untitled engagement';
    if (title !== c.title) changes.push({ field: 'title', from: c.title, to: title });
  }
  if (hasMilestones) {
    milestones = parseMilestones(input.milestones);
    totalAmount = sumMilestones(milestones);
    const from = publicMilestones(c.milestones);
    const to = publicMilestones(milestones);
    if (JSON.stringify(from) !== JSON.stringify(to)) {
      changes.push({ field: 'milestones', from, to });
    }
  }

  const at = store.nowIso();
  if (title !== undefined) c.title = title;
  if (milestones && totalAmount !== undefined) {
    c.milestones = milestones;
    c.totalAmount = totalAmount;
  }
  c.revision += 1;
  c.revisions.push({ revision: c.revision, at, changes });
  if (c.revisions.length > MAX_REVISIONS) c.revisions.shift();
  c.updatedAt = at;
  c.version += 1;
  const updated = toPublic(c);
  store.events.emit('contract.updated', { contract: publicContract(updated), revision: c.revisions[c.revisions.length - 1] });
  return updated;
}

export function getRevisions(store: StoreContext, id: number): ContractRevision[] {
  return store.getInternal(id).revisions;
}

export function deleteContract(store: StoreContext, id: number, clientRaw: unknown): void {
  const c = store.getInternal(id);
  if (clientRaw !== c.client) {
    throw new HttpError(403, 'forbidden', 'Only the client can withdraw this contract');
  }
  if (c.status !== 'Created' || c.fundedAmount !== 0n) {
    throw new HttpError(409, 'contract_locked', 'Contract can only be withdrawn before funding');
  }
  store.contracts.delete(id);
}

/** Allowed actions for contract `id` per the shared state machine (`as` only affects the dispute party check). */
export function getAllowedActions(store: StoreContext, id: number, as?: string): { status: ContractStatus; actions: AllowedAction[] } {
  return allowedActions(store.getInternal(id), as);
}

/** @security when `caller` is given it must equal contract.client — mirrors deposit_funds's client.require_auth() */
export function deposit(store: StoreContext, id: number, amountRaw: unknown, caller?: string): EscrowContract {
  const c = store.getInternal(id);
  store.requireClient(c, caller, 'deposit');
  assertAllowed('deposit', c, { amount: amountRaw });
  c.fundedAmount = checkedAdd(c.fundedAmount, parseAmount(amountRaw, 'amount'), 'fundedAmount');
  c.status = TRANSITIONS.deposit.nextStatus(c);
  return store.touch(c);
}

/** @security when `caller` is given it must equal contract.client — mirrors release_milestone's client.require_auth() */
export function release(store: StoreContext, id: number, index: number, caller?: string): EscrowContract {
  const c = store.getInternal(id);
  store.requireClient(c, caller, 'release milestones');
  assertAllowed('release', c, { index });
  const m = c.milestones[index];
  c.releasedAmount = checkedAdd(c.releasedAmount, m.amount, 'releasedAmount');
  m.released = true;
  c.status = TRANSITIONS.release.nextStatus(c);
  return store.touch(c);
}

/** @security when `caller` is given it must equal contract.client — mirrors cancel_contract's client.require_auth() */
export function cancel(store: StoreContext, id: number, caller?: string): EscrowContract {
  const c = store.getInternal(id);
  store.requireClient(c, caller, 'cancel');
  assertAllowed('cancel', c);
  c.status = TRANSITIONS.cancel.nextStatus(c);
  return store.touch(c);
}

/** Client-only: move the funding deadline later (at most 90 days from now). */
export function extendDeadline(store: StoreContext, id: number, client: unknown, fundingDeadline: unknown): EscrowContract {
  const c = store.getInternal(id);
  if (c.status === 'Expired') {
    throw new HttpError(409, 'contract_expired', 'Contract funding deadline has passed');
  }
  // Completed, Resolved and Cancelled are terminal: nothing about them may change.
  if (c.status === 'Completed' || c.status === 'Resolved' || c.status === 'Cancelled') {
    throw new HttpError(409, 'contract_not_active', `Contract is ${c.status}`);
  }
  if (client !== c.client) {
    throw new HttpError('forbidden', 'Only the client can extend the funding deadline');
  }
  const deadline = parseIsoMillis(fundingDeadline);
  const now = store.now().getTime();
  if (deadline === undefined || deadline <= Date.parse(c.fundingDeadline) || deadline > now + MAX_FUNDING_WINDOW_MS) {
    throw new HttpError(400, 'invalid_deadline', 'fundingDeadline must be later and no more than 90 days away');
  }
  c.fundingDeadline = new Date(deadline).toISOString();
  const updated = store.touch(c);
  store.events.emit('contract.updated', { contract: publicContract(updated) });
  return updated;
}

/** Expire every due unfunded contract; returns the ids expired by this sweep (idempotent). */
export function sweepExpired(store: StoreContext): number[] {
  const now = store.now();
  const expired: number[] = [];
  for (const c of store.contracts.values()) {
    const wasExpired = c.status === 'Expired';
    store.expireIfDue(c, now);
    if (!wasExpired && c.status === 'Expired') expired.push(c.id);
  }
  return expired;
}

export async function linkEscrow(store: StoreContext, 
  id: number,
  escrowIdRaw: unknown,
  chainReader: import('../chain').ChainReader,
): Promise<EscrowContract> {
  const c = store.getInternal(id);
  if (typeof escrowIdRaw !== 'string' || !escrowIdRaw.trim()) {
    throw new HttpError(400, 'invalid_escrow_id', 'escrowId must be a non-empty string');
  }
  const escrowId = escrowIdRaw.trim();
  if (c.chain) {
    throw new HttpError(
      409,
      'already_linked',
      `Contract ${id} is already linked to on-chain escrow ${c.chain.escrowId}`,
    );
  }

  for (const other of store.contracts.values()) {
    if (other.id !== id && other.chain?.escrowId === escrowId) {
      throw new HttpError(
        409,
        'chain_escrow_taken',
        `On-chain escrow ${escrowId} is already linked to contract ${other.id}`,
      );
    }
  }

  let result: import('../chain').ChainReaderResult | null;
  try {
    result = await chainReader.getContract(escrowId);
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(503, 'chain_unavailable', 'Chain RPC service unavailable');
  }

  if (!result || !result.contract) {
    throw new HttpError(404, 'chain_contract_not_found', `On-chain escrow ${escrowId} not found`);
  }

  const onChain = result.contract;
  const mismatches: DriftItem[] = [];

  if (c.client !== onChain.client) {
    mismatches.push({ field: 'client', api: c.client, chain: onChain.client });
  }
  if (c.freelancer !== onChain.freelancer) {
    mismatches.push({ field: 'freelancer', api: c.freelancer, chain: onChain.freelancer });
  }
  if (c.token !== onChain.token) {
    mismatches.push({ field: 'token', api: c.token, chain: onChain.token });
  }

  const apiAmounts = c.milestones.map((m) => m.amount.toString());
  const chainAmounts = (onChain.milestones || []).map((m) => String(m.amount));
  if (apiAmounts.length !== chainAmounts.length) {
    mismatches.push({ field: 'milestones.count', api: apiAmounts.length, chain: chainAmounts.length });
  } else {
    for (let i = 0; i < apiAmounts.length; i++) {
      let equal = false;
      try {
        equal = BigInt(apiAmounts[i]) === BigInt(chainAmounts[i]);
      } catch {
        equal = apiAmounts[i] === chainAmounts[i];
      }
      if (!equal) {
        mismatches.push({ field: `milestones[${i}].amount`, api: apiAmounts[i], chain: chainAmounts[i] });
      }
    }
  }

  if (mismatches.length > 0) {
    throw new HttpError(409, 'chain_mismatch', 'API contract does not match on-chain escrow parameters', { mismatches });
  }

  const now = store.nowIso();
  c.chain = { escrowId, linkedAt: now, lastVerifiedAt: now, status: 'in_sync', drift: [] };
  return store.touch(c);
}

/** Seed a few demo engagements so the API is explorable out of the box. */
export function seed(store: StoreContext): void {
  const a = store.create({
    title: 'Landing page redesign',
    client: 'GCLIENTDEMOAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    freelancer: 'GFREELANCERDEMOAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    token: 'CDEMOTOKENAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    milestones: [
      { title: 'Wireframes', amount: 2500000 },
      { title: 'Visual design', amount: 5000000 },
      { title: 'Implementation', amount: 7500000 },
    ],
  });
  store.deposit(a.id, 15000000);
  store.release(a.id, 0);
  const b = store.create({
    title: 'Smart contract audit',
    client: 'GCLIENTDEMOBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
    freelancer: 'GFREELANCERDEMOBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
    token: 'CDEMOTOKENAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    milestones: [{ title: 'Audit report', amount: 20000000 }],
  });
  store.deposit(b.id, 20000000);
  store.release(b.id, 0);
  store.rate(b.id, 5);
}
