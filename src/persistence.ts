import fs from 'fs';
import path from 'path';
import { randomBytes } from 'crypto';
import { createLogger, type Logger } from './logger';
import { AuditStore, type AuditSnapshot } from './audit';
import type { EventStore, EventStoreState } from './indexer/types';
import {
  EscrowStore,
  LIST_STATUSES,
  type ChainInfo,
  type ContractRevision,
  type ContractStatus,
  type Dispute,
  type InternalContract,
  type InternalTemplate,
  type ReputationRecord,
  type Review,
  type TemplateMode,
} from './store';
import {
  WebhookManager,
  type PendingWebhookDeliveryState,
  type WebhookManagerState,
  type WebhookSubscriptionFilter,
  type WebhookSubscriptionState,
} from './webhooks';

export const SNAPSHOT_SCHEMA_VERSION = 2;
export const DEFAULT_SNAPSHOT_INTERVAL_MS = 30_000;

export interface SerializedMilestone {
  index: number;
  title: string;
  amount: string;
  released: boolean;
}

export interface SerializedContract {
  id: number;
  title: string;
  client: string;
  freelancer: string;
  token: string;
  milestones: SerializedMilestone[];
  totalAmount: string;
  fundedAmount: string;
  releasedAmount: string;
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
  refundableAmount?: string;
}

export interface SerializedTemplate {
  id: number;
  owner: string;
  name: string;
  description?: string;
  mode: TemplateMode;
  milestones: Array<{ title: string; amount?: string; percentBps?: number }>;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface StoreSnapshot {
  schemaVersion: number;
  savedAt: string;
  contracts: SerializedContract[];
  templates: SerializedTemplate[];
  reputation: Record<string, ReputationRecord>;
  clientReputation: Record<string, ReputationRecord>;
  reviews: Review[];
  counters: {
    nextId: number;
    nextReviewId: number;
    nextTemplateId: number;
  };
  audit: AuditSnapshot;
  webhooks?: WebhookManagerState;
  indexer: EventStoreState;
}

export interface SnapshotPersistenceOptions {
  filePath: string;
  intervalMs?: number;
  /** Called after every failed write, in addition to the structured log line. */
  onError?: (err: unknown) => void;
  eventStore?: EventStore;
  /** Structured logger for write failures (defaults to the shared logger). */
  logger?: Pick<Logger, 'error'>;
  /** Clock for the status timestamps (tests inject one). */
  now?: () => number;
}

/** Durability signals for GET /health and the readiness `snapshot` check. */
export interface SnapshotStatus {
  /** ISO-8601 time of the last successful write, or null before the first one. */
  lastSuccessAt: string | null;
  /** ISO-8601 time of the last failed write, or null if none failed. */
  lastErrorAt: string | null;
  /** Message of the last failed write, or null. */
  lastError: string | null;
  /** Failed writes since the last success (reset to 0 by a successful write). */
  consecutiveFailures: number;
}

export interface SnapshotController {
  /** Writes a snapshot now; throws when the write fails (the failure is still recorded). */
  flush: () => void;
  stop: () => void;
  /** Last write outcome; a copy, so callers cannot mutate the controller state. */
  status: () => SnapshotStatus;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseBigIntField(value: unknown, field: string): bigint {
  if (typeof value !== 'string' || !/^-?\d+$/.test(value)) {
    throw new Error(`Corrupt snapshot: "${field}" must be a decimal integer string`);
  }
  return BigInt(value);
}

function assertPositiveInt(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new Error(`Corrupt snapshot: "${field}" must be a positive integer`);
  }
  return value;
}

export function serializeStore(store: EscrowStore, eventStore?: EventStore): StoreSnapshot {
function assertNonNegativeInt(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new Error(`Corrupt snapshot: "${field}" must be a non-negative integer`);
  }
  return value;
}

function assertNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`Corrupt snapshot: "${field}" must be a non-empty string`);
  }
  return value;
}

function parseWebhookFilter(raw: unknown, field: string): WebhookSubscriptionFilter {
  if (!isPlainObject(raw)) {
    throw new Error(`Corrupt snapshot: "${field}" must be an object`);
  }
  const filter: WebhookSubscriptionFilter = {};
  for (const key of Object.keys(raw)) {
    if (key !== 'parties' && key !== 'contractIds' && key !== 'escrowId') {
      throw new Error(`Corrupt snapshot: "${field}" contains unknown key "${key}"`);
    }
  }
  if (raw.parties !== undefined) {
    if (!Array.isArray(raw.parties) || raw.parties.some((p) => typeof p !== 'string' || p.length === 0)) {
      throw new Error(`Corrupt snapshot: "${field}.parties" must be an array of non-empty strings`);
    }
    filter.parties = [...raw.parties];
  }
  if (raw.contractIds !== undefined) {
    if (
      !Array.isArray(raw.contractIds) ||
      raw.contractIds.some((id) => typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1)
    ) {
      throw new Error(`Corrupt snapshot: "${field}.contractIds" must be an array of positive integers`);
    }
    filter.contractIds = [...raw.contractIds];
  }
  if (raw.escrowId !== undefined) {
    if (!Array.isArray(raw.escrowId) || raw.escrowId.some((id) => typeof id !== 'string' || id.length === 0)) {
      throw new Error(`Corrupt snapshot: "${field}.escrowId" must be an array of non-empty strings`);
    }
    filter.escrowId = [...raw.escrowId];
  }
  return filter;
}

function parseWebhooksSection(raw: unknown): WebhookManagerState {
  if (!isPlainObject(raw)) {
    throw new Error('Corrupt snapshot: "webhooks" must be an object');
  }
  if (!Array.isArray(raw.subscriptions)) {
    throw new Error('Corrupt snapshot: "webhooks.subscriptions" must be an array');
  }
  if (!Array.isArray(raw.pendingDeliveries)) {
    throw new Error('Corrupt snapshot: "webhooks.pendingDeliveries" must be an array');
  }

  const subscriptions: WebhookSubscriptionState[] = raw.subscriptions.map((item, idx) => {
    const prefix = `webhooks.subscriptions[${idx}]`;
    if (!isPlainObject(item)) {
      throw new Error(`Corrupt snapshot: ${prefix} must be an object`);
    }
    if (!Array.isArray(item.events) || item.events.length === 0 || item.events.some((e) => typeof e !== 'string' || e.length === 0)) {
      throw new Error(`Corrupt snapshot: "${prefix}.events" must be a non-empty array of strings`);
    }
    if (typeof item.active !== 'boolean') {
      throw new Error(`Corrupt snapshot: "${prefix}.active" must be a boolean`);
    }
    if (item.previousSecret !== undefined && (typeof item.previousSecret !== 'string' || item.previousSecret.length === 0)) {
      throw new Error(`Corrupt snapshot: "${prefix}.previousSecret" must be a non-empty string`);
    }
    if (item.previousExpiresAt !== undefined && (typeof item.previousExpiresAt !== 'string' || item.previousExpiresAt.length === 0)) {
      throw new Error(`Corrupt snapshot: "${prefix}.previousExpiresAt" must be a non-empty string`);
    }

    return {
      id: assertNonEmptyString(item.id, `${prefix}.id`),
      url: assertNonEmptyString(item.url, `${prefix}.url`),
      events: [...item.events],
      ...(item.filter !== undefined ? { filter: parseWebhookFilter(item.filter, `${prefix}.filter`) } : {}),
      active: item.active,
      secret: assertNonEmptyString(item.secret, `${prefix}.secret`),
      ...(item.previousSecret !== undefined ? { previousSecret: item.previousSecret } : {}),
      ...(item.previousExpiresAt !== undefined ? { previousExpiresAt: item.previousExpiresAt } : {}),
      createdAt: assertNonEmptyString(item.createdAt, `${prefix}.createdAt`),
      updatedAt: assertNonEmptyString(item.updatedAt, `${prefix}.updatedAt`),
    };
  });

  const pendingDeliveries: PendingWebhookDeliveryState[] = raw.pendingDeliveries.map((item, idx) => {
    const prefix = `webhooks.pendingDeliveries[${idx}]`;
    if (!isPlainObject(item)) {
      throw new Error(`Corrupt snapshot: ${prefix} must be an object`);
    }
    if (item.status !== 'pending') {
      throw new Error(`Corrupt snapshot: "${prefix}.status" must be "pending"`);
    }
    if (item.nextAttemptAt !== null && (typeof item.nextAttemptAt !== 'string' || item.nextAttemptAt.length === 0)) {
      throw new Error(`Corrupt snapshot: "${prefix}.nextAttemptAt" must be null or a non-empty string`);
    }
    if (item.statusCode !== undefined && (typeof item.statusCode !== 'number' || !Number.isInteger(item.statusCode))) {
      throw new Error(`Corrupt snapshot: "${prefix}.statusCode" must be an integer`);
    }
    if (item.lastError !== undefined && typeof item.lastError !== 'string') {
      throw new Error(`Corrupt snapshot: "${prefix}.lastError" must be a string`);
    }
    if (item.redeliveryOf !== undefined && (typeof item.redeliveryOf !== 'string' || item.redeliveryOf.length === 0)) {
      throw new Error(`Corrupt snapshot: "${prefix}.redeliveryOf" must be a non-empty string`);
    }
    if (item.previousSecret !== undefined && (typeof item.previousSecret !== 'string' || item.previousSecret.length === 0)) {
      throw new Error(`Corrupt snapshot: "${prefix}.previousSecret" must be a non-empty string`);
    }
    if (item.previousExpiresAt !== undefined && (typeof item.previousExpiresAt !== 'string' || item.previousExpiresAt.length === 0)) {
      throw new Error(`Corrupt snapshot: "${prefix}.previousExpiresAt" must be a non-empty string`);
    }
    const payload = assertNonEmptyString(item.payload, `${prefix}.payload`);
    let parsedPayload: unknown;
    try {
      parsedPayload = JSON.parse(payload);
    } catch {
      throw new Error(`Corrupt snapshot: "${prefix}.payload" must be valid JSON`);
    }
    if (!isPlainObject(parsedPayload)) {
      throw new Error(`Corrupt snapshot: "${prefix}.payload" must encode a JSON object`);
    }

    return {
      id: assertNonEmptyString(item.id, `${prefix}.id`),
      subscriptionId: assertNonEmptyString(item.subscriptionId, `${prefix}.subscriptionId`),
      eventId: assertNonEmptyString(item.eventId, `${prefix}.eventId`),
      eventType: assertNonEmptyString(item.eventType, `${prefix}.eventType`),
      status: 'pending',
      attempts: assertNonNegativeInt(item.attempts, `${prefix}.attempts`),
      ...(item.statusCode !== undefined ? { statusCode: item.statusCode } : {}),
      ...(item.lastError !== undefined ? { lastError: item.lastError } : {}),
      ...(item.redeliveryOf !== undefined ? { redeliveryOf: item.redeliveryOf } : {}),
      nextAttemptAt: item.nextAttemptAt,
      createdAt: assertNonEmptyString(item.createdAt, `${prefix}.createdAt`),
      updatedAt: assertNonEmptyString(item.updatedAt, `${prefix}.updatedAt`),
      url: assertNonEmptyString(item.url, `${prefix}.url`),
      secret: assertNonEmptyString(item.secret, `${prefix}.secret`),
      ...(item.previousSecret !== undefined ? { previousSecret: item.previousSecret } : {}),
      ...(item.previousExpiresAt !== undefined ? { previousExpiresAt: item.previousExpiresAt } : {}),
      payload,
    };
  });

  return { subscriptions, pendingDeliveries };
}

export function serializeStore(store: EscrowStore, webhooks?: WebhookManager): StoreSnapshot {
  const state = store.exportState();
  const indexerState = eventStore ? eventStore.exportState() : { cursor: null, events: [] };

  const contracts: SerializedContract[] = state.contracts.map((c) => ({
    id: c.id,
    title: c.title,
    client: c.client,
    freelancer: c.freelancer,
    token: c.token,
    milestones: c.milestones.map((m) => ({
      index: m.index,
      title: m.title,
      amount: m.amount.toString(),
      released: m.released,
    })),
    totalAmount: c.totalAmount.toString(),
    fundedAmount: c.fundedAmount.toString(),
    releasedAmount: c.releasedAmount.toString(),
    status: c.status,
    reputationIssued: c.reputationIssued,
    ...(c.dispute !== undefined ? { dispute: structuredClone(c.dispute) } : {}),
    ...(c.chain !== undefined ? { chain: structuredClone(c.chain) } : {}),
    revision: c.revision,
    revisions: structuredClone(c.revisions),
    version: c.version,
    ...(c.templateId !== undefined ? { templateId: c.templateId } : {}),
    ...(c.templateVersion !== undefined ? { templateVersion: c.templateVersion } : {}),
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
    fundingDeadline: c.fundingDeadline,
    ...(c.expiredAt !== undefined ? { expiredAt: c.expiredAt } : {}),
    ...(c.refundableAmount !== undefined ? { refundableAmount: c.refundableAmount.toString() } : {}),
  }));

  const templates: SerializedTemplate[] = state.templates.map((t) => ({
    id: t.id,
    owner: t.owner,
    name: t.name,
    ...(t.description !== undefined ? { description: t.description } : {}),
    mode: t.mode,
    milestones: t.milestones.map((m) => ({
      title: m.title,
      ...(m.amount !== undefined ? { amount: m.amount.toString() } : {}),
      ...(m.percentBps !== undefined ? { percentBps: m.percentBps } : {}),
    })),
    version: t.version,
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
  }));

  return {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    savedAt: new Date().toISOString(),
    contracts,
    templates,
    reputation: structuredClone(state.reputation),
    clientReputation: structuredClone(state.clientReputation),
    reviews: structuredClone(state.reviews),
    counters: {
      nextId: state.nextId,
      nextReviewId: state.nextReviewId,
      nextTemplateId: state.nextTemplateId,
    },
    audit: structuredClone(state.audit),
    webhooks: webhooks ? webhooks.exportState() : { subscriptions: [], pendingDeliveries: [] },
    indexer: {
      cursor: indexerState.cursor,
      events: structuredClone(indexerState.events),
    },
  };
}

export function restoreStore(store: EscrowStore, snapshot: unknown, eventStore?: EventStore): void {
export function restoreStore(store: EscrowStore, snapshot: unknown, webhooks?: WebhookManager): void {
  if (!isPlainObject(snapshot)) {
    throw new Error('Corrupt snapshot: root value must be a JSON object');
  }

  const version = snapshot.schemaVersion;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    throw new Error(`Corrupt snapshot: invalid schemaVersion (${String(version)})`);
  }
  if (version > SNAPSHOT_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported snapshot schemaVersion ${version} (this build supports up to ${SNAPSHOT_SCHEMA_VERSION})`,
    );
  }

  let indexerState: EventStoreState | undefined;
  if (snapshot.indexer !== undefined) {
    const rawIndexer = snapshot.indexer;
    if (!isPlainObject(rawIndexer)) {
      throw new Error('Corrupt snapshot: "indexer" must be an object');
    }
    const rawCursor = rawIndexer.cursor;
    if (rawCursor !== null && typeof rawCursor !== 'string') {
      throw new Error('Corrupt snapshot: "indexer.cursor" must be a string or null');
    }
    if (!Array.isArray(rawIndexer.events)) {
      throw new Error('Corrupt snapshot: "indexer.events" must be an array');
    }
    indexerState = {
      cursor: rawCursor,
      events: structuredClone(rawIndexer.events) as EventStoreState['events'],
    };
  }

  if (!Array.isArray(snapshot.contracts)) {
    throw new Error('Corrupt snapshot: "contracts" must be an array');
  }
  if (!Array.isArray(snapshot.templates)) {
    throw new Error('Corrupt snapshot: "templates" must be an array');
  }
  if (!isPlainObject(snapshot.reputation)) {
    throw new Error('Corrupt snapshot: "reputation" must be an object');
  }
  if (!isPlainObject(snapshot.clientReputation)) {
    throw new Error('Corrupt snapshot: "clientReputation" must be an object');
  }
  if (!Array.isArray(snapshot.reviews)) {
    throw new Error('Corrupt snapshot: "reviews" must be an array');
  }
  if (!isPlainObject(snapshot.counters)) {
    throw new Error('Corrupt snapshot: "counters" must be an object');
  }
  if (!isPlainObject(snapshot.audit)) {
    throw new Error('Corrupt snapshot: "audit" must be an object');
  }

  const nextId = assertPositiveInt(snapshot.counters.nextId, 'counters.nextId');
  const nextReviewId = assertPositiveInt(snapshot.counters.nextReviewId, 'counters.nextReviewId');
  const nextTemplateId = assertPositiveInt(snapshot.counters.nextTemplateId, 'counters.nextTemplateId');

  const contracts: InternalContract[] = snapshot.contracts.map((raw, idx) => {
    if (!isPlainObject(raw)) {
      throw new Error(`Corrupt snapshot: contracts[${idx}] must be an object`);
    }
    if (!Array.isArray(raw.milestones)) {
      throw new Error(`Corrupt snapshot: contracts[${idx}].milestones must be an array`);
    }
    if (!Array.isArray(raw.revisions)) {
      throw new Error(`Corrupt snapshot: contracts[${idx}].revisions must be an array`);
    }
    const milestones = raw.milestones.map((m, mIdx) => {
      if (!isPlainObject(m)) {
        throw new Error(`Corrupt snapshot: contracts[${idx}].milestones[${mIdx}] must be an object`);
      }
      return {
        index: Number(m.index),
        title: String(m.title),
        amount: parseBigIntField(m.amount, `contracts[${idx}].milestones[${mIdx}].amount`),
        released: Boolean(m.released),
      };
    });

    if (!LIST_STATUSES.includes(raw.status as ContractStatus)) {
      throw new Error(`Corrupt snapshot: contracts[${idx}].status has unknown value "${String(raw.status)}"`);
    }
    return {
      id: assertPositiveInt(raw.id, `contracts[${idx}].id`),
      title: String(raw.title),
      client: String(raw.client),
      freelancer: String(raw.freelancer),
      token: String(raw.token),
      milestones,
      totalAmount: parseBigIntField(raw.totalAmount, `contracts[${idx}].totalAmount`),
      fundedAmount: parseBigIntField(raw.fundedAmount, `contracts[${idx}].fundedAmount`),
      releasedAmount: parseBigIntField(raw.releasedAmount, `contracts[${idx}].releasedAmount`),
      status: raw.status as ContractStatus,
      reputationIssued: Boolean(raw.reputationIssued),
      ...(raw.dispute !== undefined ? { dispute: structuredClone(raw.dispute as Dispute) } : {}),
      ...(raw.chain !== undefined ? { chain: structuredClone(raw.chain as ChainInfo) } : {}),
      revision: Number(raw.revision),
      revisions: structuredClone(raw.revisions as ContractRevision[]),
      version: Number(raw.version),
      ...(raw.templateId !== undefined ? { templateId: Number(raw.templateId) } : {}),
      ...(raw.templateVersion !== undefined ? { templateVersion: Number(raw.templateVersion) } : {}),
      createdAt: String(raw.createdAt),
      updatedAt: String(raw.updatedAt),
      fundingDeadline: String(raw.fundingDeadline),
      ...(raw.expiredAt !== undefined ? { expiredAt: String(raw.expiredAt) } : {}),
      ...(raw.refundableAmount !== undefined
        ? { refundableAmount: parseBigIntField(raw.refundableAmount, `contracts[${idx}].refundableAmount`) }
        : {}),
    };
  });

  const templates: InternalTemplate[] = snapshot.templates.map((raw, idx) => {
    if (!isPlainObject(raw)) {
      throw new Error(`Corrupt snapshot: templates[${idx}] must be an object`);
    }
    if (!Array.isArray(raw.milestones)) {
      throw new Error(`Corrupt snapshot: templates[${idx}].milestones must be an array`);
    }
    const milestones = raw.milestones.map((m, mIdx) => {
      if (!isPlainObject(m)) {
        throw new Error(`Corrupt snapshot: templates[${idx}].milestones[${mIdx}] must be an object`);
      }
      return {
        title: String(m.title),
        ...(m.amount !== undefined
          ? { amount: parseBigIntField(m.amount, `templates[${idx}].milestones[${mIdx}].amount`) }
          : {}),
        ...(m.percentBps !== undefined ? { percentBps: Number(m.percentBps) } : {}),
      };
    });

    if (raw.mode !== 'fixed' && raw.mode !== 'percent') {
      throw new Error(`Corrupt snapshot: templates[${idx}].mode has unknown value "${String(raw.mode)}"`);
    }
    return {
      id: assertPositiveInt(raw.id, `templates[${idx}].id`),
      owner: String(raw.owner),
      name: String(raw.name),
      ...(raw.description !== undefined ? { description: String(raw.description) } : {}),
      mode: raw.mode as TemplateMode,
      milestones,
      version: Number(raw.version),
      createdAt: String(raw.createdAt),
      updatedAt: String(raw.updatedAt),
    };
  });

  // Reject duplicate contract ids.
  const contractIdsSeen = new Set<number>();
  for (const c of contracts) {
    if (contractIdsSeen.has(c.id)) {
      throw new Error(`Corrupt snapshot: duplicate contract id ${c.id}`);
    }
    contractIdsSeen.add(c.id);
  }

  // Reject duplicate template ids.
  const templateIdsSeen = new Set<number>();
  for (const t of templates) {
    if (templateIdsSeen.has(t.id)) {
      throw new Error(`Corrupt snapshot: duplicate template id ${t.id}`);
    }
    templateIdsSeen.add(t.id);
  }

  // counters.nextId must be greater than every contract id.
  const maxContractId = contracts.reduce((m, c) => Math.max(m, c.id), 0);
  if (nextId <= maxContractId) {
    throw new Error(
      `Corrupt snapshot: counters.nextId (${nextId}) must be greater than every contract id (max ${maxContractId})`,
    );
  }

  // counters.nextReviewId must be greater than every review id.
  const rawReviews = snapshot.reviews as Array<{ id?: unknown }>;
  const maxReviewId = rawReviews.reduce((m, r) => Math.max(m, typeof r?.id === 'number' ? r.id : 0), 0);
  if (nextReviewId <= maxReviewId) {
    throw new Error(
      `Corrupt snapshot: counters.nextReviewId (${nextReviewId}) must be greater than every review id (max ${maxReviewId})`,
    );
  }

  // counters.nextTemplateId must be greater than every template id.
  const maxTemplateId = templates.reduce((m, t) => Math.max(m, t.id), 0);
  if (nextTemplateId <= maxTemplateId) {
    throw new Error(
      `Corrupt snapshot: counters.nextTemplateId (${nextTemplateId}) must be greater than every template id (max ${maxTemplateId})`,
    );
  }

  const rawAudit = snapshot.audit;
  if (
    !Array.isArray(rawAudit.entries) ||
    typeof rawAudit.prevHash !== 'string' ||
    (rawAudit.truncatedBeforeSeq !== null &&
      (typeof rawAudit.truncatedBeforeSeq !== 'number' || !Number.isInteger(rawAudit.truncatedBeforeSeq)))
  ) {
    throw new Error('Corrupt snapshot: invalid "audit" structure');
  }
  const auditSnapshot: AuditSnapshot = {
    entries: structuredClone(rawAudit.entries),
    nextSeq: assertPositiveInt(rawAudit.nextSeq, 'audit.nextSeq'),
    prevHash: rawAudit.prevHash,
    truncatedBeforeSeq: rawAudit.truncatedBeforeSeq,
  };

  // Validate audit hash chain before mutating the target store.
  const auditVerifier = new AuditStore(store.audit.getMaxEntries());
  auditVerifier.loadSnapshot(auditSnapshot);
  const verification = auditVerifier.verify();
  if (!verification.valid) {
    throw new Error(
      `Corrupt snapshot: audit hash chain verification failed at seq ${verification.brokenAt ?? 'unknown'}`,
    );
  }

  // Validate webhooks section (required for v2+, optional/empty for v1).
  let webhookState: WebhookManagerState = { subscriptions: [], pendingDeliveries: [] };
  if (version >= 2 || snapshot.webhooks !== undefined) {
    webhookState = parseWebhooksSection(snapshot.webhooks);
  }

  if (eventStore && indexerState) {
    try {
      eventStore.importState(indexerState);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`Corrupt snapshot: invalid "indexer" section (${detail})`);
    }
  }

  store.importState({
    contracts,
    templates,
    reputation: structuredClone(snapshot.reputation as Record<string, ReputationRecord>),
    clientReputation: structuredClone(snapshot.clientReputation as Record<string, ReputationRecord>),
    reviews: structuredClone(snapshot.reviews as Review[]),
    nextId,
    nextReviewId,
    nextTemplateId,
    audit: auditSnapshot,
  });

  if (webhooks) {
    webhooks.importState(webhookState);
  }
}

export function writeSnapshotAtomic(filePath: string, store: EscrowStore, eventStore?: EventStore): void {
export function writeSnapshotAtomic(filePath: string, store: EscrowStore, webhooks?: WebhookManager): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
  );
  let fd: number | undefined;
  const payload = JSON.stringify(serializeStore(store, eventStore));
  const payload = JSON.stringify(serializeStore(store, webhooks));
  try {
    fd = fs.openSync(tmpPath, 'wx');
    fs.writeFileSync(fd, payload, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
    try {
      fs.chmodSync(tmpPath, 0o600);
    } catch {
      // ignore chmod errors on filesystems that do not support POSIX modes
    }
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Preserve the original write/sync/close error.
      }
    }
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }

  // Persist the renamed directory entry where supported. Some platforms
  // (notably Windows) cannot open or fsync directories.
  let dirFd: number | undefined;
  try {
    dirFd = fs.openSync(dir, 'r');
    fs.fsyncSync(dirFd);
  } catch {
    // Best effort: the snapshot file itself was already flushed and renamed.
  } finally {
    if (dirFd !== undefined) {
      try {
        fs.closeSync(dirFd);
      } catch {
        // Directory durability is best effort, including descriptor cleanup.
      }
    }
  }
}

export function loadSnapshotFile(filePath: string, store: EscrowStore, eventStore?: EventStore): boolean {
export function loadSnapshotFile(filePath: string, store: EscrowStore, webhooks?: WebhookManager): boolean {
  if (!fs.existsSync(filePath)) {
    return false;
  }
  const raw = fs.readFileSync(filePath, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Corrupt snapshot file "${filePath}": invalid JSON (${detail})`);
  }
  restoreStore(store, parsed, eventStore);
  restoreStore(store, parsed, webhooks);
  return true;
}

export function parseSnapshotIntervalMs(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_SNAPSHOT_INTERVAL_MS;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`Invalid STORE_SNAPSHOT_INTERVAL_MS: "${raw}". Must be a positive integer.`);
  }
  return value;
}

export function startSnapshotPersistence(
  store: EscrowStore,
  options: SnapshotPersistenceOptions,
  webhooks?: WebhookManager,
): SnapshotController {
  const intervalMs = options.intervalMs ?? DEFAULT_SNAPSHOT_INTERVAL_MS;
  const now = options.now ?? Date.now;
  const logger = options.logger ?? createLogger();
  const status: SnapshotStatus = {
    lastSuccessAt: null,
    lastErrorAt: null,
    lastError: null,
    consecutiveFailures: 0,
  };
  const onError =
    options.onError ??
    ((err: unknown) => {
      // Structured log line instead of console.error, so writes show up in the log pipeline.
      logger.error('snapshot write failed', {
        error: err instanceof Error ? err.message : String(err),
        consecutiveFailures: status.consecutiveFailures,
      });
    });

  let stopped = false;
  // Version of the store at the last successful write; the store is restored from
  // this file on boot, so the state at startup counts as already saved.
  let savedVersion = store.stateVersion();

  const recordSuccess = () => {
    status.lastSuccessAt = new Date(now()).toISOString();
    status.consecutiveFailures = 0;
  };

  const recordFailure = (err: unknown) => {
    status.lastErrorAt = new Date(now()).toISOString();
    status.lastError = err instanceof Error ? err.message : String(err);
    status.consecutiveFailures += 1;
    onError(err);
  };

  /** Write the snapshot unconditionally and remember the version that was written. */
  const flush = () => {
    const version = store.stateVersion();
    // Only a successful write marks the state as saved.
    savedVersion = version;
  };

  /** Write only when the store changed since the last successful write. */
  const flushIfChanged = () => {
    if (store.stateVersion() === savedVersion) return;
    flush();
    try {
      writeSnapshotAtomic(options.filePath, store);
      recordSuccess();
    } catch (err) {
      recordFailure(err);
      throw err;
    }
    writeSnapshotAtomic(options.filePath, store, options.eventStore);
    writeSnapshotAtomic(options.filePath, store, webhooks);
  };

  const timer = setInterval(() => {
    try {
      flushIfChanged();
    } catch {
      // Already recorded and logged; the interval must keep running to retry.
    }
  }, intervalMs);
  timer.unref();

  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    flushIfChanged();
  };

  return { flush, stop, status: () => ({ ...status }) };
}
