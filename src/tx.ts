import {
  Address,
  FeeBumpTransaction,
  Keypair,
  Operation,
  Transaction,
  TransactionBuilder,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import { config } from './config';
import { HttpError } from './store';
import { escrowErrors } from './stellar/escrowErrors';
import { getRpcServer } from './stellar/server';
import { sanitizeRpcError } from './stellar/rpc';

export const ESCROW_MUTATING_FUNCTIONS = [
  'initialize',
  'set_paused',
  'create_contract',
  'deposit_funds',
  'release_milestone',
  'open_dispute',
  'resolve_dispute',
  'cancel_contract',
  'issue_reputation',
] as const;

export type EscrowMutatingFunction = (typeof ESCROW_MUTATING_FUNCTIONS)[number];

const MUTATING_SET = new Set<string>(ESCROW_MUTATING_FUNCTIONS);

export const ESCROW_ERRORS: Record<number, string> = escrowErrors;

export const RELAYED_TX_STATUSES = ['PENDING', 'SUCCESS', 'FAILED'] as const;
export type RelayedTxStatus = (typeof RELAYED_TX_STATUSES)[number];

export interface RelayedTxEntry {
  hash: string;
  function: string;
  submittedAt: string;
  status: RelayedTxStatus;
  ledger: number | null;
  finalizedAt: string | null;
  contractError?: ContractErrorInfo;
}

export class BoundedLru<K, V> {
  private map = new Map<K, V>();

  constructor(public readonly maxSize: number = config.txCacheMax) {
    if (!Number.isInteger(maxSize) || maxSize < 1) {
      throw new Error('maxSize must be a positive integer');
    }
  }

  get(key: K): V | undefined {
    const val = this.map.get(key);
    if (val !== undefined) {
      this.map.delete(key);
      this.map.set(key, val);
    }
    return val;
  }

  set(key: K, value: V): void {
    if (this.map.has(key)) {
      this.map.delete(key);
    } else if (this.map.size >= this.maxSize) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey !== undefined) {
        this.map.delete(oldestKey);
      }
    }
    this.map.set(key, value);
  }

  has(key: K): boolean {
    return this.map.has(key);
  }

  get size(): number {
    return this.map.size;
  }

  valuesMostRecentFirst(limit?: number): V[] {
    const all = [...this.map.values()].reverse();
    return limit !== undefined ? all.slice(0, limit) : all;
  }
}

export interface RpcClient {
  sendTransaction(tx: Transaction | FeeBumpTransaction): Promise<rpc.Api.SendTransactionResponse>;
  getTransaction(hash: string): Promise<rpc.Api.GetTransactionResponse>;
}

export interface ValidatedEscrowTx {
  envelope: Transaction | FeeBumpTransaction;
  innerTx: Transaction;
  hash: string;
  contractId: string;
  functionName: EscrowMutatingFunction;
}

function hasValidSignatureForAccount(
  accountOrMuxed: string,
  txHash: Buffer,
  signatures: xdr.DecoratedSignature[],
): boolean {
  let kp: Keypair;
  try {
    kp = Keypair.fromPublicKey(accountOrMuxed);
  } catch {
    return true;
  }
  const expectedHint = kp.signatureHint();
  const matchingHintSigs = signatures.filter((sig) => sig.hint().equals(expectedHint));
  if (matchingHintSigs.length === 0) {
    return false;
  }
  return matchingHintSigs.some((sig) => kp.verify(txHash, sig.signature()));
}

export function extractInvokeInfo(tx: Transaction | FeeBumpTransaction): {
  contractId: string;
  functionName: string;
} | null {
  try {
    const inner = tx instanceof FeeBumpTransaction ? tx.innerTransaction : tx;
    if (inner.operations.length !== 1) return null;
    const op = inner.operations[0] as Operation.InvokeHostFunction;
    if (op.type !== 'invokeHostFunction' || !op.func) return null;
    if (op.func.switch().name !== 'hostFunctionTypeInvokeContract') return null;
    const invoke = op.func.invokeContract();
    const contractId = Address.fromScAddress(invoke.contractAddress()).toString();
    const rawFn = invoke.functionName();
    const functionName = Buffer.isBuffer(rawFn) ? rawFn.toString('utf8') : String(rawFn);
    return { contractId, functionName };
  } catch {
    return null;
  }
}

export function validateSignedEscrowTx(
  xdrString: unknown,
  opts: {
    networkPassphrase?: string;
    contractId?: string;
    nowSeconds?: number;
  } = {},
): ValidatedEscrowTx {
  if (typeof xdrString !== 'string' || !xdrString.trim()) {
    throw new HttpError(400, 'invalid_transaction', 'xdr must be a non-empty base64 string');
  }

  const networkPassphrase = opts.networkPassphrase ?? config.networkPassphrase;
  const expectedContractId = opts.contractId ?? config.contractId;
  const nowSeconds = opts.nowSeconds ?? Math.floor(Date.now() / 1000);

  let parsed: Transaction | FeeBumpTransaction;
  try {
    parsed = TransactionBuilder.fromXDR(xdrString.trim(), networkPassphrase);
  } catch {
    throw new HttpError(400, 'invalid_transaction', 'Failed to decode transaction XDR');
  }

  let innerTx: Transaction;
  if (parsed instanceof FeeBumpTransaction) {
    if (!parsed.signatures || parsed.signatures.length === 0) {
      throw new HttpError(400, 'invalid_transaction', 'Fee-bump envelope has no signatures');
    }
    if (!hasValidSignatureForAccount(parsed.feeSource, parsed.hash(), parsed.signatures)) {
      throw new HttpError(
        400,
        'invalid_transaction',
        'Invalid fee-bump signature for configured network passphrase',
      );
    }
    innerTx = parsed.innerTransaction;
  } else {
    innerTx = parsed;
  }

  if (!innerTx.signatures || innerTx.signatures.length === 0) {
    throw new HttpError(400, 'invalid_transaction', 'Transaction has no signatures');
  }

  if (!hasValidSignatureForAccount(innerTx.source, innerTx.hash(), innerTx.signatures)) {
    throw new HttpError(
      400,
      'invalid_transaction',
      'Invalid transaction signature for configured network passphrase',
    );
  }

  const tb = innerTx.timeBounds;
  if (!tb || !tb.maxTime || tb.maxTime === '0') {
    throw new HttpError(400, 'invalid_transaction', 'Transaction timebounds are missing or unbounded');
  }
  const maxTime = Number(tb.maxTime);
  if (!Number.isFinite(maxTime) || maxTime <= nowSeconds) {
    throw new HttpError(400, 'invalid_transaction', 'Transaction timebounds have already expired');
  }

  if (innerTx.operations.length !== 1) {
    throw new HttpError(
      400,
      'invalid_transaction',
      'Transaction must contain exactly one operation',
    );
  }

  const op = innerTx.operations[0] as Operation.InvokeHostFunction;
  if (op.type !== 'invokeHostFunction' || !op.func) {
    throw new HttpError(
      400,
      'invalid_transaction',
      'Operation must be invokeHostFunction',
    );
  }

  if (op.func.switch().name !== 'hostFunctionTypeInvokeContract') {
    throw new HttpError(
      400,
      'invalid_transaction',
      'Host function must invoke a contract',
    );
  }

  const invoke = op.func.invokeContract();
  let contractId: string;
  try {
    contractId = Address.fromScAddress(invoke.contractAddress()).toString();
  } catch {
    throw new HttpError(400, 'invalid_transaction', 'Invalid target contract address');
  }

  if (contractId !== expectedContractId) {
    throw new HttpError(
      400,
      'invalid_transaction',
      `Target contract ${contractId} does not match configured escrow contract`,
    );
  }

  const rawFn = invoke.functionName();
  const functionName = Buffer.isBuffer(rawFn) ? rawFn.toString('utf8') : String(rawFn);
  if (!MUTATING_SET.has(functionName)) {
    throw new HttpError(
      400,
      'invalid_transaction',
      `Function "${functionName}" is not an allowed escrow mutating function`,
    );
  }

  return {
    envelope: parsed,
    innerTx,
    hash: parsed.hash().toString('hex'),
    contractId,
    functionName: functionName as EscrowMutatingFunction,
  };
}

export function serializeNativeValue(val: unknown): unknown {
  if (typeof val === 'bigint') {
    return val.toString();
  }
  if (Array.isArray(val)) {
    return val.map(serializeNativeValue);
  }
  if (val instanceof Uint8Array || Buffer.isBuffer(val)) {
    return Buffer.from(val).toString('hex');
  }
  if (val && typeof val === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = serializeNativeValue(v);
    }
    return out;
  }
  return val;
}

export function decodeReturnValue(scVal?: xdr.ScVal): unknown {
  if (!scVal) return null;
  if (scVal.switch().name === 'scvVoid') return null;
  const native = scValToNative(scVal);
  return serializeNativeValue(native);
}

export interface ContractErrorInfo {
  name: string;
  code: number;
}

function extractContractErrorCodeFromScVal(scVal?: xdr.ScVal | null): number | null {
  if (!scVal) return null;
  try {
    if (scVal.switch().name === 'scvError') {
      const err = scVal.error();
      if (err.switch().name === 'sceContract') {
        return err.contractCode();
      }
    }
  } catch {
    // ignore malformed ScVal
  }
  return null;
}

function extractContractErrorCodeFromEvents(events?: xdr.DiagnosticEvent[]): number | null {
  if (!events) return null;
  for (const diag of events) {
    try {
      const evt = diag.event();
      const v0 = evt.body().v0();
      for (const topic of v0.topics()) {
        const code = extractContractErrorCodeFromScVal(topic);
        if (code !== null) return code;
      }
      const dataCode = extractContractErrorCodeFromScVal(v0.data());
      if (dataCode !== null) return dataCode;
    } catch {
      // ignore
    }
  }
  return null;
}

export function decodeContractError(
  txResp: rpc.Api.GetTransactionResponse,
): ContractErrorInfo | undefined {
  if (txResp.status !== rpc.Api.GetTransactionStatus.FAILED) {
    return undefined;
  }
  const failed = txResp as rpc.Api.GetFailedTransactionResponse & {
    returnValue?: xdr.ScVal;
    diagnosticEvents?: xdr.DiagnosticEvent[];
  };

  let code: number | null = null;

  if (failed.returnValue) {
    code = extractContractErrorCodeFromScVal(failed.returnValue);
  }

  if (code === null && failed.resultMetaXdr) {
    try {
      const meta =
        typeof (failed.resultMetaXdr as unknown) === 'string'
          ? xdr.TransactionMeta.fromXDR(failed.resultMetaXdr as unknown as string, 'base64')
          : failed.resultMetaXdr;
      if (meta.switch() === 3 && meta.v3().sorobanMeta()) {
        const sMeta = meta.v3().sorobanMeta()!;
        code = extractContractErrorCodeFromScVal(sMeta.returnValue());
        if (code === null) {
          code = extractContractErrorCodeFromEvents(sMeta.diagnosticEvents());
        }
      }
    } catch {
      // ignore
    }
  }

  if (code === null) {
    const rawEvents = failed.diagnosticEventsXdr ?? failed.diagnosticEvents;
    if (Array.isArray(rawEvents)) {
      const parsedEvents = rawEvents
        .map((e) => {
          try {
            return typeof (e as unknown) === 'string'
              ? xdr.DiagnosticEvent.fromXDR(e as unknown as string, 'base64')
              : e;
          } catch {
            return null;
          }
        })
        .filter((e): e is xdr.DiagnosticEvent => e !== null);
      code = extractContractErrorCodeFromEvents(parsedEvents);
    }
  }

  if (code === null) return undefined;
  return {
    code,
    name: ESCROW_ERRORS[code] ?? `UnknownError(${code})`,
  };
}

export function decodeTxErrorResultCode(
  errorResult?: xdr.TransactionResult | string,
): string {
  if (!errorResult) return 'txFailed';
  try {
    const parsed =
      typeof errorResult === 'string'
        ? xdr.TransactionResult.fromXDR(errorResult, 'base64')
        : errorResult;
    const outerSwitch = parsed.result().switch().name;
    if (outerSwitch === 'txFeeBumpInnerFailed') {
      const innerPair = parsed.result().innerResultPair();
      return innerPair.result().result().switch().name;
    }
    return outerSwitch;
  } catch {
    return 'txFailed';
  }
}

export interface TxStatusResponse {
  hash: string;
  status: 'PENDING' | 'SUCCESS' | 'FAILED' | 'NOT_FOUND';
  ledger: number | null;
  createdAt: number | string | null;
  function: string | null;
  returnValue: unknown;
  contractError?: ContractErrorInfo;
}

export interface TxRelayOptions {
  rpcClient?: RpcClient;
  cacheMax?: number;
  networkPassphrase?: string;
  contractId?: string;
  waitTimeoutMs?: number;
  pollIntervalMs?: number;
  maxConcurrentWaits?: number;
  retryAfterSeconds?: number;
}

/** Resolve a relay limit from an explicit option, else the environment-backed default. */
function positiveIntOr(name: string, provided: number | undefined, fallback: number): number {
  const value = provided ?? fallback;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`Invalid TxRelay ${name}: ${value}. Must be a positive integer.`);
  }
  return value;
}

export function isConnectionOrTimeoutError(err: unknown): boolean {
  if (!err) return false;
  const anyErr = err as Record<string, unknown>;
  const code = typeof anyErr.code === 'string' ? anyErr.code : '';
  if (['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT'].includes(code)) {
    return true;
  }
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    msg.includes('timeout') ||
    msg.includes('timed out') ||
    msg.includes('econnrefused') ||
    msg.includes('econnreset') ||
    msg.includes('enotfound') ||
    msg.includes('fetch failed') ||
    msg.includes('network error') ||
    msg.includes('service unavailable') ||
    msg.includes('gateway timeout') ||
    msg.includes('unreachable')
  );
}

export class TxRelay {
  public readonly cache: BoundedLru<string, RelayedTxEntry>;
  private rpcClient?: RpcClient;
  private readonly networkPassphrase?: string;
  private readonly contractId?: string;
  /** Milliseconds a `?wait=true` request may keep polling for. */
  public readonly waitTimeoutMs: number;
  /** Milliseconds between RPC status polls while waiting. */
  public readonly pollIntervalMs: number;
  /** Concurrent long-poll requests served before further waits get 503. */
  public readonly maxConcurrentWaits: number;
  public readonly retryAfterSeconds: number;
  private activeWaits = 0;

  constructor(opts: TxRelayOptions = {}) {
    this.cache = new BoundedLru<string, RelayedTxEntry>(opts.cacheMax ?? config.txCacheMax);
    this.rpcClient = opts.rpcClient;
    this.networkPassphrase = opts.networkPassphrase;
    this.contractId = opts.contractId;

    const waitTimeoutMs = positiveIntOr('waitTimeoutMs', opts.waitTimeoutMs, config.txWaitTimeoutMs);
    const pollIntervalMs = positiveIntOr('pollIntervalMs', opts.pollIntervalMs, config.txPollIntervalMs);
    const maxConcurrentWaits = positiveIntOr(
      'maxConcurrentWaits',
      opts.maxConcurrentWaits,
      config.txMaxConcurrentWaits,
    );
    const retryAfterSeconds = positiveIntOr(
      'retryAfterSeconds',
      opts.retryAfterSeconds,
      config.txRetryAfterSeconds,
    );
    if (pollIntervalMs > waitTimeoutMs) {
      throw new Error(
        `Invalid TxRelay poll interval ${pollIntervalMs}ms: it must not exceed the wait timeout ${waitTimeoutMs}ms`,
      );
    }

    this.waitTimeoutMs = waitTimeoutMs;
    this.pollIntervalMs = pollIntervalMs;
    this.maxConcurrentWaits = maxConcurrentWaits;
    this.retryAfterSeconds = retryAfterSeconds;
  }

  private getRpc(): RpcClient {
    if (!this.rpcClient) {
      this.rpcClient = getRpcServer(config.rpcUrl);
    }
    return this.rpcClient;
  }

  async submit(xdrString: unknown): Promise<{
    httpStatus: number;
    retryAfter?: number;
    body: Record<string, unknown>;
  }> {
    const validated = validateSignedEscrowTx(xdrString, {
      networkPassphrase: this.networkPassphrase,
      contractId: this.contractId,
    });

    let sendResp: rpc.Api.SendTransactionResponse;
    try {
      sendResp = await this.getRpc().sendTransaction(validated.envelope);
    } catch (err: unknown) {
      if (err instanceof HttpError) throw err;
      const sanitized = sanitizeRpcError(err);
      if (isConnectionOrTimeoutError(err)) {
        throw new HttpError(
          503,
          'chain_unavailable',
          `Soroban RPC is unreachable: ${sanitized}`,
          undefined,
          { 'Retry-After': String(this.retryAfterSeconds) },
        );
      }
      throw new HttpError(502, 'rpc_error', `Soroban RPC error: ${sanitized}`);
    }

    if (!sendResp || typeof sendResp !== 'object' || typeof (sendResp as { status?: unknown }).status !== 'string') {
      throw new HttpError(502, 'rpc_error', 'Invalid response from Soroban RPC');
    }

    const hash = (sendResp.hash || validated.hash).toLowerCase();

    const remember = () => {
      const existing = this.cache.get(hash);
      this.cache.set(hash, {
        hash,
        function: validated.functionName,
        submittedAt: existing?.submittedAt ?? new Date().toISOString(),
        status: existing?.status ?? 'PENDING',
        ledger: existing?.ledger ?? null,
        finalizedAt: existing?.finalizedAt ?? null,
        ...(existing?.contractError ? { contractError: existing.contractError } : {}),
      });
    };

    switch (sendResp.status) {
      case 'PENDING': {
        remember();
        return {
          httpStatus: 202,
          body: { hash, status: 'PENDING' },
        };
      }
      case 'DUPLICATE': {
        remember();
        try {
          const current = await this.getStatus(hash);
          return {
            httpStatus: 200,
            body: current as unknown as Record<string, unknown>,
          };
        } catch (err) {
          if (err instanceof HttpError && err.status === 503) {
            throw err;
          }
          return {
            httpStatus: 200,
            body: { hash, status: 'PENDING' },
          };
        }
      }
      case 'TRY_AGAIN_LATER': {
        return {
          httpStatus: 503,
          retryAfter: this.retryAfterSeconds,
          body: {
            error: 'try_again_later',
            message: 'Soroban RPC is busy; please retry after the indicated delay',
            hash,
            status: 'TRY_AGAIN_LATER',
          },
        };
      }
      case 'ERROR': {
        const rawErr =
          sendResp.errorResult ??
          (sendResp as unknown as { errorResultXdr?: string }).errorResultXdr;
        const code = decodeTxErrorResultCode(rawErr);
        throw new HttpError(
          422,
          'submission_failed',
          `Transaction rejected by RPC: ${code}`,
          { code, hash },
        );
      }
      default: {
        throw new HttpError(502, 'rpc_error', `Unexpected sendTransaction status: ${String(sendResp.status)}`);
      }
    }
  }

  async getStatus(hash: string): Promise<TxStatusResponse> {
    const normalizedHash = hash.toLowerCase();
    const cached = this.cache.get(normalizedHash) ?? this.cache.get(hash);
    let rpcResp: rpc.Api.GetTransactionResponse;
    try {
      rpcResp = await this.getRpc().getTransaction(normalizedHash);
    } catch (err: unknown) {
      if (err instanceof HttpError) throw err;
      const sanitized = sanitizeRpcError(err);
      if (isConnectionOrTimeoutError(err)) {
        throw new HttpError(
          503,
          'chain_unavailable',
          `Soroban RPC is unreachable: ${sanitized}`,
          undefined,
          { 'Retry-After': String(this.retryAfterSeconds) },
        );
      }
      throw new HttpError(502, 'rpc_error', `Soroban RPC error: ${sanitized}`);
    }

    if (!rpcResp || typeof rpcResp !== 'object' || typeof (rpcResp as { status?: unknown }).status !== 'string') {
      throw new HttpError(502, 'rpc_error', 'Invalid response from Soroban RPC: missing transaction status');
    }

    const rawStatus = rpcResp.status as string;
    let status: 'PENDING' | 'SUCCESS' | 'FAILED' | 'NOT_FOUND';
    if (rawStatus === rpc.Api.GetTransactionStatus.SUCCESS || rawStatus === 'SUCCESS') {
      status = 'SUCCESS';
    } else if (rawStatus === rpc.Api.GetTransactionStatus.FAILED || rawStatus === 'FAILED') {
      status = 'FAILED';
    } else if (rawStatus === 'PENDING') {
      status = 'PENDING';
    } else {
      status = cached ? 'PENDING' : 'NOT_FOUND';
    }

    let fnName: string | null = cached?.function ?? null;
    if (!fnName && 'envelopeXdr' in rpcResp && rpcResp.envelopeXdr) {
      try {
        const envXdr =
          typeof (rpcResp.envelopeXdr as unknown) === 'string'
            ? (rpcResp.envelopeXdr as unknown as string)
            : rpcResp.envelopeXdr.toXDR('base64');
        const parsedEnv = TransactionBuilder.fromXDR(
          envXdr,
          this.networkPassphrase ?? config.networkPassphrase,
        );
        const info = extractInvokeInfo(parsedEnv);
        if (info) fnName = info.functionName;
      } catch {
        // ignore
      }
    }

    const ledger = 'ledger' in rpcResp && rpcResp.ledger !== undefined ? rpcResp.ledger : null;
    const createdAt =
      'createdAt' in rpcResp && rpcResp.createdAt !== undefined ? rpcResp.createdAt : null;

    let returnValue: unknown = null;
    if (status === 'SUCCESS') {
      const successResp = rpcResp as rpc.Api.GetSuccessfulTransactionResponse;
      let scVal = successResp.returnValue;
      if (!scVal && successResp.resultMetaXdr) {
        try {
          const meta =
            typeof (successResp.resultMetaXdr as unknown) === 'string'
              ? xdr.TransactionMeta.fromXDR(successResp.resultMetaXdr as unknown as string, 'base64')
              : successResp.resultMetaXdr;
          if (meta.switch() === 3 && meta.v3().sorobanMeta()) {
            scVal = meta.v3().sorobanMeta()!.returnValue();
          }
        } catch {
          // ignore
        }
      }
      returnValue = decodeReturnValue(scVal);
    }

    const response: TxStatusResponse = {
      hash: normalizedHash,
      status,
      ledger,
      createdAt,
      function: fnName,
      returnValue,
    };

    if (status === 'FAILED') {
      const contractError = decodeContractError(rpcResp);
      if (contractError) {
        response.contractError = contractError;
      }
    }

    if (cached && (status === 'SUCCESS' || status === 'FAILED')) {
      const updated: RelayedTxEntry = {
        hash: cached.hash,
        function: cached.function,
        submittedAt: cached.submittedAt,
        status,
        ledger,
        finalizedAt: cached.finalizedAt ?? new Date().toISOString(),
      };
      if (status === 'FAILED' && response.contractError) {
        updated.contractError = response.contractError;
      }
      this.cache.set(normalizedHash, updated);
    }

    return response;
  }

  async getStatusWithWait(
    hash: string,
    isAborted: () => boolean,
    onAbortSubscribe?: (cb: () => void) => () => void,
  ): Promise<TxStatusResponse> {
    if (this.activeWaits >= this.maxConcurrentWaits) {
      throw new HttpError(503, 'too_many_waits', 'Too many concurrent long-poll requests');
    }

    this.activeWaits++;
    try {
      const started = Date.now();
      let current = await this.getStatus(hash);

      while (
        (current.status === 'PENDING' || current.status === 'NOT_FOUND') &&
        !isAborted() &&
        Date.now() - started < this.waitTimeoutMs
      ) {
        const remaining = this.waitTimeoutMs - (Date.now() - started);
        const delay = Math.min(this.pollIntervalMs, Math.max(0, remaining));
        if (delay <= 0) break;

        await new Promise<void>((resolve) => {
          let unsubscribe: (() => void) | undefined;
          const timer = setTimeout(() => {
            if (unsubscribe) unsubscribe();
            resolve();
          }, delay);

          if (onAbortSubscribe) {
            unsubscribe = onAbortSubscribe(() => {
              clearTimeout(timer);
              if (unsubscribe) unsubscribe();
              resolve();
            });
          }
        });

        if (isAborted()) break;
        current = await this.getStatus(hash);
      }

      if (current.status === 'NOT_FOUND') {
        return {
          ...current,
          status: 'PENDING',
        };
      }
      return current;
    } finally {
      this.activeWaits--;
    }
  }

  listRecent(limitRaw?: unknown, statusRaw?: unknown): RelayedTxEntry[] {
    let limit = 20;
    if (limitRaw !== undefined && limitRaw !== '') {
      const n = Number(limitRaw);
      if (!Number.isInteger(n) || n < 1 || n > this.cache.maxSize) {
        throw new HttpError(
          400,
          'invalid_limit',
          `limit must be an integer between 1 and ${this.cache.maxSize}`,
        );
      }
      limit = n;
    }

    let statusFilter: RelayedTxStatus | undefined;
    if (statusRaw !== undefined && statusRaw !== '') {
      if (
        typeof statusRaw !== 'string' ||
        !RELAYED_TX_STATUSES.includes(statusRaw as RelayedTxStatus)
      ) {
        throw new HttpError(
          400,
          'invalid_status',
          `status must be one of: ${RELAYED_TX_STATUSES.join(', ')}`,
        );
      }
      statusFilter = statusRaw as RelayedTxStatus;
    }

    const all = this.cache.valuesMostRecentFirst();
    const filtered = statusFilter ? all.filter((entry) => entry.status === statusFilter) : all;
    return filtered.slice(0, limit);
  }
}
