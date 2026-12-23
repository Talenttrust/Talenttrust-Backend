import { createHmac, randomBytes, randomUUID } from 'crypto';
import { bearerToken, secureEqual } from './utils/secureCompare';
import { request as httpRequest } from 'http';
import { request as httpsRequest } from 'https';
import { lookup } from 'dns/promises';
import type { LookupFunction } from 'net';
import { isIP } from 'net';
import { EscrowEvent, StoreEventEmitter, WebhookEventType, WEBHOOK_EVENT_TYPES } from './events';
import { HttpError } from './store';

export interface WebhookSubscriptionPublic {
  id: string;
  url: string;
  events: string[];
  filter?: WebhookSubscriptionFilter;
  ordered: boolean;
  active: boolean;
  consecutiveFailures: number;
  disabledReason?: 'consecutive_failures';
  createdAt: string;
  updatedAt: string;
  previousExpiresAt?: string;
}

export interface WebhookSubscriptionFilter {
  parties?: string[];
  contractIds?: number[];
  escrowId?: string[];
}

export interface WebhookSubscriptionState extends WebhookSubscriptionPublic {
  secret: string;
  previousSecret?: string;
}

type WebhookSubscription = WebhookSubscriptionState;

export interface PendingWebhookDeliveryState {
  id: string;
  subscriptionId: string;
  eventId: string;
  eventType: string;
  status: 'pending';
  attempts: number;
  statusCode?: number;
  lastError?: string;
  redeliveryOf?: string;
  nextAttemptAt: string | null;
  createdAt: string;
  updatedAt: string;
  url: string;
  secret: string;
  previousSecret?: string;
  previousExpiresAt?: string;
  payload: string;
}

export interface WebhookManagerState {
  subscriptions: WebhookSubscriptionState[];
  pendingDeliveries: PendingWebhookDeliveryState[];
}

export type WebhookDeliveryStatus = 'pending' | 'success' | 'failed';

export const WEBHOOK_DELIVERY_STATUSES: readonly WebhookDeliveryStatus[] = ['pending', 'success', 'failed'];

export const DEFAULT_WEBHOOK_HISTORY_LIMIT = 50;
export const MAX_WEBHOOK_HISTORY_LIMIT = 100;
export const DEFAULT_WEBHOOK_PROCESS_LIMIT = 100;
export const DEFAULT_WEBHOOK_TIME_BUDGET_MS = 8000;
export const DEFAULT_WEBHOOK_CONCURRENCY = 4;

export interface ProcessDueOptions {
  now?: number;
  limit?: number;
  timeBudgetMs?: number;
  concurrency?: number;
}

export interface ProcessDueResult {
  processed: number;
  succeeded: number;
  failed: number;
  remaining: number;
  timedOut: boolean;
}

export interface WebhookDelivery {
  id: string;
  subscriptionId: string;
  eventId: string;
  eventType: string;
  sequence: number;
  status: WebhookDeliveryStatus;
  attempts: number;
  statusCode?: number;
  lastError?: string;
  /** Set on manual redeliveries: the delivery whose payload was re-sent. */
  redeliveryOf?: string;
  nextAttemptAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Internal delivery state. It holds no URL or secret: every attempt, including a
 * queued retry, reads them from the live subscription, so a retry after a URL
 * change or a secret rotation goes to the current endpoint with the current secret.
 */
interface WebhookDeliveryRecord extends WebhookDelivery {
  event: EscrowEvent;
}

export interface HttpClientResponse {
  statusCode: number;
  retryAfterMs?: number;
}

export type WebhookHttpClient = (url: ValidatedWebhookUrl, body: string, headers: Record<string, string>, timeoutMs: number) => Promise<HttpClientResponse>;

export type ValidatedWebhookUrl = URL & { addresses: string[] };
export type WebhookResolver = (hostname: string, options: { all: true; verbatim: true }) => Promise<Array<{ address: string; family: number }>>;

export interface WebhookHistoryOptions {
  /** Maximum number of newest deliveries to return (defaults to 50). */
  limit?: number;
  /** Only return deliveries in this status. */
  status?: WebhookDeliveryStatus;
}

export interface WebhookManagerOptions {
  now?: () => number;
  random?: () => number;
  sleep?: (ms: number) => Promise<void>;
  httpClient?: WebhookHttpClient;
  resolver?: WebhookResolver;
  maxHistory?: number;
  maxAttempts?: number;
  queueRetriesOnly?: boolean;
  disableAfterFailures?: number;
}

/** Parses an IPv4 literal into its octets, or null when it is not a dotted-quad. */
const ipv4Octets = (address: string): number[] | null => (isIP(address) === 4 ? address.split('.').map(Number) : null);

/**
 * Parses an IPv6 literal (`::` compression, expanded form, zone id and embedded IPv4 included)
 * into its 16 bytes, or null when it is not a valid IPv6 literal.
 */
const ipv6Bytes = (input: string): number[] | null => {
  let address = input.replace(/^\[|\]$/g, '').toLowerCase();
  const zone = address.indexOf('%');
  if (zone !== -1) address = address.slice(0, zone);
  if (!address.includes(':')) return null;
  // Rewrite an embedded IPv4 tail (e.g. ::ffff:192.168.0.1) as two hexadecimal groups.
  const embedded = /^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(address);
  if (embedded) {
    const octets = embedded[2].split('.').map(Number);
    if (octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) return null;
    address = `${embedded[1]}${((octets[0] << 8) | octets[1]).toString(16)}:${((octets[2] << 8) | octets[3]).toString(16)}`;
  }
  const halves = address.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] === '' ? [] : halves[0].split(':');
  const tail = halves.length === 2 && halves[1] !== '' ? halves[1].split(':') : [];
  const groups = [...head, ...tail];
  if (groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return null;
  const missing = 8 - groups.length;
  // Without `::` the address must be exactly eight groups; with it, at most eight.
  if (halves.length === 2 ? missing < 0 : missing !== 0) return null;
  return [...head, ...Array<string>(missing).fill('0'), ...tail].flatMap((group) => {
    const value = parseInt(group, 16);
    return [value >> 8, value & 0xff];
  });
};

/** Unspecified, loopback, private, shared, documentation, benchmarking, multicast and reserved IPv4 ranges. */
const isPrivateIpv4 = (octets: number[]): boolean => {
  const [a, b, c] = octets;
  return a === 0 || a === 10 || a === 127
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 192 && b === 0 && (c === 0 || c === 2))
    || (a === 198 && (b === 18 || b === 19))
    || (a === 198 && b === 51 && c === 100)
    || (a === 203 && b === 0 && c === 113)
    || a >= 224; // 224.0.0.0/4 multicast, 240.0.0.0/4 reserved and 255.255.255.255 broadcast
};

/** Unspecified, loopback, ULA, link-local, site-local, documentation, multicast, NAT64 and mapped IPv4 ranges. */
const isPrivateIpv6 = (bytes: number[]): boolean => {
  const startsWith = (prefix: number[]) => prefix.every((byte, index) => bytes[index] === byte);
  const mapped = bytes.slice(0, 10).every((byte) => byte === 0) && bytes[10] === 0xff && bytes[11] === 0xff;
  const compatible = bytes.slice(0, 12).every((byte) => byte === 0);
  // IPv4-mapped and IPv4-compatible forms inherit the classification of the embedded address.
  if (mapped || compatible) return isPrivateIpv4(bytes.slice(12));
  return bytes.every((byte) => byte === 0)
    || (bytes.slice(0, 15).every((byte) => byte === 0) && bytes[15] === 1)
    || (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80) // fe80::/10 link-local
    || (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0xc0) // fec0::/10 site-local
    || (bytes[0] & 0xfe) === 0xfc // fc00::/7 unique local
    || bytes[0] === 0xff // ff00::/8 multicast
    || startsWith([0x00, 0x64, 0xff, 0x9b, 0, 0, 0, 0, 0, 0, 0, 0]) // 64:ff9b::/96 NAT64
    || startsWith([0x20, 0x01, 0x0d, 0xb8]); // 2001:db8::/32 documentation
};

const isPrivateIp = (address: string): boolean => {
  const octets = ipv4Octets(address);
  if (octets) return isPrivateIpv4(octets);
  const bytes = ipv6Bytes(address);
  return bytes ? isPrivateIpv6(bytes) : false;
};

export async function validateWebhookUrl(
  raw: string,
  production = process.env.NODE_ENV === 'production',
  resolver: WebhookResolver = lookup,
): Promise<ValidatedWebhookUrl> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new HttpError(400, 'invalid_url', 'Webhook URL is invalid');
  }
  const localhostDev = !production && url.hostname.toLowerCase() === 'localhost';
  if (url.username || url.password || !['https:', ...(localhostDev ? ['http:'] : [])].includes(url.protocol)) {
    throw new HttpError(400, 'invalid_url', 'Webhook URL must use HTTPS');
  }
  if (isPrivateIp(url.hostname) || (!localhostDev && url.hostname.toLowerCase() === 'localhost')) {
    throw new HttpError(400, 'invalid_url', 'Webhook URL resolves to a private address');
  }
  let addresses: string[];
  if (localhostDev) {
    addresses = ['127.0.0.1', '::1'];
  } else if (isIP(url.hostname.replace(/^\[|\]$/g, ''))) {
    addresses = [url.hostname.replace(/^\[|\]$/g, '')];
  } else {
    let records;
    try {
      // url.hostname keeps the brackets of an IPv6 literal, which dns.lookup does not accept.
      records = await resolver(url.hostname.replace(/^\[|\]$/g, ''), { all: true, verbatim: true });
    } catch {
      throw new HttpError(400, 'invalid_url', 'Webhook hostname could not be resolved');
    }
    if (!records.length || records.some((record) => isPrivateIp(record.address))) {
      throw new HttpError(400, 'invalid_url', 'Webhook URL resolves to a private address');
    }
    addresses = records.map((record) => record.address);
  }
  return Object.assign(url, { addresses });
}

export const defaultHttpClient: WebhookHttpClient = (url, body, headers, timeoutMs) => new Promise((resolve, reject) => {
  const pinnedLookup: LookupFunction = (hostname, options, callback) => {
    void hostname;
    const records = url.addresses.map((address) => ({ address, family: isIP(address) }));
    const wantsAll = typeof options === 'object' && options.all === true;
    if (wantsAll) callback(null, records);
    else callback(null, records[0].address, records[0].family);
  };
  const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(
    url,
    {
      method: 'POST',
      headers,
      timeout: timeoutMs,
      lookup: pinnedLookup,
    },
    (response) => {
      let bytesRead = 0;
      const maxResponseBytes = 1024 * 1024;
      response.on('data', (chunk: Buffer) => {
        bytesRead += chunk.length;
        if (bytesRead > maxResponseBytes) response.destroy(new Error('delivery response body too large'));
      });
      response.once('end', () => {
        const raw = response.headers['retry-after'];
        const seconds = Number(Array.isArray(raw) ? raw[0] : raw);
        const retryAfterMs = raw !== undefined && Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : undefined;
        resolve({ statusCode: response.statusCode ?? 0, retryAfterMs });
      });
      response.once('error', reject);
      response.resume();
    },
  );
  request.once('timeout', () => request.destroy(new Error('delivery timeout')));
  request.once('error', reject);
  const absoluteTimeout = setTimeout(() => request.destroy(new Error('delivery timeout')), timeoutMs);
  request.once('close', () => clearTimeout(absoluteTimeout));
  request.end(body);
});

export function verifyWebhookSignature(
  secretOrBody: string,
  headers: Record<string, string | string[] | undefined>,
  bodyOrSecret: string,
  toleranceSec = 300,
): boolean {
  const check = (secret: string, body: string): boolean => {
    const get = (name: string) => {
      const key = Object.keys(headers).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
      const value = key ? headers[key] : undefined;
      return Array.isArray(value) ? value[0] : value;
    };
    const signature = get('x-signature');
    const timestampRaw = get('x-timestamp');
    const timestamp = Number(timestampRaw);
    if (!signature || !Number.isInteger(timestamp) || Math.abs(Date.now() - timestamp) > toleranceSec * 1000) return false;
    const expected = createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');

    const signatureParts = signature.split(',').map((s) => s.trim());
    for (const part of signatureParts) {
      const received = part.match(/^sha256=([0-9a-f]{64})$/i)?.[1];
      if (received && secureEqual(received.toLowerCase(), expected.toLowerCase())) return true;
    }
    return false;
  };

  if (check(secretOrBody, bodyOrSecret)) return true;
  return check(bodyOrSecret, secretOrBody);
}

export function isWebhookAdminTokenValid(configured: string | undefined, authorization: string | undefined): boolean {
  if (!configured) return false;
  const presented = bearerToken(authorization);
  return presented !== undefined && secureEqual(presented, configured);
}

const publicSubscription = (subscription: WebhookSubscription): WebhookSubscriptionPublic => {
  const { secret: _secret, previousSecret: _prevSecret, ...safe } = subscription;
  return safe;
};

const eventMatches = (subscription: WebhookSubscription, event: EscrowEvent) => {
  if (!subscription.active || (!subscription.events.includes('*') && !subscription.events.includes(event.eventType))) return false;
  if (!subscription.filter) return true;

  if (event.eventType === 'chain.event') {
    if (subscription.filter.escrowId) {
      const data = event.data as Record<string, any>;
      const nested = data?.event?.data as Record<string, any> | undefined;
      const targetId = String(data?.escrowId ?? nested?.escrowId ?? '');
      if (!subscription.filter.escrowId.includes(targetId)) return false;
    }
    return true;
  }

  const contract = event.data.contract;
  if (!contract || typeof contract !== 'object') return false;
  const record = contract as Record<string, unknown>;
  if (subscription.filter.contractIds && !subscription.filter.contractIds.includes(record.id as number)) return false;
  if (subscription.filter.parties && !subscription.filter.parties.some((party) => party === record.client || party === record.freelancer)) return false;
  return true;
};

/** Drop delivery fields that must not leave the process (the stored event). */
const publicDelivery = (delivery: WebhookDeliveryRecord): WebhookDelivery => {
  const { event: _event, ...safe } = delivery;
  return safe;
};

function buildSignatureHeader(
  secret: string,
  previousSecret: string | undefined,
  previousExpiresAt: string | undefined,
  timestamp: number,
  body: string,
  now: number,
): string {
  const currentSig = createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
  if (
    previousSecret &&
    previousExpiresAt &&
    now < new Date(previousExpiresAt).getTime()
  ) {
    const prevSig = createHmac('sha256', previousSecret).update(`${timestamp}.${body}`).digest('hex');
    return `sha256=${currentSig},sha256=${prevSig}`;
  }
  return `sha256=${currentSig}`;
}

export class WebhookManager {
  private readonly subscriptions = new Map<string, WebhookSubscription>();
  private readonly deliveries = new Map<string, WebhookDeliveryRecord>();
  // Per-subscription deliveries in creation order, so history never scans other subscriptions.
  private readonly deliveriesBySubscription = new Map<string, WebhookDeliveryRecord[]>();
  // Serialized event body per delivery (kept out of the public record, trimmed with history).
  private readonly payloads = new Map<string, string>();
  // Monotonically increasing sequence counter per subscription.
  private readonly sequences = new Map<string, number>();
  // Per-subscription FIFO queues for ordered subscriptions.
  private readonly orderedQueues = new Map<string, WebhookDeliveryRecord[]>();
  // Ordered subscriptions currently draining their FIFO queue.
  private readonly activeOrderedSubscriptions = new Set<string>();
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly httpClient: WebhookHttpClient;
  private readonly resolver: WebhookResolver;
  private readonly maxHistory: number;
  private readonly maxAttempts: number;
  private readonly queueRetriesOnly: boolean;
  private readonly disableAfterFailures: number;

  constructor(events: StoreEventEmitter, options: WebhookManagerOptions = {}) {
    this.now = options.now ?? Date.now;
    this.random = options.random ?? Math.random;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.httpClient = options.httpClient ?? defaultHttpClient;
    this.resolver = options.resolver ?? lookup;
    this.maxHistory = options.maxHistory ?? 1000;
    this.maxAttempts = options.maxAttempts ?? 6;
    this.queueRetriesOnly = options.queueRetriesOnly ?? (options.sleep === undefined);
    this.disableAfterFailures = options.disableAfterFailures ?? 20;
    events.on((event) => { void this.dispatch(event); });
  }

  async create(input: { url?: unknown; events?: unknown; eventType?: unknown; filter?: unknown; ordered?: unknown }): Promise<{ subscription: WebhookSubscriptionPublic; secret: string }> {
    const filter = this.parseFilter(input.filter);
    const ordered = this.parseOrdered(input.ordered) ?? false;
    const url = await validateWebhookUrl(String(input.url ?? ''), undefined, this.resolver);
    const events = this.parseEvents(input.events ?? input.eventType);
    const now = new Date(this.now()).toISOString();
    const subscription: WebhookSubscription = { id: randomUUID(), url: url.toString(), events, ...(filter ? { filter } : {}), active: true, consecutiveFailures: 0, secret: `whsec_${randomBytes(32).toString('base64')}`, createdAt: now, updatedAt: now };
    const subscription: WebhookSubscription = { id: randomUUID(), url: url.toString(), events, ...(filter ? { filter } : {}), ordered, active: true, secret: `whsec_${randomBytes(32).toString('base64')}`, createdAt: now, updatedAt: now };
    this.subscriptions.set(subscription.id, subscription);
    return { subscription: publicSubscription(subscription), secret: subscription.secret };
  }

  list(): WebhookSubscriptionPublic[] { return [...this.subscriptions.values()].map(publicSubscription); }
  get(id: string): WebhookSubscriptionPublic { return publicSubscription(this.require(id)); }

  async update(id: string, input: { url?: unknown; events?: unknown; eventType?: unknown; active?: unknown; filter?: unknown; ordered?: unknown }): Promise<WebhookSubscriptionPublic> {
    const subscription = this.require(id);
    const filter = input.filter === undefined ? undefined : this.parseFilter(input.filter);
    const ordered = this.parseOrdered(input.ordered);
    if (input.url !== undefined) subscription.url = (await validateWebhookUrl(String(input.url), undefined, this.resolver)).toString();
    if (input.events !== undefined || input.eventType !== undefined) subscription.events = this.parseEvents(input.events ?? input.eventType);
    if (input.filter !== undefined) {
      if (filter) subscription.filter = filter;
      else delete subscription.filter;
    }
    if (ordered !== undefined) {
      const wasOrdered = subscription.ordered;
      subscription.ordered = ordered;
      if (wasOrdered && !ordered) {
        const queued = this.orderedQueues.get(id);
        this.orderedQueues.delete(id);
        if (queued) {
          for (const delivery of queued) {
            if (delivery.status === 'pending' && delivery.attempts === 0) {
              const body = this.payloads.get(delivery.id) ?? JSON.stringify(delivery.event);
              void this.attempt(subscription, delivery, body);
            }
          }
        }
      }
    }
    if (input.active !== undefined) {
      if (typeof input.active !== 'boolean') throw new HttpError(400, 'invalid_active', 'active must be boolean');
      subscription.active = input.active;
      if (input.active) {
        subscription.consecutiveFailures = 0;
        delete subscription.disabledReason;
      }
    }
    subscription.updatedAt = new Date(this.now()).toISOString();
    return publicSubscription(subscription);
  }

  remove(id: string): { id: string; deleted: true } {
    this.require(id);
    this.subscriptions.delete(id);
    const deliveries = this.deliveriesBySubscription.get(id) ?? [];
    for (const delivery of deliveries) {
      this.deliveries.delete(delivery.id);
      this.payloads.delete(delivery.id);
    }
    this.deliveriesBySubscription.delete(id);
    return { id, deleted: true };
  }
  remove(id: string): { id: string; deleted: true } {
    this.require(id);
    this.subscriptions.delete(id);
    this.orderedQueues.delete(id);
    this.sequences.delete(id);
    return { id, deleted: true };
  }

  rotateSecret(id: string, graceSeconds: number = 86400): { subscription: WebhookSubscriptionPublic; secret: string } {
    const subscription = this.require(id);
    if (typeof graceSeconds !== 'number' || !Number.isFinite(graceSeconds) || graceSeconds < 0) {
      throw new HttpError(400, 'invalid_grace_seconds', 'graceSeconds must be a non-negative number');
    }
    const clampedGrace = Math.min(graceSeconds, 604800);
    if (clampedGrace > 0) {
      subscription.previousSecret = subscription.secret;
      subscription.previousExpiresAt = new Date(this.now() + clampedGrace * 1000).toISOString();
    } else {
      delete subscription.previousSecret;
      delete subscription.previousExpiresAt;
    }
    subscription.secret = `whsec_${randomBytes(32).toString('base64')}`;
    subscription.updatedAt = new Date(this.now()).toISOString();
    return { subscription: publicSubscription(subscription), secret: subscription.secret };
  }

  history(id: string, options: WebhookHistoryOptions = {}): WebhookDelivery[] {
    this.require(id);
    const limit = options.limit ?? DEFAULT_WEBHOOK_HISTORY_LIMIT;
    const deliveries = this.deliveriesBySubscription.get(id) ?? [];
    const history: WebhookDelivery[] = [];
    // Walk newest-first, filtering by status before counting against the limit.
    for (let i = deliveries.length - 1; i >= 0 && history.length < limit; i -= 1) {
      const delivery = deliveries[i];
      if (options.status && delivery.status !== options.status) continue;
      history.push(publicDelivery(delivery));
    }
    return history;
  }

  private require(id: string): WebhookSubscription {
    const subscription = this.subscriptions.get(id);
    if (!subscription) throw new HttpError(404, 'webhook_not_found', 'Webhook subscription not found');
    return subscription;
  }

  private parseEvents(raw: unknown): string[] {
    const values = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : [];
    if (!values.length || values.some((value) => typeof value !== 'string' || (!WEBHOOK_EVENT_TYPES.includes(value as WebhookEventType) && value !== '*'))) {
      throw new HttpError(400, 'invalid_events', 'events must contain supported event types or *');
    }
    return [...new Set(values as string[])];
  }

  private parseOrdered(raw: unknown): boolean | undefined {
    if (raw === undefined) return undefined;
    if (typeof raw !== 'boolean') throw new HttpError(400, 'invalid_ordered', 'ordered must be boolean');
    return raw;
  }

  private parseFilter(raw: unknown): WebhookSubscriptionFilter | undefined {
    if (raw === undefined || raw === null) return undefined;
    const invalid = () => { throw new HttpError(400, 'invalid_filter', 'filter must contain parties, contractIds, and/or escrowId arrays with at most 50 entries each'); };
    if (typeof raw !== 'object' || Array.isArray(raw)) return invalid();
    const value = raw as Record<string, unknown>;
    if (Object.keys(value).some((key) => key !== 'parties' && key !== 'contractIds' && key !== 'escrowId')) return invalid();
    const filter: WebhookSubscriptionFilter = {};
    if (value.parties !== undefined) {
      if (!Array.isArray(value.parties) || value.parties.length < 1 || value.parties.length > 50 || value.parties.some((party) => typeof party !== 'string' || !party.trim())) return invalid();
      filter.parties = [...new Set(value.parties as string[])];
    }
    if (value.contractIds !== undefined) {
      if (!Array.isArray(value.contractIds) || value.contractIds.length < 1 || value.contractIds.length > 50 || value.contractIds.some((id) => !Number.isSafeInteger(id) || (id as number) <= 0)) return invalid();
      filter.contractIds = [...new Set(value.contractIds as number[])];
    }
    if (value.escrowId !== undefined) {
      if (!Array.isArray(value.escrowId) || value.escrowId.length < 1 || value.escrowId.length > 50 || value.escrowId.some((id) => typeof id !== 'string' || !id.trim())) return invalid();
      filter.escrowId = [...new Set(value.escrowId as string[])];
    }
    if (!filter.parties && !filter.contractIds && !filter.escrowId) return invalid();
    return filter;
  }

  private async dispatch(event: EscrowEvent): Promise<void> {
    const matching = [...this.subscriptions.values()].filter((subscription) => eventMatches(subscription, event));
    await Promise.all(matching.map((subscription) => this.deliver(subscription, event)));
  }

  /**
   * Re-send the stored payload of a finished delivery as a new delivery with the same
   * `eventId` (and so the same `X-Event-ID`) but a fresh `X-Delivery-ID`.
   * 404 for an unknown subscription or delivery, 409 while the original is still pending.
   */
  redeliver(subscriptionId: string, deliveryId: string): WebhookDelivery {
    const subscription = this.require(subscriptionId);
    const original = this.deliveries.get(deliveryId);
    const body = this.payloads.get(deliveryId);
    if (!original || original.subscriptionId !== subscriptionId || body === undefined) {
      throw new HttpError(404, 'webhook_delivery_not_found', 'Webhook delivery not found');
    }
    if (original.status === 'pending') {
      throw new HttpError(409, 'delivery_pending', 'Webhook delivery is still pending');
    }
    const delivery = this.recordDelivery(subscription, original.eventId, original.eventType, body, original.id);
    void this.attempt(subscription, delivery);
    if (subscription.ordered) {
      this.enqueueOrdered(subscription.id, delivery);
      void this.drainOrderedQueue(subscription.id);
    } else {
      void this.attempt(subscription, delivery, body);
    }
    return publicDelivery(delivery);
  }

  /**
   * Send one signed `webhook.test` event to a subscription, ignoring its `events` filter
   * (and its `active` flag), so an integrator can check their endpoint and signature
   * verification before a real escrow event exists. One attempt only; the delivery is
   * recorded in history and returned. 404 for an unknown subscription.
   */
  async sendTest(id: string): Promise<WebhookDelivery> {
    const subscription = this.require(id);
    const now = new Date(this.now()).toISOString();
    const event: EscrowEvent = {
      id: randomUUID(),
      eventId: randomUUID(),
      eventType: 'webhook.test',
      timestamp: now,
      data: { subscriptionId: subscription.id, test: true },
    };
    const body = JSON.stringify(event);
    const delivery = this.recordDelivery(subscription, event.eventId, event.eventType, body);
    // One attempt only: a failing test ping must not sit in a retry backoff before the response.
    await this.attempt(subscription, delivery, body, 1);
    return publicDelivery(delivery);
  }

  private async deliver(subscription: WebhookSubscription, event: EscrowEvent): Promise<void> {
    const body = JSON.stringify(event);
    const delivery = this.recordDelivery(subscription, event.eventId, event.eventType, body);
    if (subscription.ordered) {
      this.enqueueOrdered(subscription.id, delivery);
      await this.drainOrderedQueue(subscription.id);
      return;
    }
    await this.attempt(subscription, delivery);
  }

  private enqueueOrdered(subscriptionId: string, delivery: WebhookDeliveryRecord): void {
    const queue = this.orderedQueues.get(subscriptionId);
    if (queue) queue.push(delivery);
    else this.orderedQueues.set(subscriptionId, [delivery]);
  }

  private async drainOrderedQueue(subscriptionId: string): Promise<void> {
    if (this.activeOrderedSubscriptions.has(subscriptionId)) return;
    this.activeOrderedSubscriptions.add(subscriptionId);
    try {
      while (true) {
        const queue = this.orderedQueues.get(subscriptionId);
        if (!queue || queue.length === 0) break;
        const head = queue[0];
        if (head.status !== 'pending') {
          queue.shift();
          continue;
        }
        // In queueRetriesOnly mode, a pending head with nextAttemptAt set is waiting for processDue().
        if (head.nextAttemptAt !== null && head.nextAttemptAt !== undefined) {
          break;
        }
        const subscription = this.subscriptions.get(subscriptionId);
        if (!subscription) {
          queue.shift();
          continue;
        }
        const body = this.payloads.get(head.id) ?? JSON.stringify(head.event);
        await this.attempt(subscription, head, body);
        if (head.status === 'pending') {
          // Still pending a scheduled retry; keep at head of queue until processDue() resolves it.
          break;
        }
        queue.shift();
      }
    } finally {
      this.activeOrderedSubscriptions.delete(subscriptionId);
      const queue = this.orderedQueues.get(subscriptionId);
      if (queue && queue.length === 0) this.orderedQueues.delete(subscriptionId);
    }
  }

  private recordDelivery(subscription: WebhookSubscription, eventId: string, eventType: string, body: string, redeliveryOf?: string): WebhookDeliveryRecord {
    const now = new Date(this.now()).toISOString();
    const sequence = (this.sequences.get(subscription.id) ?? 0) + 1;
    this.sequences.set(subscription.id, sequence);
    const delivery: WebhookDeliveryRecord = {
      id: randomUUID(),
      subscriptionId: subscription.id,
      eventId,
      eventType,
      sequence,
      status: 'pending',
      attempts: 0,
      nextAttemptAt: null,
      ...(redeliveryOf ? { redeliveryOf } : {}),
      event: JSON.parse(body) as EscrowEvent,
      createdAt: now,
      updatedAt: now,
    };
    this.deliveries.set(delivery.id, delivery);
    this.payloads.set(delivery.id, body);
    const perSubscription = this.deliveriesBySubscription.get(subscription.id);
    if (perSubscription) perSubscription.push(delivery);
    else this.deliveriesBySubscription.set(subscription.id, [delivery]);
    return delivery;
  }

  private async attempt(
    subscription: WebhookSubscription,
    delivery: WebhookDelivery,
    body: string,
    maxAttempts: number = this.maxAttempts,
  ): Promise<void> {
  private async attemptOnce(
    subscription: Pick<WebhookSubscription, 'url' | 'secret' | 'previousSecret' | 'previousExpiresAt'>,
    delivery: WebhookDelivery,
    body: string,
  ): Promise<{ status: 'success' } | { status: 'failed' } | { status: 'retry'; delayMs: number }> {
    delivery.attempts += 1;
    delivery.updatedAt = new Date(this.now()).toISOString();
    let retryAfterMs: number | undefined;
    try {
      const url = await validateWebhookUrl(subscription.url, undefined, this.resolver);
      const timestamp = this.now();
      const signatureHeader = buildSignatureHeader(
        subscription.secret,
        subscription.previousSecret,
        subscription.previousExpiresAt,
        timestamp,
        body,
        this.now(),
      );

    while (delivery.attempts < maxAttempts) {
          this.recordSuccess(subscription);
      const response = await this.httpClient(
        url,
        body,
        {
          'Content-Type': 'application/json',
          'X-Signature': signatureHeader,
          'X-Timestamp': String(timestamp),
          'X-Event-Type': delivery.eventType,
          'X-Event-ID': delivery.eventId,
          'X-Delivery-ID': delivery.id,
        },
        5000,
      );
      delivery.statusCode = response.statusCode;
      if (response.statusCode >= 200 && response.statusCode < 300) {
        delivery.status = 'success';
        delivery.nextAttemptAt = null;
        return { status: 'success' };
      }
      delivery.lastError = `HTTP ${response.statusCode}`;
      const retryable = response.statusCode === 408 || response.statusCode === 425 || response.statusCode === 429;
      if (response.statusCode >= 400 && response.statusCode < 500 && !retryable) {
        delivery.status = 'failed';
        delivery.nextAttemptAt = null;
        return { status: 'failed' };
            'X-Event-Sequence': String(delivery.sequence),
      }
      retryAfterMs = response.retryAfterMs;
    } catch (error) {
      delivery.lastError = error instanceof Error ? error.message : 'delivery failed';
    }

      if (delivery.attempts < maxAttempts) {
    if (delivery.attempts < this.maxAttempts) {
      const base = Math.min(30_000, 1_000 * 2 ** (delivery.attempts - 1));
      const backoff = Math.round(base * (1 + (this.random() * 2 - 1) * 0.1));
      const delayMs = retryAfterMs !== undefined ? Math.min(30_000, retryAfterMs) : backoff;
      delivery.nextAttemptAt = new Date(this.now() + delayMs).toISOString();
      return { status: 'retry', delayMs };
    }

    delivery.status = 'failed';
    delivery.nextAttemptAt = null;
    return { status: 'failed' };
  }

  private async attempt(subscription: WebhookSubscription, delivery: WebhookDelivery): Promise<void> {
    const body = this.payloads.get(delivery.id);
    if (body === undefined) {
      delivery.status = 'failed';
      delivery.nextAttemptAt = null;
      this.trimHistory();
      return;
    }

    while (delivery.attempts < this.maxAttempts) {
      const outcome = await this.attemptOnce(subscription, delivery, body);
      if (outcome.status === 'success' || outcome.status === 'failed') {
        this.trimHistory();
        return;
      }
      if (this.queueRetriesOnly) {
        return;
      }
      await this.sleep(outcome.delayMs);
    }
    delivery.status = 'failed';
    delivery.nextAttemptAt = null;
    this.recordFailure(subscription);
    this.trimHistory();
  }

  async processDue(optionsOrNow?: number | ProcessDueOptions): Promise<ProcessDueResult> {
    const options: ProcessDueOptions = typeof optionsOrNow === 'number' ? { now: optionsOrNow } : (optionsOrNow ?? {});
    const currentNow = options.now ?? this.now();
    const limit = Math.max(1, options.limit ?? DEFAULT_WEBHOOK_PROCESS_LIMIT);
    const timeBudgetMs = Math.max(0, options.timeBudgetMs ?? DEFAULT_WEBHOOK_TIME_BUDGET_MS);
    const concurrency = Math.max(1, options.concurrency ?? DEFAULT_WEBHOOK_CONCURRENCY);
    const dueDeliveries: WebhookDeliveryRecord[] = [];

    for (const delivery of this.deliveries.values()) {
      if (
        delivery.status === 'pending' &&
        delivery.nextAttemptAt &&
        new Date(delivery.nextAttemptAt).getTime() <= currentNow
      ) {
        const queue = this.orderedQueues.get(delivery.subscriptionId);
        if (queue && queue[0]?.id !== delivery.id) continue;
        if (this.activeOrderedSubscriptions.has(delivery.subscriptionId)) continue;
        dueDeliveries.push(delivery);
      }
    }

    // Oldest due deliveries go first (tie-break by creation time).
    dueDeliveries.sort((a, b) => {
      const dueDiff = new Date(a.nextAttemptAt!).getTime() - new Date(b.nextAttemptAt!).getTime();
      if (dueDiff !== 0) return dueDiff;
      return new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
    });

          const subscription = this.subscriptions.get(record.subscriptionId);
          if (subscription) this.recordSuccess(subscription);
          const subscription = this.subscriptions.get(record.subscriptionId);
          if (subscription) this.recordFailure(subscription);
    const batch = dueDeliveries.slice(0, limit);
    const pending = [...batch];
    const inFlightSubscriptions = new Set<string>();
    const deadline = this.now() + timeBudgetMs;

    let processed = 0;
    let succeeded = 0;
    let failed = 0;
    let timedOut = false;
    const subscriptionsToDrain = new Set<string>();

      // Sign and address the retry from the live subscription, not from a copy taken
      // when the delivery was queued: the receiver may have rotated its secret or moved.
      const subscription = this.subscriptions.get(record.subscriptionId);
      if (!subscription) {
        record.status = 'failed';
        record.nextAttemptAt = null;
        record.lastError = 'subscription deleted';
        failed += 1;
        continue;
      }

        const url = await validateWebhookUrl(subscription.url, undefined, this.resolver);
        // Re-send the exact bytes of the first attempt so the payload stays stable.
        const body = this.payloads.get(record.id) ?? JSON.stringify(record.event);
          subscription.secret,
          subscription.previousSecret,
          subscription.previousExpiresAt,
      const subscription = this.subscriptions.get(record.subscriptionId);
      if (!subscription || !subscription.active) {
        record.status = 'failed';
        record.lastError = 'subscription_inactive';
        record.nextAttemptAt = null;
        record.updatedAt = new Date(this.now()).toISOString();
        failed += 1;
        continue;
      }

    const deliverOne = async (record: WebhookDeliveryRecord): Promise<void> => {
      const body = this.payloads.get(record.id);
      if (body === undefined) {
            'X-Event-Sequence': String(record.sequence),
          const queue = this.orderedQueues.get(record.subscriptionId);
          if (queue && queue[0]?.id === record.id) {
            queue.shift();
            subscriptionsToDrain.add(record.subscriptionId);
          }
          return;
          const queue = this.orderedQueues.get(record.subscriptionId);
          if (queue && queue[0]?.id === record.id) {
            queue.shift();
            subscriptionsToDrain.add(record.subscriptionId);
          }
          return;
        record.status = 'failed';
        record.nextAttemptAt = null;
        const subscription = this.subscriptions.get(record.subscriptionId);
        if (subscription) this.recordFailure(subscription);
        failed += 1;
        const queue = this.orderedQueues.get(record.subscriptionId);
        if (queue && queue[0]?.id === record.id) {
          queue.shift();
          subscriptionsToDrain.add(record.subscriptionId);
        }
        continue;
      }
    };

    if (pending.length > 0) {
      await new Promise<void>((resolve) => {
        let active = 0;

        const pump = () => {
          while (active < concurrency && pending.length > 0 && !timedOut) {
            if (this.now() >= deadline) {
              timedOut = true;
              break;
            }
            const nextIdx = pending.findIndex((item) => !inFlightSubscriptions.has(item.subscriptionId));
            if (nextIdx === -1) break;
            const [record] = pending.splice(nextIdx, 1);
            inFlightSubscriptions.add(record.subscriptionId);
            active += 1;
            processed += 1;
            void deliverOne(record).finally(() => {
              inFlightSubscriptions.delete(record.subscriptionId);
              active -= 1;
              pump();
            });
          }
          if (active === 0 && (pending.length === 0 || timedOut)) {
            resolve();
          }
        };

        pump();
      });
    }

    if (subscriptionsToDrain.size > 0) {
      await Promise.all([...subscriptionsToDrain].map((subscriptionId) => this.drainOrderedQueue(subscriptionId)));
      const outcome = await this.attemptOnce(record, record, body);
      if (outcome.status === 'success') succeeded += 1;
      else if (outcome.status === 'failed') failed += 1;
    }

    this.trimHistory();
    const remaining = dueDeliveries.length - processed;
    return { processed, succeeded, failed, remaining, timedOut };
  }

  exportState(): WebhookManagerState {
    const subscriptions: WebhookSubscriptionState[] = [...this.subscriptions.values()].map((sub) =>
      structuredClone(sub),
    );
    const pendingDeliveries: PendingWebhookDeliveryState[] = [];
    for (const delivery of this.deliveries.values()) {
      if (delivery.status !== 'pending') continue;
      const payload = this.payloads.get(delivery.id) ?? JSON.stringify(delivery.event);
      pendingDeliveries.push({
        id: delivery.id,
        subscriptionId: delivery.subscriptionId,
        eventId: delivery.eventId,
        eventType: delivery.eventType,
        status: 'pending',
        attempts: delivery.attempts,
        ...(delivery.statusCode !== undefined ? { statusCode: delivery.statusCode } : {}),
        ...(delivery.lastError !== undefined ? { lastError: delivery.lastError } : {}),
        ...(delivery.redeliveryOf !== undefined ? { redeliveryOf: delivery.redeliveryOf } : {}),
        nextAttemptAt: delivery.nextAttemptAt ?? null,
        createdAt: delivery.createdAt,
        updatedAt: delivery.updatedAt,
        url: delivery.url,
        secret: delivery.secret,
        ...(delivery.previousSecret !== undefined ? { previousSecret: delivery.previousSecret } : {}),
        ...(delivery.previousExpiresAt !== undefined ? { previousExpiresAt: delivery.previousExpiresAt } : {}),
        payload,
      });
    }
    return { subscriptions, pendingDeliveries };
  }

  importState(state: WebhookManagerState): void {
    this.subscriptions.clear();
    this.deliveries.clear();
    this.deliveriesBySubscription.clear();
    this.payloads.clear();

    for (const sub of state.subscriptions) {
      this.subscriptions.set(sub.id, structuredClone(sub));
    }

    for (const pending of state.pendingDeliveries) {
      const record: WebhookDeliveryRecord = {
        id: pending.id,
        subscriptionId: pending.subscriptionId,
        eventId: pending.eventId,
        eventType: pending.eventType,
        status: 'pending',
        attempts: pending.attempts,
        ...(pending.statusCode !== undefined ? { statusCode: pending.statusCode } : {}),
        ...(pending.lastError !== undefined ? { lastError: pending.lastError } : {}),
        ...(pending.redeliveryOf !== undefined ? { redeliveryOf: pending.redeliveryOf } : {}),
        nextAttemptAt: pending.nextAttemptAt,
        createdAt: pending.createdAt,
        updatedAt: pending.updatedAt,
        url: pending.url,
        secret: pending.secret,
        ...(pending.previousSecret !== undefined ? { previousSecret: pending.previousSecret } : {}),
        ...(pending.previousExpiresAt !== undefined ? { previousExpiresAt: pending.previousExpiresAt } : {}),
        event: JSON.parse(pending.payload) as EscrowEvent,
      };
      this.deliveries.set(record.id, record);
      this.payloads.set(record.id, pending.payload);
      const perSubscription = this.deliveriesBySubscription.get(record.subscriptionId);
      if (perSubscription) perSubscription.push(record);
      else this.deliveriesBySubscription.set(record.subscriptionId, [record]);
    }
  }

  private recordSuccess(subscription: WebhookSubscription): void {
    subscription.consecutiveFailures = 0;
  }

  private recordFailure(subscription: WebhookSubscription): void {
    subscription.consecutiveFailures += 1;
    if (
      this.disableAfterFailures > 0 &&
      subscription.consecutiveFailures >= this.disableAfterFailures &&
      subscription.disabledReason !== 'consecutive_failures'
    ) {
      subscription.active = false;
      subscription.disabledReason = 'consecutive_failures';
      subscription.updatedAt = new Date(this.now()).toISOString();
      console.warn(`[webhooks] disabling subscription ${subscription.id} after ${subscription.consecutiveFailures} consecutive failed deliveries`);
    }
  }

  /**
   * Call {@link processDue} every `intervalMs` until `stop` is called. A non-positive
   * interval starts nothing. A tick is skipped while the previous run is still in flight,
   * so a slow receiver never causes the same due delivery to be sent twice at once.
   */
  startRetryRunner(intervalMs: number): { stop: () => void } {
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) return { stop: () => {} };
    let running = false;
    const timer = setInterval(() => {
      if (running) return;
      running = true;
      this.processDue()
        .catch(() => undefined)
        .finally(() => { running = false; });
    }, intervalMs);
    timer.unref();
    return {
      stop: () => clearInterval(timer),
    };
  }

  private trimHistory() {
    // Pending deliveries are exempt: the cap applies to terminal history
    // only, so a burst cannot evict a delivery awaiting retry.
    let terminal = 0;
    for (const delivery of this.deliveries.values()) {
      if (delivery.status !== 'pending') terminal += 1;
    }
    while (terminal > this.maxHistory) {
      let oldestId: string | undefined;
      for (const [id, delivery] of this.deliveries) {
        if (delivery.status !== 'pending') {
          oldestId = id;
          break;
        }
      }
      if (oldestId === undefined) break;
      terminal -= 1;
      const oldest = this.deliveries.get(oldestId);
      this.deliveries.delete(oldestId);
      this.payloads.delete(oldestId);
      if (!oldest) continue;
      const perSubscription = this.deliveriesBySubscription.get(oldest.subscriptionId);
      if (!perSubscription) continue;
      const index = perSubscription.findIndex((delivery) => delivery.id === oldestId);
      if (index >= 0) perSubscription.splice(index, 1);
      if (!perSubscription.length) this.deliveriesBySubscription.delete(oldest.subscriptionId);
    }
  }
}
