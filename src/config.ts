const DEFAULT_BODY_LIMIT = '100kb';

import { StrKey } from '@stellar/stellar-sdk';

function resolveBodyLimit(raw: string | undefined): string {
  const value = (raw ?? '').trim() || DEFAULT_BODY_LIMIT;
  // A bare integer means bytes; decimals need a unit. This matches how the `bytes` package parses limits.
  if (!/^(\d+|\d+(\.\d+)?\s*(b|kb|mb|gb|tb|pb))$/i.test(value)) {
    throw new Error(`Invalid BODY_LIMIT "${value}". Use a size such as 100kb or 1mb.`);
  }
  return value;
}
/** Stellar network passphrases by STELLAR_NETWORK name. */
export const NETWORK_PASSPHRASES: Record<string, string> = {
  testnet: 'Test SDF Network ; September 2015',
  mainnet: 'Public Global Stellar Network ; September 2015',
  public: 'Public Global Stellar Network ; September 2015',
  futurenet: 'Test SDF Future Network ; October 2022',
  local: 'Local Stellar Network ; September 2015',
};

export interface EnvIntOptions {
  default: number;
  min?: number;
  max?: number;
  allowZero?: boolean;
}

/** Parse and validate an integer environment variable, failing fast on invalid values. */
export function envInt(name: string, opts: EnvIntOptions): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return opts.default;
  const trimmed = raw.trim();
  if (trimmed === '' || !/^-?\d+$/.test(trimmed)) {
    throw new Error(`Invalid ${name}: "${raw}"`);
  }
  const value = Number(trimmed);
  const min = opts.min ?? (opts.allowZero ? 0 : 1);
  if (!Number.isSafeInteger(value) || value < min || (opts.max !== undefined && value > opts.max)) {
    throw new Error(`Invalid ${name}: "${raw}"`);
  }
  return value;
}

export function parseNonNegativeInt(name: string, raw: string | undefined, fallback: number): number;
export function parseNonNegativeInt(name: string, raw: string | undefined, fallback?: number): number | undefined;
export function parseNonNegativeInt(name: string, raw: string | undefined, fallback?: number): number | undefined {
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0 || raw.trim() === '') {
    throw new Error(`Invalid ${name}: "${raw}". Must be a non-negative integer.`);
  }
  return value;
}

export function nonNegativeIntEnv(name: string, fallback: number): number;
export function nonNegativeIntEnv(name: string, fallback?: number): number | undefined;
export function nonNegativeIntEnv(name: string, fallback?: number): number | undefined {
  return parseNonNegativeInt(name, process.env[name], fallback);
}


export const config = {
  get network(): string {
    return process.env.STELLAR_NETWORK || 'testnet';
  },
  set network(value: string) {
    process.env.STELLAR_NETWORK = value;
  },
  get networkPassphrase(): string {
    if (process.env.STELLAR_NETWORK_PASSPHRASE) {
      return process.env.STELLAR_NETWORK_PASSPHRASE;
    }
    const net = (process.env.STELLAR_NETWORK || 'testnet').toLowerCase();
    if (!NETWORK_PASSPHRASES[net]) {
      const validNames = Object.keys(NETWORK_PASSPHRASES).sort().join(', ');
      throw new Error(
        `Invalid STELLAR_NETWORK: "${net}". Must be one of: ${validNames}. Set STELLAR_NETWORK_PASSPHRASE to use a custom passphrase.`,
      );
    }
    return NETWORK_PASSPHRASES[net];
  },
  set networkPassphrase(value: string) {
    process.env.STELLAR_NETWORK_PASSPHRASE = value;
  },
  contractId:
    (() => {
      const raw = process.env.ESCROW_CONTRACT_ID || 'CCZMIVUBMG5SBC47SDTC32RWLBJ2HW2DCFVWJEOKCH2IFJBZGBKTXK5W';
      if (StrKey.isValidContract(raw)) return raw;
      throw new Error(
        `Invalid ESCROW_CONTRACT_ID: "${raw}". Must be a valid Stellar contract ID (starts with CC).`,
      );
    })(),
  rpcUrl: process.env.STELLAR_RPC_URL || 'https://soroban-testnet.stellar.org',
  txTimeoutSeconds: envInt('TX_TIMEOUT_SECONDS', { default: 300 }),
  frontendUrl: process.env.FRONTEND_URL || 'https://talenttrust-frontend.vercel.app',
  /** Wallet access-token lifetime in seconds (default 1 hour; max 1 year). */
  walletTokenTtlSeconds: envInt('WALLET_TOKEN_TTL_SECONDS', { default: 3600, max: 31_536_000 }),
  /** Opaque wallet refresh-token lifetime in seconds (default 7 days; max 1 year). */
  walletRefreshTtlSeconds: envInt('WALLET_REFRESH_TTL_SECONDS', { default: 604800, max: 31_536_000 }),
  disputeSlaHours: envInt('DISPUTE_SLA_HOURS', { default: 72 }),
  version: '1.0.0',
  /** Per-call Soroban RPC timeout. */
  rpcTimeoutMs: envInt('RPC_TIMEOUT_MS', { default: 4000 }),
  /** How long a successful /api/v1/chain on-chain snapshot stays cached. */
  chainStatusTtlMs: envInt('CHAIN_STATUS_TTL_MS', { default: 15000 }),
  /** Minimum interval between cache-bypassing ?refresh=true fetches. */
  chainRefreshMinIntervalMs: envInt('CHAIN_REFRESH_MIN_INTERVAL_MS', { default: 5000 }),
  /** Cache TTL for /api/v1/chain/contracts and /api/v1/chain/reputation read-through endpoints (0 = disabled). */
  chainReadTtlMs: envInt('CHAIN_READ_TTL_MS', { default: 5000, allowZero: true }),
  /** Bayesian prior weight C for freelancer reputation ranking (0 = unweighted average). */
  reputationPriorWeight: envInt('REPUTATION_PRIOR_WEIGHT', { default: 5, allowZero: true }),
  requireIfMatch: process.env.REQUIRE_IF_MATCH === 'true',
  apiPaused: process.env.API_PAUSED === 'true',
  pauseCheckTtlMs: envInt('PAUSE_CHECK_TTL_MS', { default: 10000 }),
  pauseFailMode: (process.env.PAUSE_FAIL_MODE === 'closed' ? 'closed' : 'open') as 'open' | 'closed',
  /** Set PAUSE_CHECK_CHAIN=false to skip the on-chain is_paused probe (tests, offline dev). */
  pauseCheckChain: process.env.PAUSE_CHECK_CHAIN !== 'false',
  bodyLimit: resolveBodyLimit(process.env.BODY_LIMIT),
  /** Extra comma-separated CORS origins (added to FRONTEND_URL and local dev origins). */
  corsOrigins: process.env.CORS_ORIGINS || '',
  /** Poll interval for the long-running server's event indexer (0 = disabled; serverless uses the cron). */
  indexerIntervalMs: nonNegativeIntEnv('INDEXER_INTERVAL_MS', 0),
  /** RPC ledger-retention window used to derive the first event indexer start ledger. */
  get indexerRetentionLedgers(): number {
    return envInt('INDEXER_RETENTION_LEDGERS', { default: 17280 });
  },
  /** Retry interval for background webhook delivery runner (0 = disabled; serverless uses the cron). */
  webhookRetryIntervalMs: nonNegativeIntEnv('WEBHOOK_RETRY_INTERVAL_MS', 0),
  /** Consecutive finally-failed deliveries before disabling a webhook subscription (0 = never). */
  webhookDisableAfterFailures: nonNegativeIntEnv('WEBHOOK_DISABLE_AFTER_FAILURES', 20),
  /** Retention window for in-memory idempotency responses. */
  idempotencyTtlMs: envInt('IDEMPOTENCY_TTL_MS', { default: 24 * 60 * 60 * 1000 }),
  /** Maximum in-memory idempotency responses retained. */
  idempotencyMaxEntries: envInt('IDEMPOTENCY_MAX_ENTRIES', { default: 10_000 }),
  /** Per-check timeout for /health/ready. */
  healthCheckTimeoutMs: envInt('HEALTH_CHECK_TIMEOUT_MS', { default: 2000 }),
  /** How long /health/ready reuses the last result (single-flight in between). */
  healthCacheMs: envInt('HEALTH_CACHE_MS', { default: 10000 }),
  /** Max relayed transactions remembered for GET /api/v1/tx. */
  txCacheMax: envInt('TX_CACHE_MAX', { default: 200 }),
  /** Long-poll ceiling for GET /api/v1/tx/:hash?wait=true (ms). */
  txWaitTimeoutMs: envInt('TX_WAIT_TIMEOUT_MS', { default: 20_000 }),
  /** Interval between RPC status polls during a long-poll wait (ms). */
  txPollIntervalMs: envInt('TX_POLL_INTERVAL_MS', { default: 1_000 }),
  /** Maximum number of concurrent long-poll wait requests. */
  txMaxConcurrentWaits: envInt('TX_MAX_CONCURRENT_WAITS', { default: 25 }),
  /** Retry-After seconds advertised on TRY_AGAIN_LATER / chain-unavailable responses. */
  txRetryAfterSeconds: envInt('TX_RETRY_AFTER_SECONDS', { default: 5 }),
  /** Maximum audit entries retained in memory before oldest entries are evicted. */
  auditMaxEntries: envInt('AUDIT_MAX_ENTRIES', { default: 100_000 }),
  /** Maximum indexed events retained in memory before oldest events are evicted. */
  indexerMaxEvents: envInt('INDEXER_MAX_EVENTS', { default: 10_000 }),
};

/** Map a STELLAR_NETWORK value to its stellar.expert explorer segment (null when unsupported). */
export function explorerNetworkSegment(network: string = config.network): string | null {
  switch (network.toLowerCase()) {
    case 'testnet':
      return 'testnet';
    case 'mainnet':
    case 'public':
      return 'public';
    case 'futurenet':
      return 'futurenet';
    default:
      return null;
  }
}

export const explorerUrl = (id: string = config.contractId): string | null => {
  const segment = explorerNetworkSegment();
  if (!segment) return null;
  return `https://stellar.expert/explorer/${segment}/contract/${id}`;
};
