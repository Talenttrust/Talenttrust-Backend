import request from 'supertest';
import {
  Account,
  Asset,
  Contract,
  FeeBumpTransaction,
  Keypair,
  Networks,
  Operation,
  TimeoutInfinite,
  Transaction,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  xdr,
} from '@stellar/stellar-sdk';
import { createApp } from '../src/app';
import { config } from '../src/config';
import { EscrowStore } from '../src/store';
import {
  BoundedLru,
  ESCROW_ERRORS,
  ESCROW_MUTATING_FUNCTIONS,
  RpcClient,
  TxRelay,
  decodeContractError,
} from '../src/tx';
import { contractErrorFromMessage } from '../src/stellar/escrowErrors';

function metricValue(body: string, name: string, labels: Record<string, string>): number | undefined {
  const labelPairs = Object.entries(labels)
    .map(([k, v]) => `${k}="${v.replace(/"/g, '\\"')}"`)
    .join(',');
  const prefix = `${name}{${labelPairs}} `;
  for (const line of body.split('\n')) {
    if (line.startsWith(prefix)) return parseFloat(line.trim().split(/\s+/).pop()!);
  }
  return undefined;
}

const ESCROW_ID = config.contractId;
const WRONG_CONTRACT_ID = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM';

function buildSignedEscrowTx(opts: {
  contractId?: string;
  fn?: string;
  args?: xdr.ScVal[];
  networkPassphrase?: string;
  timeoutSeconds?: number;
  timebounds?: { minTime: number; maxTime: number };
  sign?: boolean;
  extraOp?: xdr.Operation;
  usePaymentOpInstead?: boolean;
  feeBump?: boolean;
  signFeeBump?: boolean;
} = {}): { tx: Transaction | FeeBumpTransaction; xdr: string; hash: string; signer: Keypair } {
  const signer = Keypair.random();
  const account = new Account(signer.publicKey(), '100');
  const passphrase = opts.networkPassphrase ?? config.networkPassphrase;
  const contract = new Contract(opts.contractId ?? ESCROW_ID);

  const builder = new TransactionBuilder(account, {
    fee: '100',
    networkPassphrase: passphrase,
    ...(opts.timebounds ? { timebounds: opts.timebounds } : {}),
  });

  if (opts.usePaymentOpInstead) {
    builder.addOperation(
      Operation.payment({
        destination: Keypair.random().publicKey(),
        asset: Asset.native(),
        amount: '10',
      }),
    );
  } else {
    builder.addOperation(contract.call(opts.fn ?? 'create_contract', ...(opts.args ?? [])));
  }

  if (opts.extraOp) {
    builder.addOperation(opts.extraOp);
  }

  if (!opts.timebounds) {
    builder.setTimeout(opts.timeoutSeconds ?? 300);
  }

  const innerTx = builder.build();
  if (opts.sign !== false) {
    innerTx.sign(signer);
  }

  if (opts.feeBump) {
    const feeSigner = Keypair.random();
    const feeBumpTx = TransactionBuilder.buildFeeBumpTransaction(
      feeSigner,
      '200',
      innerTx,
      passphrase,
    );
    if (opts.signFeeBump !== false) {
      feeBumpTx.sign(feeSigner);
    }
    return {
      tx: feeBumpTx,
      xdr: feeBumpTx.toXDR(),
      hash: feeBumpTx.hash().toString('hex'),
      signer,
    };
  }

  return {
    tx: innerTx,
    xdr: innerTx.toXDR(),
    hash: innerTx.hash().toString('hex'),
    signer,
  };
}

describe('Transaction relay & status tracking (/api/v1/tx)', () => {
  describe('Validation rules (local signed XDR, no network)', () => {
    const mockRpc: jest.Mocked<RpcClient> = {
      sendTransaction: jest.fn(),
      getTransaction: jest.fn(),
    };
    const app = createApp({ store: new EscrowStore(), txRelay: new TxRelay({ rpcClient: mockRpc }) });

    beforeEach(() => {
      mockRpc.sendTransaction.mockReset();
      mockRpc.getTransaction.mockReset();
    });

    it('rejects missing or non-base64 xdr', async () => {
      const r1 = await request(app).post('/api/v1/tx/submit').send({});
      expect(r1.status).toBe(400);
      expect(r1.body.error).toBe('invalid_transaction');

      const r2 = await request(app).post('/api/v1/tx/submit').send({ xdr: 'not-valid-xdr!!!' });
      expect(r2.status).toBe(400);
      expect(r2.body.error).toBe('invalid_transaction');
      expect(mockRpc.sendTransaction).not.toHaveBeenCalled();
    });

    it('rejects wrong contract id', async () => {
      const { xdr: badXdr } = buildSignedEscrowTx({ contractId: WRONG_CONTRACT_ID });
      const res = await request(app).post('/api/v1/tx/submit').send({ xdr: badXdr });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('invalid_transaction');
      expect(res.body.message).toMatch(/contract/i);
      expect(mockRpc.sendTransaction).not.toHaveBeenCalled();
    });

    it('rejects transaction with two operations', async () => {
      const contract = new Contract(ESCROW_ID);
      const { xdr: twoOpsXdr } = buildSignedEscrowTx({
        extraOp: contract.call('deposit_funds'),
      });
      const res = await request(app).post('/api/v1/tx/submit').send({ xdr: twoOpsXdr });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('invalid_transaction');
      expect(res.body.message).toMatch(/one operation/i);
      expect(mockRpc.sendTransaction).not.toHaveBeenCalled();
    });

    it('rejects payment operation (non-invokeHostFunction)', async () => {
      const { xdr: payXdr } = buildSignedEscrowTx({ usePaymentOpInstead: true });
      const res = await request(app).post('/api/v1/tx/submit').send({ xdr: payXdr });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('invalid_transaction');
      expect(res.body.message).toMatch(/invokeHostFunction/i);
      expect(mockRpc.sendTransaction).not.toHaveBeenCalled();
    });

    it('rejects non-mutating or unknown contract functions', async () => {
      for (const readOnlyFn of ['get_contract', 'contract_count', 'get_reputation', 'version', 'is_paused', 'hack']) {
        const { xdr: roXdr } = buildSignedEscrowTx({ fn: readOnlyFn });
        const res = await request(app).post('/api/v1/tx/submit').send({ xdr: roXdr });
        expect(res.status).toBe(400);
        expect(res.body.error).toBe('invalid_transaction');
        expect(res.body.message).toMatch(/not an allowed escrow mutating function/i);
      }
      expect(mockRpc.sendTransaction).not.toHaveBeenCalled();
    });

    it('rejects unsigned transaction', async () => {
      const { xdr: unsignedXdr } = buildSignedEscrowTx({ sign: false });
      const res = await request(app).post('/api/v1/tx/submit').send({ xdr: unsignedXdr });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('invalid_transaction');
      expect(res.body.message).toMatch(/signature/i);
      expect(mockRpc.sendTransaction).not.toHaveBeenCalled();
    });

    it('rejects missing (infinite) or already expired timebounds', async () => {
      const { xdr: infiniteXdr } = buildSignedEscrowTx({ timeoutSeconds: TimeoutInfinite });
      const r1 = await request(app).post('/api/v1/tx/submit').send({ xdr: infiniteXdr });
      expect(r1.status).toBe(400);
      expect(r1.body.error).toBe('invalid_transaction');
      expect(r1.body.message).toMatch(/timebounds/i);

      const past = Math.floor(Date.now() / 1000) - 60;
      const { xdr: expiredXdr } = buildSignedEscrowTx({
        timebounds: { minTime: past - 120, maxTime: past },
      });
      const r2 = await request(app).post('/api/v1/tx/submit').send({ xdr: expiredXdr });
      expect(r2.status).toBe(400);
      expect(r2.body.error).toBe('invalid_transaction');
      expect(r2.body.message).toMatch(/expired/i);
      expect(mockRpc.sendTransaction).not.toHaveBeenCalled();
    });

    it('rejects transaction signed for wrong network passphrase', async () => {
      const { xdr: wrongNetXdr } = buildSignedEscrowTx({
        networkPassphrase: Networks.PUBLIC,
      });
      const res = await request(app).post('/api/v1/tx/submit').send({ xdr: wrongNetXdr });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('invalid_transaction');
      expect(res.body.message).toMatch(/signature|passphrase/i);
      expect(mockRpc.sendTransaction).not.toHaveBeenCalled();
    });

    it('accepts valid fee-bump envelope only when both outer and inner tx pass checks', async () => {
      const { xdr: unsignedInnerFeeBump } = buildSignedEscrowTx({
        feeBump: true,
        sign: false,
      });
      const r1 = await request(app).post('/api/v1/tx/submit').send({ xdr: unsignedInnerFeeBump });
      expect(r1.status).toBe(400);

      const { xdr: wrongContractFeeBump } = buildSignedEscrowTx({
        feeBump: true,
        contractId: WRONG_CONTRACT_ID,
      });
      const r2 = await request(app).post('/api/v1/tx/submit').send({ xdr: wrongContractFeeBump });
      expect(r2.status).toBe(400);

      const { xdr: validFeeBump, hash } = buildSignedEscrowTx({
        feeBump: true,
        fn: 'deposit_funds',
      });
      mockRpc.sendTransaction.mockResolvedValueOnce({
        status: 'PENDING',
        hash,
        latestLedger: 100,
        latestLedgerCloseTime: 1700000000,
      });
      const r3 = await request(app).post('/api/v1/tx/submit').send({ xdr: validFeeBump });
      expect(r3.status).toBe(202);
      expect(r3.body).toEqual({ hash, status: 'PENDING' });
    });

    it('accepts all public mutating escrow functions', async () => {
      for (const fn of ESCROW_MUTATING_FUNCTIONS) {
        const { xdr: validXdr, hash } = buildSignedEscrowTx({ fn });
        mockRpc.sendTransaction.mockResolvedValueOnce({
          status: 'PENDING',
          hash,
          latestLedger: 100,
          latestLedgerCloseTime: 1700000000,
        });
        const res = await request(app).post('/api/v1/tx/submit').send({ xdr: validXdr });
        expect(res.status).toBe(202);
        expect(res.body.hash).toBe(hash);
      }
    });
  });

  describe('Mocked Soroban RPC sendTransaction and getTransaction statuses', () => {
    let mockRpc: jest.Mocked<RpcClient>;
    let relay: TxRelay;
    let app: ReturnType<typeof createApp>;

    beforeEach(() => {
      mockRpc = {
        sendTransaction: jest.fn(),
        getTransaction: jest.fn(),
      };
      relay = new TxRelay({ rpcClient: mockRpc, retryAfterSeconds: 7 });
      app = createApp({ store: new EscrowStore(), txRelay: relay });
    });

    it('handles sendTransaction PENDING -> 202 { hash, status: PENDING }', async () => {
      const { xdr: txXdr, hash } = buildSignedEscrowTx({ fn: 'create_contract' });
      mockRpc.sendTransaction.mockResolvedValueOnce({
        status: 'PENDING',
        hash,
        latestLedger: 500,
        latestLedgerCloseTime: 1700000000,
      });

      const res = await request(app).post('/api/v1/tx/submit').send({ xdr: txXdr });
      expect(res.status).toBe(202);
      expect(res.body).toEqual({ hash, status: 'PENDING' });
    });

    it('handles sendTransaction DUPLICATE -> 200 with current status', async () => {
      const { xdr: txXdr, hash } = buildSignedEscrowTx({ fn: 'create_contract' });
      mockRpc.sendTransaction.mockResolvedValueOnce({
        status: 'DUPLICATE',
        hash,
        latestLedger: 501,
        latestLedgerCloseTime: 1700000005,
      });
      mockRpc.getTransaction.mockResolvedValueOnce({
        status: rpc.Api.GetTransactionStatus.SUCCESS,
        txHash: hash,
        ledger: 501,
        createdAt: 1700000005,
        applicationOrder: 1,
        feeBump: false,
        envelopeXdr: {} as xdr.TransactionEnvelope,
        resultXdr: {} as xdr.TransactionResult,
        resultMetaXdr: {} as xdr.TransactionMeta,
        returnValue: nativeToScVal(7n, { type: 'u64' }),
        latestLedger: 501,
        latestLedgerCloseTime: 1700000005,
        oldestLedger: 1,
        oldestLedgerCloseTime: 1699990000,
      });

      const res = await request(app).post('/api/v1/tx/submit').send({ xdr: txXdr });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        hash,
        status: 'SUCCESS',
        ledger: 501,
        createdAt: 1700000005,
        function: 'create_contract',
        returnValue: '7',
      });
    });

    it('handles sendTransaction TRY_AGAIN_LATER -> 503 with Retry-After header', async () => {
      const { xdr: txXdr, hash } = buildSignedEscrowTx({ fn: 'deposit_funds' });
      mockRpc.sendTransaction.mockResolvedValueOnce({
        status: 'TRY_AGAIN_LATER',
        hash,
        latestLedger: 502,
        latestLedgerCloseTime: 1700000010,
      });

      const res = await request(app).post('/api/v1/tx/submit').send({ xdr: txXdr });
      expect(res.status).toBe(503);
      expect(res.headers['retry-after']).toBe('7');
    });

    it('increments tx_submissions_total counter for each submission status', async () => {
      process.env.METRICS_TOKEN = 'test-token';
      const { xdr: txXdr, hash } = buildSignedEscrowTx({ fn: 'create_contract' });

      mockRpc.sendTransaction.mockResolvedValueOnce({
        status: 'PENDING',
        hash,
        latestLedger: 600,
        latestLedgerCloseTime: 1700000100,
      });
      await request(app).post('/api/v1/tx/submit').send({ xdr: txXdr }).expect(202);

      mockRpc.sendTransaction.mockResolvedValueOnce({
        status: 'TRY_AGAIN_LATER',
        hash,
        latestLedger: 601,
        latestLedgerCloseTime: 1700000105,
      });
      await request(app).post('/api/v1/tx/submit').send({ xdr: txXdr }).expect(503);

      const res = await request(app).get('/metrics').set('authorization', 'Bearer test-token');
      expect(res.status).toBe(200);
      expect(res.text).toContain('# TYPE tx_submissions_total counter');

      const pendingValue = metricValue(res.text, 'tx_submissions_total', { status: 'PENDING' });
      expect(pendingValue).toBe(1);

      const tryAgainValue = metricValue(res.text, 'tx_submissions_total', { status: 'TRY_AGAIN_LATER' });
      expect(tryAgainValue).toBe(1);
    });

    it('handles sendTransaction ERROR -> 422 submission_failed with decoded errorResult code (txBadSeq, txInsufficientFee)', async () => {
      const { xdr: txXdr, hash } = buildSignedEscrowTx({ fn: 'release_milestone' });
      const badSeqResult = new xdr.TransactionResult({
        feeCharged: xdr.Int64.fromString('0'),
        result: xdr.TransactionResultResult.txBadSeq(),
        ext: new (xdr.TransactionResultExt as unknown as new (s: number) => xdr.TransactionResultExt)(0),
      });
      mockRpc.sendTransaction.mockResolvedValueOnce({
        status: 'ERROR',
        hash,
        latestLedger: 503,
        latestLedgerCloseTime: 1700000015,
        errorResult: badSeqResult,
      });

      const r1 = await request(app).post('/api/v1/tx/submit').send({ xdr: txXdr });
      expect(r1.status).toBe(422);
      expect(r1.body.error).toBe('submission_failed');
      expect(r1.body.code).toBe('txBadSeq');
      expect(r1.body.message).toContain('txBadSeq');

      const insufficientFeeResult = new xdr.TransactionResult({
        feeCharged: xdr.Int64.fromString('0'),
        result: xdr.TransactionResultResult.txInsufficientFee(),
        ext: new (xdr.TransactionResultExt as unknown as new (s: number) => xdr.TransactionResultExt)(0),
      });
      mockRpc.sendTransaction.mockResolvedValueOnce({
        status: 'ERROR',
        hash,
        latestLedger: 504,
        latestLedgerCloseTime: 1700000020,
        errorResult: insufficientFeeResult,
      });

      const r2 = await request(app).post('/api/v1/tx/submit').send({ xdr: txXdr });
      expect(r2.status).toBe(422);
      expect(r2.body.error).toBe('submission_failed');
      expect(r2.body.code).toBe('txInsufficientFee');
    });

    it('GET /api/v1/tx/:hash decodes u64 returnValue from create_contract as string', async () => {
      const { xdr: txXdr, hash } = buildSignedEscrowTx({ fn: 'create_contract' });
      mockRpc.sendTransaction.mockResolvedValueOnce({
        status: 'PENDING',
        hash,
        latestLedger: 600,
        latestLedgerCloseTime: 1700000100,
      });
      await request(app).post('/api/v1/tx/submit').send({ xdr: txXdr }).expect(202);

      mockRpc.getTransaction.mockResolvedValueOnce({
        status: rpc.Api.GetTransactionStatus.SUCCESS,
        txHash: hash,
        ledger: 601,
        createdAt: 1700000105,
        applicationOrder: 1,
        feeBump: false,
        envelopeXdr: {} as xdr.TransactionEnvelope,
        resultXdr: {} as xdr.TransactionResult,
        resultMetaXdr: {} as xdr.TransactionMeta,
        returnValue: nativeToScVal(42n, { type: 'u64' }),
        latestLedger: 601,
        latestLedgerCloseTime: 1700000105,
        oldestLedger: 1,
        oldestLedgerCloseTime: 1699990000,
      });

      const res = await request(app).get(`/api/v1/tx/${hash}`);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        hash,
        status: 'SUCCESS',
        ledger: 601,
        createdAt: 1700000105,
        function: 'create_contract',
        returnValue: '42',
      });
    });

    it('GET /api/v1/tx/:hash decodes contractError { name, code } from failed deposit_funds', async () => {
      const { xdr: txXdr, hash } = buildSignedEscrowTx({ fn: 'deposit_funds' });
      mockRpc.sendTransaction.mockResolvedValueOnce({
        status: 'PENDING',
        hash,
        latestLedger: 610,
        latestLedgerCloseTime: 1700000200,
      });
      await request(app).post('/api/v1/tx/submit').send({ xdr: txXdr }).expect(202);

      // EscrowError::OverFunded = 9
      const scErr = xdr.ScError.sceContract(9);
      const body = new (xdr.ContractEventBody as unknown as new (
        s: number,
        v: xdr.ContractEventV0,
      ) => xdr.ContractEventBody)(
        0,
        new xdr.ContractEventV0({
          topics: [xdr.ScVal.scvSymbol('error'), xdr.ScVal.scvError(scErr)],
          data: xdr.ScVal.scvVoid(),
        }),
      );
      const diagEvent = new xdr.DiagnosticEvent({
        inSuccessfulContractCall: false,
        event: new xdr.ContractEvent({
          ext: new (xdr.ExtensionPoint as unknown as new (s: number) => xdr.ExtensionPoint)(0),
          contractId: null as unknown as Buffer,
          type: xdr.ContractEventType.diagnostic(),
          body,
        }),
      });

      mockRpc.getTransaction.mockResolvedValueOnce({
        status: rpc.Api.GetTransactionStatus.FAILED,
        txHash: hash,
        ledger: 611,
        createdAt: 1700000205,
        applicationOrder: 1,
        feeBump: false,
        envelopeXdr: {} as xdr.TransactionEnvelope,
        resultXdr: {} as xdr.TransactionResult,
        resultMetaXdr: {} as xdr.TransactionMeta,
        diagnosticEventsXdr: [diagEvent],
        latestLedger: 611,
        latestLedgerCloseTime: 1700000205,
        oldestLedger: 1,
        oldestLedgerCloseTime: 1699990000,
      });

      const res = await request(app).get(`/api/v1/tx/${hash}`);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        hash,
        status: 'FAILED',
        ledger: 611,
        createdAt: 1700000205,
        function: 'deposit_funds',
        returnValue: null,
        contractError: {
          name: 'OverFunded',
          code: 9,
        },
      });
    });

    it('maps escrow error code 13 to InsufficientFunds in both decoders', () => {
      const failed = {
        status: rpc.Api.GetTransactionStatus.FAILED,
        returnValue: xdr.ScVal.scvError(xdr.ScError.sceContract(13)),
      } as unknown as rpc.Api.GetTransactionResponse;

      expect(decodeContractError(failed)).toEqual({
        name: 'InsufficientFunds',
        code: 13,
      });
      expect(contractErrorFromMessage('Error(Contract, #13)')).toEqual({
        name: 'InsufficientFunds',
        code: 13,
      });

      for (let code = 1; code <= 16; code++) {
        const name = ESCROW_ERRORS[code];
        expect(
          decodeContractError({
            status: rpc.Api.GetTransactionStatus.FAILED,
            returnValue: xdr.ScVal.scvError(xdr.ScError.sceContract(code)),
          } as unknown as rpc.Api.GetTransactionResponse),
        ).toEqual({ name, code });
        expect(contractErrorFromMessage(`Error(Contract, #${code})`)).toEqual({
          name,
          code,
        });
      }
    });

    it('GET /api/v1/tx/:hash handles NOT_FOUND (for unknown hash) and PENDING (for relayed hash)', async () => {
      const unknownHash = 'a'.repeat(64);
      mockRpc.getTransaction.mockResolvedValueOnce({
        status: rpc.Api.GetTransactionStatus.NOT_FOUND,
        txHash: unknownHash,
        latestLedger: 700,
        latestLedgerCloseTime: 1700000300,
        oldestLedger: 1,
        oldestLedgerCloseTime: 1699990000,
      });

      const rUnknown = await request(app).get(`/api/v1/tx/${unknownHash}`);
      expect(rUnknown.status).toBe(200);
      expect(rUnknown.body).toEqual({
        hash: unknownHash,
        status: 'NOT_FOUND',
        ledger: null,
        createdAt: null,
        function: null,
        returnValue: null,
      });

      // Now relay a tx and check when RPC still says NOT_FOUND -> status is PENDING
      const { xdr: txXdr, hash: knownHash } = buildSignedEscrowTx({ fn: 'cancel_contract' });
      mockRpc.sendTransaction.mockResolvedValueOnce({
        status: 'PENDING',
        hash: knownHash,
        latestLedger: 700,
        latestLedgerCloseTime: 1700000300,
      });
      await request(app).post('/api/v1/tx/submit').send({ xdr: txXdr }).expect(202);

      mockRpc.getTransaction.mockResolvedValueOnce({
        status: rpc.Api.GetTransactionStatus.NOT_FOUND,
        txHash: knownHash,
        latestLedger: 700,
        latestLedgerCloseTime: 1700000300,
        oldestLedger: 1,
        oldestLedgerCloseTime: 1699990000,
      });

      const rKnown = await request(app).get(`/api/v1/tx/${knownHash}`);
      expect(rKnown.status).toBe(200);
      expect(rKnown.body).toEqual({
        hash: knownHash,
        status: 'PENDING',
        ledger: null,
        createdAt: null,
        function: 'cancel_contract',
        returnValue: null,
      });

      // Invalid hash rejected with 400
      await request(app).get('/api/v1/tx/not-a-64-hex-hash').expect(400);
    });
  });

  describe('Long-polling (?wait=true) with fake timers', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('polls every 1s: PENDING x3 then SUCCESS returns SUCCESS', async () => {
      const mockRpc: jest.Mocked<RpcClient> = {
        sendTransaction: jest.fn(),
        getTransaction: jest.fn(),
      };
      const relay = new TxRelay({ rpcClient: mockRpc });
      const hash = 'b'.repeat(64);
      relay.cache.set(hash, {
        hash,
        function: 'create_contract',
        submittedAt: '2026-01-01T00:00:00.000Z',
        status: 'PENDING',
        ledger: null,
        finalizedAt: null,
      });

      const pendingResp: rpc.Api.GetMissingTransactionResponse = {
        status: rpc.Api.GetTransactionStatus.NOT_FOUND,
        txHash: hash,
        latestLedger: 800,
        latestLedgerCloseTime: 1700000400,
        oldestLedger: 1,
        oldestLedgerCloseTime: 1699990000,
      };
      const successResp: rpc.Api.GetSuccessfulTransactionResponse = {
        status: rpc.Api.GetTransactionStatus.SUCCESS,
        txHash: hash,
        ledger: 803,
        createdAt: 1700000403,
        applicationOrder: 1,
        feeBump: false,
        envelopeXdr: {} as xdr.TransactionEnvelope,
        resultXdr: {} as xdr.TransactionResult,
        resultMetaXdr: {} as xdr.TransactionMeta,
        returnValue: nativeToScVal(19n, { type: 'u64' }),
        latestLedger: 803,
        latestLedgerCloseTime: 1700000403,
        oldestLedger: 1,
        oldestLedgerCloseTime: 1699990000,
      };

      mockRpc.getTransaction
        .mockResolvedValueOnce(pendingResp)
        .mockResolvedValueOnce(pendingResp)
        .mockResolvedValueOnce(pendingResp)
        .mockResolvedValueOnce(successResp);

      const waitPromise = relay.getStatusWithWait(hash, () => false);

      // Advance 3 polling intervals of 1s each
      await jest.advanceTimersByTimeAsync(1000);
      await jest.advanceTimersByTimeAsync(1000);
      await jest.advanceTimersByTimeAsync(1000);

      const result = await waitPromise;
      expect(mockRpc.getTransaction).toHaveBeenCalledTimes(4);
      expect(result).toEqual({
        hash,
        status: 'SUCCESS',
        ledger: 803,
        createdAt: 1700000403,
        function: 'create_contract',
        returnValue: '19',
      });
    });

    it('returns PENDING after 20s timeout when transaction never settles', async () => {
      const mockRpc: jest.Mocked<RpcClient> = {
        sendTransaction: jest.fn(),
        getTransaction: jest.fn(),
      };
      const relay = new TxRelay({ rpcClient: mockRpc });
      const hash = 'c'.repeat(64);
      relay.cache.set(hash, {
        hash,
        function: 'deposit_funds',
        submittedAt: '2026-01-01T00:00:00.000Z',
        status: 'PENDING',
        ledger: null,
        finalizedAt: null,
      });

      mockRpc.getTransaction.mockResolvedValue({
        status: rpc.Api.GetTransactionStatus.NOT_FOUND,
        txHash: hash,
        latestLedger: 810,
        latestLedgerCloseTime: 1700000500,
        oldestLedger: 1,
        oldestLedgerCloseTime: 1699990000,
      });

      const waitPromise = relay.getStatusWithWait(hash, () => false);
      await jest.advanceTimersByTimeAsync(20_000);

      const result = await waitPromise;
      expect(result.status).toBe('PENDING');
      expect(result.hash).toBe(hash);
      expect(result.function).toBe('deposit_funds');
    });

    it('stops polling immediately when client disconnects', async () => {
      const mockRpc: jest.Mocked<RpcClient> = {
        sendTransaction: jest.fn(),
        getTransaction: jest.fn(),
      };
      const relay = new TxRelay({ rpcClient: mockRpc });
      const hash = 'd'.repeat(64);

      mockRpc.getTransaction.mockResolvedValue({
        status: rpc.Api.GetTransactionStatus.NOT_FOUND,
        txHash: hash,
        latestLedger: 820,
        latestLedgerCloseTime: 1700000600,
        oldestLedger: 1,
        oldestLedgerCloseTime: 1699990000,
      });

      let aborted = false;
      let triggerAbort: (() => void) | undefined;
      const waitPromise = relay.getStatusWithWait(
        hash,
        () => aborted,
        (cb) => {
          triggerAbort = cb;
          return () => {};
        },
      );

      await jest.advanceTimersByTimeAsync(1500);
      aborted = true;
      if (triggerAbort) triggerAbort();

      const result = await waitPromise;
      expect(result.status).toBe('PENDING');
      // Only initial call + 1 poll after 1000ms (stopped at 1500ms)
      expect(mockRpc.getTransaction).toHaveBeenCalledTimes(2);
    });
  });

  describe('Bounded LRU cache & GET /api/v1/tx?limit=', () => {
    it('evicts oldest entry when at capacity and lists most recent first', async () => {
      const mockRpc: jest.Mocked<RpcClient> = {
        sendTransaction: jest.fn(),
        getTransaction: jest.fn(),
      };
      const relay = new TxRelay({ rpcClient: mockRpc, cacheMax: 3 });
      const app = createApp({ store: new EscrowStore(), txRelay: relay });

      const hashes: string[] = [];
      const fns: Array<(typeof ESCROW_MUTATING_FUNCTIONS)[number]> = [
        'create_contract',
        'deposit_funds',
        'release_milestone',
        'issue_reputation',
      ];

      for (const fn of fns) {
        const { xdr: txXdr, hash } = buildSignedEscrowTx({ fn });
        hashes.push(hash);
        mockRpc.sendTransaction.mockResolvedValueOnce({
          status: 'PENDING',
          hash,
          latestLedger: 900,
          latestLedgerCloseTime: 1700000900,
        });
        await request(app).post('/api/v1/tx/submit').send({ xdr: txXdr }).expect(202);
      }

      // Capacity is 3, so hashes[0] should have been evicted
      expect(relay.cache.size).toBe(3);
      expect(relay.cache.has(hashes[0])).toBe(false);
      expect(relay.cache.has(hashes[1])).toBe(true);
      expect(relay.cache.has(hashes[2])).toBe(true);
      expect(relay.cache.has(hashes[3])).toBe(true);

      const listAll = await request(app).get('/api/v1/tx').expect(200);
      expect(listAll.body.data.map((d: { hash: string }) => d.hash)).toEqual([
        hashes[3],
        hashes[2],
        hashes[1],
      ]);

      const listTwo = await request(app).get('/api/v1/tx?limit=2').expect(200);
      expect(listTwo.body.data).toHaveLength(2);
      expect(listTwo.body.data[0].hash).toBe(hashes[3]);
      expect(listTwo.body.data[0].function).toBe('issue_reputation');
      expect(typeof listTwo.body.data[0].submittedAt).toBe('string');

      await request(app).get('/api/v1/tx?limit=0').expect(400);
      await request(app).get('/api/v1/tx?limit=4').expect(400);

      // Direct unit check on BoundedLru refresh order
      const lru = new BoundedLru<string, number>(2);
      lru.set('a', 1);
      lru.set('b', 2);
      expect(lru.get('a')).toBe(1); // refreshes 'a', so 'b' becomes oldest
      lru.set('c', 3);
      expect(lru.has('b')).toBe(false);
      expect(lru.has('a')).toBe(true);
      expect(lru.has('c')).toBe(true);
    });

    it('tracks final status, ledger, finalizedAt, contractError and supports ?status= filtering', async () => {
      const mockRpc: jest.Mocked<RpcClient> = {
        sendTransaction: jest.fn(),
        getTransaction: jest.fn(),
      };
      const relay = new TxRelay({ rpcClient: mockRpc, cacheMax: 10 });
      const app = createApp(new EscrowStore(), relay);

      // 1. Submit 3 transactions: one stays PENDING, one becomes SUCCESS, one becomes FAILED
      const txPending = buildSignedEscrowTx({ fn: 'create_contract' });
      const txSuccess = buildSignedEscrowTx({ fn: 'deposit_funds' });
      const txFailed = buildSignedEscrowTx({ fn: 'release_milestone' });

      for (const tx of [txPending, txSuccess, txFailed]) {
        mockRpc.sendTransaction.mockResolvedValueOnce({
          status: 'PENDING',
          hash: tx.hash,
          latestLedger: 1000,
          latestLedgerCloseTime: 1700001000,
        });
        await request(app).post('/api/v1/tx/submit').send({ xdr: tx.xdr }).expect(202);
      }

      // Initially all 3 are PENDING with null ledger and finalizedAt
      const initialList = await request(app).get('/api/v1/tx').expect(200);
      expect(initialList.body.data).toHaveLength(3);
      for (const entry of initialList.body.data) {
        expect(entry.status).toBe('PENDING');
        expect(entry.ledger).toBeNull();
        expect(entry.finalizedAt).toBeNull();
        expect(entry.contractError).toBeUndefined();
      }

      // 2. Lookup SUCCESS status -> updates cache with status SUCCESS, ledger, finalizedAt
      mockRpc.getTransaction.mockResolvedValueOnce({
        status: rpc.Api.GetTransactionStatus.SUCCESS,
        txHash: txSuccess.hash,
        ledger: 1005,
        createdAt: 1700001010,
        applicationOrder: 1,
        feeBump: false,
        envelopeXdr: {} as xdr.TransactionEnvelope,
        resultXdr: {} as xdr.TransactionResult,
        resultMetaXdr: {} as xdr.TransactionMeta,
        returnValue: nativeToScVal(1n, { type: 'u64' }),
        latestLedger: 1005,
        latestLedgerCloseTime: 1700001010,
        oldestLedger: 1,
        oldestLedgerCloseTime: 1699990000,
      });
      await request(app).get(`/api/v1/tx/${txSuccess.hash}`).expect(200);

      // 3. Lookup FAILED status -> updates cache with status FAILED, ledger, finalizedAt, contractError
      mockRpc.getTransaction.mockResolvedValueOnce({
        status: rpc.Api.GetTransactionStatus.FAILED,
        txHash: txFailed.hash,
        ledger: 1006,
        createdAt: 1700001015,
        applicationOrder: 1,
        feeBump: false,
        envelopeXdr: {} as xdr.TransactionEnvelope,
        resultXdr: {} as xdr.TransactionResult,
        resultMetaXdr: {} as xdr.TransactionMeta,
        returnValue: xdr.ScVal.scvError(xdr.ScError.sceContract(9)),
        latestLedger: 1006,
        latestLedgerCloseTime: 1700001015,
        oldestLedger: 1,
        oldestLedgerCloseTime: 1699990000,
      } as unknown as rpc.Api.GetTransactionResponse);
      await request(app).get(`/api/v1/tx/${txFailed.hash}`).expect(200);

      // Verify GET /api/v1/tx reflects updated statuses
      const allList = await request(app).get('/api/v1/tx').expect(200);
      const byHash = new Map<string, any>(allList.body.data.map((e: any) => [e.hash, e]));

      expect(byHash.get(txPending.hash)).toMatchObject({
        hash: txPending.hash,
        function: 'create_contract',
        status: 'PENDING',
        ledger: null,
        finalizedAt: null,
      });

      expect(byHash.get(txSuccess.hash)).toMatchObject({
        hash: txSuccess.hash,
        function: 'deposit_funds',
        status: 'SUCCESS',
        ledger: 1005,
      });
      expect(typeof byHash.get(txSuccess.hash).finalizedAt).toBe('string');

      expect(byHash.get(txFailed.hash)).toMatchObject({
        hash: txFailed.hash,
        function: 'release_milestone',
        status: 'FAILED',
        ledger: 1006,
        contractError: { name: 'OverFunded', code: 9 },
      });
      expect(typeof byHash.get(txFailed.hash).finalizedAt).toBe('string');

      // Verify ?status= filtering
      const failedOnly = await request(app).get('/api/v1/tx?status=FAILED').expect(200);
      expect(failedOnly.body.data).toHaveLength(1);
      expect(failedOnly.body.data[0].hash).toBe(txFailed.hash);

      const successOnly = await request(app).get('/api/v1/tx?status=SUCCESS').expect(200);
      expect(successOnly.body.data).toHaveLength(1);
      expect(successOnly.body.data[0].hash).toBe(txSuccess.hash);

      const pendingOnly = await request(app).get('/api/v1/tx?status=PENDING').expect(200);
      expect(pendingOnly.body.data).toHaveLength(1);
      expect(pendingOnly.body.data[0].hash).toBe(txPending.hash);

      // Invalid status returns 400
      const invalidStatus = await request(app).get('/api/v1/tx?status=INVALID').expect(400);
      expect(invalidStatus.body.error).toBe('invalid_status');
    });

    it('updates cache when DUPLICATE submit resolves to a final status', async () => {
      const mockRpc: jest.Mocked<RpcClient> = {
        sendTransaction: jest.fn(),
        getTransaction: jest.fn(),
      };
      const relay = new TxRelay({ rpcClient: mockRpc });
      const app = createApp(new EscrowStore(), relay);

      const { xdr: txXdr, hash } = buildSignedEscrowTx({ fn: 'create_contract' });
      mockRpc.sendTransaction.mockResolvedValueOnce({
        status: 'DUPLICATE',
        hash,
        latestLedger: 1100,
        latestLedgerCloseTime: 1700002000,
      });
      mockRpc.getTransaction.mockResolvedValueOnce({
        status: rpc.Api.GetTransactionStatus.SUCCESS,
        txHash: hash,
        ledger: 1100,
        createdAt: 1700002000,
        applicationOrder: 1,
        feeBump: false,
        envelopeXdr: {} as xdr.TransactionEnvelope,
        resultXdr: {} as xdr.TransactionResult,
        resultMetaXdr: {} as xdr.TransactionMeta,
        returnValue: nativeToScVal(5n, { type: 'u64' }),
        latestLedger: 1100,
        latestLedgerCloseTime: 1700002000,
        oldestLedger: 1,
        oldestLedgerCloseTime: 1699990000,
      });

      await request(app).post('/api/v1/tx/submit').send({ xdr: txXdr }).expect(200);

      const list = await request(app).get('/api/v1/tx?status=SUCCESS').expect(200);
      expect(list.body.data).toHaveLength(1);
      expect(list.body.data[0]).toMatchObject({
        hash,
        function: 'create_contract',
        status: 'SUCCESS',
        ledger: 1100,
      });
      expect(typeof list.body.data[0].finalizedAt).toBe('string');
    });
  });

  describe('OpenAPI documentation for transaction routes', () => {
    it('documents /api/v1/tx/submit, /api/v1/tx, and /api/v1/tx/{hash} in /openapi.json', async () => {
      const app = createApp({ store: new EscrowStore() });
      const res = await request(app).get('/openapi.json').expect(200);
      expect(res.body.openapi).toBe('3.0.3');
      expect(res.body.paths['/api/v1/tx/submit']?.post).toBeDefined();
      expect(res.body.paths['/api/v1/tx']?.get).toBeDefined();
      expect(res.body.paths['/api/v1/tx/{hash}']?.get).toBeDefined();
      expect(res.body.components.schemas.TxStatusResponse).toBeDefined();
      expect(res.body.components.schemas.RelayedTransaction).toBeDefined();
      expect(res.body.components.schemas.ContractError).toBeDefined();
    });
  });

  describe('Soroban RPC unreachable / error handling (503 and 502 mapping)', () => {
    it('returns 503 chain_unavailable with Retry-After header when submit encounters connection error', async () => {
      const mockRpc: RpcClient = {
        sendTransaction: jest.fn().mockRejectedValue(new Error('connect ECONNREFUSED 127.0.0.1:8000')),
        getTransaction: jest.fn(),
      };
      const relay = new TxRelay({ rpcClient: mockRpc, retryAfterSeconds: 5 });
      const store = new EscrowStore();
      const app = createApp({ store, txRelay: relay });

      const { xdr: validXdr } = buildSignedEscrowTx();
      const res = await request(app)
        .post('/api/v1/tx/submit')
        .send({ xdr: validXdr })
        .expect(503);

      expect(res.headers['retry-after']).toBe('5');
      expect(res.body.error).toBe('chain_unavailable');
      expect(res.body.status).toBe(503);
    });

    it('returns 503 chain_unavailable with Retry-After header when getStatus encounters timeout', async () => {
      const mockRpc: RpcClient = {
        sendTransaction: jest.fn(),
        getTransaction: jest.fn().mockRejectedValue(new Error('fetch failed: request timed out after 4000ms')),
      };
      const relay = new TxRelay({ rpcClient: mockRpc, retryAfterSeconds: 5 });
      const store = new EscrowStore();
      const app = createApp({ store, txRelay: relay });

      const fakeHash = 'a'.repeat(64);
      const res = await request(app)
        .get(`/api/v1/tx/${fakeHash}`)
        .expect(503);

      expect(res.headers['retry-after']).toBe('5');
      expect(res.body.error).toBe('chain_unavailable');
      expect(res.body.status).toBe(503);
    });

    it('returns 502 rpc_error when RPC returns malformed payload or general failure', async () => {
      const mockRpc: RpcClient = {
        sendTransaction: jest.fn().mockResolvedValue({} as any),
        getTransaction: jest.fn(),
      };
      const relay = new TxRelay({ rpcClient: mockRpc });
      const store = new EscrowStore();
      const app = createApp({ store, txRelay: relay });

      const { xdr: validXdr } = buildSignedEscrowTx();
      const res = await request(app)
        .post('/api/v1/tx/submit')
        .send({ xdr: validXdr })
        .expect(502);

      expect(res.body.error).toBe('rpc_error');
      expect(res.body.status).toBe(502);
    });

    it('sanitizes raw RPC URLs and secrets in error responses', async () => {
      const mockRpc: RpcClient = {
        sendTransaction: jest.fn().mockRejectedValue(new Error('Failed connecting to https://secret-rpc-provider.org/v1/secret-key-12345: connect ECONNREFUSED')),
        getTransaction: jest.fn(),
      };
      const relay = new TxRelay({ rpcClient: mockRpc });
      const store = new EscrowStore();
      const app = createApp({ store, txRelay: relay });

      const { xdr: validXdr } = buildSignedEscrowTx();
      const res = await request(app)
        .post('/api/v1/tx/submit')
        .send({ xdr: validXdr })
        .expect(503);

      expect(res.body.detail).not.toContain('https://secret-rpc-provider.org');
      expect(res.body.detail).toContain('[redacted-url]');
    });
  });
});

const TX_LIMIT_ENV_VARS = [
  'TX_WAIT_TIMEOUT_MS',
  'TX_POLL_INTERVAL_MS',
  'TX_MAX_CONCURRENT_WAITS',
  'TX_RETRY_AFTER_SECONDS',
] as const;

function notFoundRpc(): jest.Mocked<RpcClient> {
  const hash = 'a'.repeat(64);
  return {
    sendTransaction: jest.fn(),
    getTransaction: jest.fn().mockResolvedValue({
      status: rpc.Api.GetTransactionStatus.NOT_FOUND,
      txHash: hash,
      latestLedger: 900,
      latestLedgerCloseTime: 1700000900,
      oldestLedger: 1,
      oldestLedgerCloseTime: 1699990000,
    }),
  };
}

/**
 * `config` is parsed once when `src/config.ts` is first imported, so env-driven defaults are
 * exercised through a freshly loaded module graph (as tests/config.test.ts does).
 */
function loadTxRelayWithEnv(overrides: Record<string, string | undefined>): typeof TxRelay {
  const saved: Record<string, string | undefined> = {};
  for (const name of TX_LIMIT_ENV_VARS) {
    saved[name] = process.env[name];
    delete process.env[name];
  }
  for (const [k, v] of Object.entries(overrides)) {
    if (saved[k] === undefined) saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    let Relay!: typeof TxRelay;
    jest.isolateModules(() => {
      Relay = require('../src/tx').TxRelay;
    });
    return Relay;
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe('TxRelay long-poll limits from the environment', () => {
  afterEach(() => {
    for (const name of TX_LIMIT_ENV_VARS) delete process.env[name];
    jest.useRealTimers();
  });

  it('keeps the documented defaults when no TX_* variable is set', () => {
    const Relay = loadTxRelayWithEnv({});
    const relay = new Relay({ rpcClient: notFoundRpc() });
    expect(relay.waitTimeoutMs).toBe(20_000);
    expect(relay.pollIntervalMs).toBe(1_000);
    expect(relay.maxConcurrentWaits).toBe(25);
    expect(relay.retryAfterSeconds).toBe(5);
  });

  it('uses the TX_* variables as the defaults of a new TxRelay', () => {
    const Relay = loadTxRelayWithEnv({
      TX_WAIT_TIMEOUT_MS: '45000',
      TX_POLL_INTERVAL_MS: '250',
      TX_MAX_CONCURRENT_WAITS: '60',
      TX_RETRY_AFTER_SECONDS: '12',
    });
    const relay = new Relay({ rpcClient: notFoundRpc() });
    expect(relay.waitTimeoutMs).toBe(45_000);
    expect(relay.pollIntervalMs).toBe(250);
    expect(relay.maxConcurrentWaits).toBe(60);
    expect(relay.retryAfterSeconds).toBe(12);
  });

  it('lets explicit constructor options override the environment', () => {
    const Relay = loadTxRelayWithEnv({
      TX_WAIT_TIMEOUT_MS: '45000',
      TX_POLL_INTERVAL_MS: '250',
      TX_MAX_CONCURRENT_WAITS: '60',
      TX_RETRY_AFTER_SECONDS: '12',
    });
    const relay = new Relay({
      rpcClient: notFoundRpc(),
      waitTimeoutMs: 3_000,
      pollIntervalMs: 500,
      maxConcurrentWaits: 2,
      retryAfterSeconds: 9,
    });
    expect(relay.waitTimeoutMs).toBe(3_000);
    expect(relay.pollIntervalMs).toBe(500);
    expect(relay.maxConcurrentWaits).toBe(2);
    expect(relay.retryAfterSeconds).toBe(9);
  });

  it.each(TX_LIMIT_ENV_VARS)('fails fast when %s is not a positive integer', (name) => {
    for (const raw of ['abc', '12.5', '-5', '0', '   ']) {
      expect(() => loadTxRelayWithEnv({ [name]: raw })).toThrow(`Invalid ${name}: "${raw}"`);
    }
  });

  it.each(TX_LIMIT_ENV_VARS)('treats an empty %s as unset', (name) => {
    const Relay = loadTxRelayWithEnv({ [name]: '' });
    const relay = new Relay({ rpcClient: notFoundRpc() });
    expect(relay.waitTimeoutMs).toBe(20_000);
    expect(relay.pollIntervalMs).toBe(1_000);
    expect(relay.maxConcurrentWaits).toBe(25);
    expect(relay.retryAfterSeconds).toBe(5);
  });

  it('rejects a poll interval larger than the wait timeout from the environment', () => {
    const Relay = loadTxRelayWithEnv({ TX_WAIT_TIMEOUT_MS: '1000', TX_POLL_INTERVAL_MS: '2000' });
    expect(() => new Relay({ rpcClient: notFoundRpc() })).toThrow(
      'Invalid TxRelay poll interval 2000ms: it must not exceed the wait timeout 1000ms',
    );
  });

  it('rejects a poll interval larger than the wait timeout passed to the constructor', () => {
    expect(() => new TxRelay({ rpcClient: notFoundRpc(), waitTimeoutMs: 1_000, pollIntervalMs: 2_000 })).toThrow(
      /must not exceed the wait timeout/,
    );
    // Equal values are still a useful single-poll configuration.
    expect(() => new TxRelay({ rpcClient: notFoundRpc(), waitTimeoutMs: 2_000, pollIntervalMs: 2_000 })).not.toThrow();
  });

  it.each(['0', '-1', '1.5', Number.NaN])(
    'rejects the invalid relay limit %s',
    (raw) => {
      const value = Number(raw);
      expect(() => new TxRelay({ rpcClient: notFoundRpc(), waitTimeoutMs: value })).toThrow(
        'Invalid TxRelay waitTimeoutMs',
      );
      expect(() => new TxRelay({ rpcClient: notFoundRpc(), pollIntervalMs: value })).toThrow(
        'Invalid TxRelay pollIntervalMs',
      );
      expect(() => new TxRelay({ rpcClient: notFoundRpc(), maxConcurrentWaits: value })).toThrow(
        'Invalid TxRelay maxConcurrentWaits',
      );
      expect(() => new TxRelay({ rpcClient: notFoundRpc(), retryAfterSeconds: value })).toThrow(
        'Invalid TxRelay retryAfterSeconds',
      );
    },
  );

  it('long-polls for TX_WAIT_TIMEOUT_MS at TX_POLL_INTERVAL_MS cadence', async () => {
    jest.useFakeTimers();
    const Relay = loadTxRelayWithEnv({ TX_WAIT_TIMEOUT_MS: '5000', TX_POLL_INTERVAL_MS: '1000' });
    const mockRpc = notFoundRpc();
    const relay = new Relay({ rpcClient: mockRpc });

    const pending = relay.getStatusWithWait('a'.repeat(64), () => false);
    await jest.advanceTimersByTimeAsync(5_000);
    const result = await pending;

    expect(result.status).toBe('PENDING');
    // Initial read plus one poll per second for 5s.
    expect(mockRpc.getTransaction).toHaveBeenCalledTimes(6);
  });

  it('stops accepting waits once TX_MAX_CONCURRENT_WAITS is reached', async () => {
    const Relay = loadTxRelayWithEnv({ TX_MAX_CONCURRENT_WAITS: '1' });
    const mockRpc = notFoundRpc();
    const relay = new Relay({ rpcClient: mockRpc, waitTimeoutMs: 400, pollIntervalMs: 50 });

    const first = relay.getStatusWithWait('a'.repeat(64), () => false);
    // The first wait is in flight as soon as it has polled once.
    await new Promise((resolve) => setImmediate(resolve));
    await expect(relay.getStatusWithWait('b'.repeat(64), () => false)).rejects.toMatchObject({
      status: 503,
      code: 'too_many_waits',
    });

    const result = await first;
    expect(result.status).toBe('PENDING');
    // A finished wait frees the slot again.
    await expect(relay.getStatusWithWait('c'.repeat(64), () => false)).resolves.toMatchObject({
      status: 'PENDING',
    });
  });

  it('serves TX_RETRY_AFTER_SECONDS through HTTP for a relay built by createApp', async () => {
    const saved = {
      txRetryAfterSeconds: config.txRetryAfterSeconds,
      txWaitTimeoutMs: config.txWaitTimeoutMs,
      txPollIntervalMs: config.txPollIntervalMs,
      txMaxConcurrentWaits: config.txMaxConcurrentWaits,
    };
    Object.assign(config, {
      txRetryAfterSeconds: 13,
      txWaitTimeoutMs: 20_000,
      txPollIntervalMs: 1_000,
      txMaxConcurrentWaits: 25,
    });
    try {
      const mockRpc: RpcClient = {
        sendTransaction: jest.fn(),
        getTransaction: jest.fn().mockRejectedValue(new Error('connect ECONNREFUSED 203.0.113.9:443')),
      };
      const relay = new TxRelay({ rpcClient: mockRpc });
      expect(relay.retryAfterSeconds).toBe(13);
      const app = createApp(new EscrowStore(), relay);

      const res = await request(app).get(`/api/v1/tx/${'f'.repeat(64)}`).expect(503);
      expect(res.headers['retry-after']).toBe('13');
      expect(res.body.error).toBe('chain_unavailable');
    } finally {
      Object.assign(config, saved);
    }
  });
});
