/** Reporting operations: on-chain parity checks/reconciliation, party statements, and aggregate stats. */
import { HttpError } from '../amount-error';
import { publicContract, toPublic, type StoreContext } from './core';
import { type DriftItem, type InternalContract, type StatementRow } from './types';

export async function checkParity(store: StoreContext, 
  id: number,
  chainReader: import('../chain').ChainReader,
): Promise<{
  status: 'in_sync' | 'drift';
  drift: DriftItem[];
  checkedAt: string;
  latestLedger: number;
}> {
  const c = store.getInternal(id);
  if (!c.chain) {
    throw new HttpError(409, 'not_linked', `Contract ${id} is not linked to any on-chain escrow`);
  }

  let result: import('../chain').ChainReaderResult | null;
  try {
    result = await chainReader.getContract(c.chain.escrowId);
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(503, 'chain_unavailable', 'Chain RPC service unavailable');
  }

  if (!result || !result.contract) {
    throw new HttpError(404, 'chain_contract_not_found', `On-chain escrow ${c.chain.escrowId} not found`);
  }

  const onChain = result.contract;
  const drift: DriftItem[] = [];

  let fundedEqual = false;
  try {
    fundedEqual = c.fundedAmount === BigInt(String(onChain.fundedAmount));
  } catch {
    fundedEqual = c.fundedAmount.toString() === String(onChain.fundedAmount);
  }
  if (!fundedEqual) {
    drift.push({ field: 'fundedAmount', api: c.fundedAmount.toString(), chain: String(onChain.fundedAmount) });
  }

  let releasedEqual = false;
  try {
    releasedEqual = c.releasedAmount === BigInt(String(onChain.releasedAmount));
  } catch {
    releasedEqual = c.releasedAmount.toString() === String(onChain.releasedAmount);
  }
  if (!releasedEqual) {
    drift.push({ field: 'releasedAmount', api: c.releasedAmount.toString(), chain: String(onChain.releasedAmount) });
  }

  if (c.status !== onChain.status) {
    drift.push({ field: 'status', api: c.status, chain: onChain.status });
  }
  if (c.reputationIssued !== onChain.reputationIssued) {
    drift.push({ field: 'reputationIssued', api: c.reputationIssued, chain: onChain.reputationIssued });
  }

  const count = Math.min(c.milestones.length, (onChain.milestones || []).length);
  for (let i = 0; i < count; i++) {
    if (c.milestones[i].released !== onChain.milestones[i].released) {
      drift.push({ field: `milestones[${i}].released`, api: c.milestones[i].released, chain: onChain.milestones[i].released });
    }
  }

  const now = store.nowIso();
  const parityStatus = drift.length > 0 ? 'drift' : 'in_sync';
  c.chain.lastVerifiedAt = now;
  c.chain.status = parityStatus;
  c.chain.drift = drift;
  store.touch(c);

  return { status: parityStatus, drift, checkedAt: now, latestLedger: result.latestLedger };
}

/**
 * Reconcile parity for all linked contracts with bounded concurrency and a
 * time budget. A chain failure for one contract is recorded and does not
 * abort the run. Emits `contract.drift_detected` for each drifted contract.
 */
export async function reconcileParity(store: StoreContext, 
  chainReader: import('../chain').ChainReader,
  options: { concurrency?: number; timeBudgetMs?: number } = {},
): Promise<{
  checked: number;
  inSync: number;
  drifted: number;
  unreachable: number;
  driftedContractIds: number[];
  timedOut: boolean;
}> {
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? 5));
  const timeBudgetMs = Math.max(0, Math.floor(options.timeBudgetMs ?? 25_000));
  const deadline = Date.now() + timeBudgetMs;

  const linked = Array.from(store.contracts.values())
    .filter((c) => !!c.chain)
    .sort((a, b) => a.id - b.id);

  let inSync = 0;
  let drifted = 0;
  let unreachable = 0;
  const driftedContractIds: number[] = [];
  let timedOut = false;
  let cursor = 0;

  const remaining = () => deadline - Date.now();

  const processContract = async (c: InternalContract) => {
    if (remaining() <= 0) {
      timedOut = true;
      return;
    }
    const budgetLeft = remaining();
    const wasDrifting = c.chain?.status === 'drift';
    let timer: NodeJS.Timeout | undefined;
    try {
      const parity = await Promise.race([
        store.checkParity(c.id, chainReader),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('reconcile_time_budget_exceeded')), Math.max(1, budgetLeft));
        }),
      ]);
      if (timer) clearTimeout(timer);
      if (parity.status === 'drift') {
        drifted++;
        driftedContractIds.push(c.id);
        if (!wasDrifting) {
          store.events.emit('contract.drift_detected', {
            contractId: c.id,
            escrowId: c.chain?.escrowId,
            drift: parity.drift,
            checkedAt: parity.checkedAt,
            latestLedger: parity.latestLedger,
            contract: publicContract(toPublic(c)),
          });
        }
      } else {
        inSync++;
      }
    } catch (err) {
      if (timer) clearTimeout(timer);
      if (remaining() <= 0 || (err instanceof Error && err.message === 'reconcile_time_budget_exceeded')) {
        timedOut = true;
      } else {
        unreachable++;
      }
    }
  };

  const workers = Array.from({ length: Math.min(concurrency, linked.length) }, async () => {
    while (true) {
      if (remaining() <= 0) {
        timedOut = true;
        return;
      }
      const index = cursor++;
      if (index >= linked.length) return;
      await processContract(linked[index]);
    }
  });

  await Promise.all(workers);
  if (cursor < linked.length) timedOut = true;

  return {
    checked: inSync + drifted + unreachable,
    inSync,
    drifted,
    unreachable,
    driftedContractIds,
    timedOut,
  };
}

/**
 * Statement rows for `address` (as client and/or freelancer) for contracts created in
 * [from, to). Dispute reasons are never included.
 */
export function getStatement(store: StoreContext, address: string, from: Date, to: Date, role: 'client' | 'freelancer' | 'all'): StatementRow[] {
  return [...store.contracts.values()]
    .map((c) => store.expireIfDue(c))
    .filter((c) => {
      const isClient = c.client === address;
      const isFreelancer = c.freelancer === address;
      if (!isClient && !isFreelancer) return false;
      if (role === 'client' && !isClient) return false;
      if (role === 'freelancer' && !isFreelancer) return false;
      const created = Date.parse(c.createdAt);
      return created >= from.getTime() && created < to.getTime();
    })
    .map((c): StatementRow => {
      // Funds are only still held while the contract is live; resolution/cancellation/expiry pays out the rest.
      const holding = c.status === 'Created' || c.status === 'Funded' || c.status === 'Disputed';
      const outstanding = holding ? c.fundedAmount - c.releasedAmount : 0n;
      const asClient = c.client === address;
      return {
        contract_id: String(c.id),
        title: c.title,
        role: asClient ? 'client' : 'freelancer',
        counterparty: asClient ? c.freelancer : c.client,
        token: c.token,
        status: c.status,
        total_amount: Number(c.totalAmount),
        funded_amount: Number(c.fundedAmount),
        released_amount: Number(c.releasedAmount),
        outstanding_amount: Number(outstanding),
        total_amount_units: c.totalAmount.toString(),
        funded_amount_units: c.fundedAmount.toString(),
        released_amount_units: c.releasedAmount.toString(),
        outstanding_amount_units: outstanding.toString(),
        dispute_freelancer_bps: c.dispute?.freelancerBps ?? null,
        created_at: c.createdAt,
        updated_at: c.updatedAt,
      };
    });
}

export function stats(store: StoreContext) {
  const all = [...store.contracts.values()].map((c) => store.expireIfDue(c));
  const byStatus: Record<string, number> = {};
  for (const c of all) byStatus[c.status] = (byStatus[c.status] ?? 0) + 1;

  // Sum with bigint to match contract precision; expose as decimal strings.
  let totalEscrowedBig = 0n;
  let totalReleasedBig = 0n;
  const tokenBigInts: Record<string, { contracts: number; escrowed: bigint; released: bigint }> = {};

  for (const c of all) {
    const escrowed = c.fundedAmount - c.releasedAmount;
    const released = c.releasedAmount;
    totalEscrowedBig += escrowed;
    totalReleasedBig += released;

    const tokenKey = c.token || 'XLM';
    if (!tokenBigInts[tokenKey]) {
      tokenBigInts[tokenKey] = { contracts: 0, escrowed: 0n, released: 0n };
    }
    tokenBigInts[tokenKey].contracts += 1;
    tokenBigInts[tokenKey].escrowed += escrowed;
    tokenBigInts[tokenKey].released += released;
  }

  const byToken: Record<string, { contracts: number; totalEscrowedUnits: string; totalReleasedUnits: string }> = {};
  for (const [token, data] of Object.entries(tokenBigInts)) {
    byToken[token] = {
      contracts: data.contracts,
      totalEscrowedUnits: data.escrowed.toString(),
      totalReleasedUnits: data.released.toString(),
    };
  }

  return {
    contracts: all.length,
    byStatus,
    byToken,
    /** @deprecated lossy above 2^53; use totalEscrowedUnits */
    totalEscrowed: Number(totalEscrowedBig),
    totalEscrowedUnits: totalEscrowedBig.toString(),
    /** @deprecated lossy above 2^53; use totalReleasedUnits */
    totalReleased: Number(totalReleasedBig),
    totalReleasedUnits: totalReleasedBig.toString(),
  };
}
