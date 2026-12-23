import http from 'http';
import { lookup } from 'dns/promises';
import request from 'supertest';
import { createApp } from '../src/app';
import { StoreEventEmitter } from '../src/events';
import { EscrowStore } from '../src/store';
import { validateWebhookUrl, verifyWebhookSignature, WebhookManager } from '../src/webhooks';

jest.mock('dns/promises', () => {
  const actual = jest.requireActual('dns/promises');
  return { ...actual, lookup: jest.fn(actual.lookup) };
});

const lookupMock = lookup as unknown as jest.Mock;

const event = (eventType: 'milestone.released' = 'milestone.released') => ({
  id: 'event-id', eventId: 'event-id', eventType, timestamp: new Date().toISOString(), data: { contractId: 1 },
});

const waitFor = async (predicate: () => boolean, timeout = 1000) => {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeout) throw new Error('timed out waiting for webhook delivery');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

describe('webhook signatures and URL validation', () => {
  it('signs the raw body and rejects tampering, wrong secrets, and stale timestamps', () => {
    const body = JSON.stringify({ value: 1 });
    const timestamp = Date.now();
    const crypto = require('crypto') as typeof import('crypto');
    const signature = crypto.createHmac('sha256', 'secret').update(`${timestamp}.${body}`).digest('hex');
    const headers = { 'X-Signature': `sha256=${signature}`, 'X-Timestamp': String(timestamp) };
    expect(verifyWebhookSignature('secret', headers, body)).toBe(true);
    expect(verifyWebhookSignature('wrong', headers, body)).toBe(false);
    expect(verifyWebhookSignature('secret', headers, `${body} `)).toBe(false);
    expect(verifyWebhookSignature('secret', { ...headers, 'X-Timestamp': String(timestamp - 301_000) }, body)).toBe(false);
    expect(verifyWebhookSignature('secret', { 'X-Signature': 'bad', 'X-Timestamp': String(timestamp) }, body)).toBe(false);
  });

  it.each(['https://127.0.0.1/hook', 'https://10.0.0.1/hook', 'https://169.254.169.254/hook', 'https://[::1]/hook'])('rejects private destination %s', async (url) => {
    await expect(validateWebhookUrl(url, false)).rejects.toMatchObject({ code: 'invalid_url' });
  });

  it('allows localhost HTTP only outside production', async () => {
    await expect(validateWebhookUrl('http://localhost:12345/hook', false)).resolves.toBeInstanceOf(URL);
    await expect(validateWebhookUrl('http://localhost:12345/hook', true)).rejects.toMatchObject({ code: 'invalid_url' });
  });
});

describe('webhook delivery', () => {
  it('pins delivery connections to the resolver results from that delivery', async () => {
    lookupMock
      .mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }])
      .mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }]);
    const client = jest.fn(async (url: URL & { addresses: string[] }) => {
      expect(url.hostname).toBe('webhooks.example.com');
      expect(url.addresses).toEqual(['93.184.216.34']);
      return { statusCode: 200 };
    });
    const events = new StoreEventEmitter();
    const manager = new WebhookManager(events, {
      httpClient: client,
      resolver: lookupMock,
    });
    const created = await manager.create({ url: 'https://webhooks.example.com/hook', events: ['contract.created'] });
    events.emit('contract.created', {});
    await waitFor(() => client.mock.calls.length === 1);
    expect(client).toHaveBeenCalledTimes(1);
  });

  it('emits one event only after a successful mutation', () => {
    const events = new StoreEventEmitter();
    const seen: string[] = [];
    events.on((value) => seen.push(value.eventType));
    const store = new EscrowStore(events);
    expect(() => store.create({ client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAMJED4', freelancer: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAMJED4', milestones: [{ amount: 1 }] })).toThrow();
    expect(seen).toEqual([]);
    const contract = store.create({ client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAKKFYA', freelancer: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAKM5BQ', milestones: [{ amount: 1 }] });
    expect(seen).toEqual(['contract.created']);
    expect(() => store.deposit(contract.id, 2)).toThrow();
    expect(seen).toEqual(['contract.created']);
  });

  it('delivers a signed milestone event to a real local receiver', async () => {
    const received: { body: string; headers: http.IncomingHttpHeaders }[] = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => { received.push({ body, headers: req.headers }); res.statusCode = 200; res.end('ok'); });
    });
    await new Promise<void>((resolve) => server.listen(0, 'localhost', resolve));
    const port = (server.address() as { port: number }).port;
    const events = new StoreEventEmitter();
    const manager = new WebhookManager(events);
    const created = await manager.create({ url: `http://localhost:${port}/hook`, events: ['milestone.released'] });
    events.emit('milestone.released', { contractId: 1 });
    await waitFor(() => received.length === 1);
    expect(received[0].headers['x-signature']).toMatch(/^sha256=/);
    expect(received[0].headers['x-timestamp']).toBeDefined();
    expect(verifyWebhookSignature(created.secret, received[0].headers as Record<string, string>, received[0].body)).toBe(true);
    expect(JSON.parse(received[0].body).eventType).toBe('milestone.released');
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  });

  it('filters events and retries two failures before final success', async () => {
    const responses = [500, 500, 204];
    const client = jest.fn(async () => ({ statusCode: responses.shift() ?? 500 }));
    const sleeps = jest.fn(async () => undefined);
    const events = new StoreEventEmitter();
    const manager = new WebhookManager(events, { httpClient: client, sleep: sleeps, random: () => 0.5 });
    const created = await manager.create({ url: 'http://localhost:12345/hook', events: ['milestone.released'] });
    events.emit('contract.created', { contractId: 1 });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(client).not.toHaveBeenCalled();
    events.emit('milestone.released', { contractId: 1 });
    await waitFor(() => client.mock.calls.length === 3);
    expect(client).toHaveBeenCalledTimes(3);
    expect(sleeps).toHaveBeenCalledTimes(2);
    expect((await manager.history(created.subscription.id))[0]).toMatchObject({ status: 'success', attempts: 3 });
  });

  it('records retry exhaustion after six attempts', async () => {
    const client = jest.fn(async () => ({ statusCode: 503 }));
    const events = new StoreEventEmitter();
    const manager = new WebhookManager(events, { httpClient: client, sleep: async () => undefined, random: () => 0.5 });
    const created = await manager.create({ url: 'http://localhost:12345/hook', events: ['contract.created'] });
    events.emit('contract.created', {});
    await waitFor(() => client.mock.calls.length === 6);
    expect((await manager.history(created.subscription.id))[0]).toMatchObject({ status: 'failed', attempts: 6, statusCode: 503 });
  });

  it('disables a subscription after consecutive finally-failed deliveries and re-enables it on PATCH', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const client = jest.fn(async () => ({ statusCode: 503 }));
    const events = new StoreEventEmitter();
    const manager = new WebhookManager(events, {
      httpClient: client,
      sleep: async () => undefined,
      random: () => 0.5,
      disableAfterFailures: 2,
    });
    const created = await manager.create({ url: 'http://localhost:12345/hook', events: ['*'] });
    const id = created.subscription.id;
    expect(created.subscription).toMatchObject({ active: true, consecutiveFailures: 0 });

    events.emit('contract.created', {});
    await waitFor(() => manager.history(id)[0]?.status === 'failed');
    expect(manager.get(id)).toMatchObject({ active: true, consecutiveFailures: 1 });

    events.emit('contract.cancelled', {});
    await waitFor(() => manager.history(id).length === 2 && manager.history(id)[0]?.status === 'failed');
    expect(manager.get(id)).toMatchObject({
      active: false,
      consecutiveFailures: 2,
      disabledReason: 'consecutive_failures',
    });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('disabling subscription'));

    await expect(manager.update(id, { active: true })).resolves.toMatchObject({
      active: true,
      consecutiveFailures: 0,
    });
    expect(manager.get(id)).not.toHaveProperty('disabledReason');
    warn.mockRestore();
  });

  it('resets consecutive failures after a successful delivery', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const statuses = [
      ...Array.from({ length: 6 }, () => 503),
      200,
      ...Array.from({ length: 6 }, () => 503),
      ...Array.from({ length: 6 }, () => 503),
    ];
    const client = jest.fn(async () => ({ statusCode: statuses.shift() ?? 500 }));
    const events = new StoreEventEmitter();
    const manager = new WebhookManager(events, {
      httpClient: client,
      sleep: async () => undefined,
      random: () => 0.5,
      disableAfterFailures: 2,
    });
    const created = await manager.create({ url: 'http://localhost:12345/hook', events: ['*'] });
    const id = created.subscription.id;

    events.emit('contract.created', {});
    await waitFor(() => manager.history(id)[0]?.status === 'failed');
    expect(manager.get(id).consecutiveFailures).toBe(1);

    events.emit('contract.updated', {});
    await waitFor(() => manager.history(id).length === 2 && manager.history(id)[0]?.status === 'success');
    expect(manager.get(id).consecutiveFailures).toBe(0);

    events.emit('contract.cancelled', {});
    await waitFor(() => manager.history(id).length === 3 && manager.history(id)[0]?.status === 'failed');
    expect(manager.get(id)).toMatchObject({ active: true, consecutiveFailures: 1 });

    events.emit('contract.funded', {});
    await waitFor(() => manager.history(id).length === 4 && manager.history(id)[0]?.status === 'failed');
    expect(manager.get(id)).toMatchObject({
      active: false,
      consecutiveFailures: 2,
      disabledReason: 'consecutive_failures',
    });
    warn.mockRestore();
  });

  it('never disables subscriptions when disableAfterFailures is zero', async () => {
    const client = jest.fn(async () => ({ statusCode: 503 }));
    const events = new StoreEventEmitter();
    const manager = new WebhookManager(events, {
      httpClient: client,
      sleep: async () => undefined,
      random: () => 0.5,
      disableAfterFailures: 0,
    });
    const created = await manager.create({ url: 'http://localhost:12345/hook', events: ['*'] });
    const id = created.subscription.id;

    events.emit('contract.created', {});
    await waitFor(() => manager.history(id)[0]?.status === 'failed');
    events.emit('contract.cancelled', {});
    await waitFor(() => manager.history(id).length === 2 && manager.history(id)[0]?.status === 'failed');

    expect(manager.get(id)).toMatchObject({ active: true, consecutiveFailures: 2 });
    expect(manager.get(id)).not.toHaveProperty('disabledReason');
  });

  it('retries 429 then succeeds on attempt 2', async () => {
    const responses = [429, 200];
    const client = jest.fn(async () => ({ statusCode: responses.shift() ?? 500 }));
    const sleeps = jest.fn(async () => undefined);
    const events = new StoreEventEmitter();
    const manager = new WebhookManager(events, { httpClient: client, sleep: sleeps, random: () => 0.5 });
    const created = await manager.create({ url: 'http://localhost:12345/hook', events: ['contract.created'] });
    events.emit('contract.created', {});
    await waitFor(() => client.mock.calls.length === 2);
    expect((await manager.history(created.subscription.id))[0]).toMatchObject({ status: 'success', attempts: 2 });
  });

  it.each([408, 425])('retries transient %i responses', async (statusCode) => {
    const responses = [statusCode, 200];
    const client = jest.fn(async () => ({ statusCode: responses.shift() ?? 500 }));
    const events = new StoreEventEmitter();
    const manager = new WebhookManager(events, { httpClient: client, sleep: async () => undefined, random: () => 0.5 });
    const created = await manager.create({ url: 'http://localhost:12345/hook', events: ['contract.created'] });
    events.emit('contract.created', {});
    await waitFor(() => client.mock.calls.length === 2);
    expect((await manager.history(created.subscription.id))[0]).toMatchObject({ status: 'success', attempts: 2 });
  });

  it('treats 404 as a terminal single-attempt failure', async () => {
    const client = jest.fn(async () => ({ statusCode: 404 }));
    const events = new StoreEventEmitter();
    const manager = new WebhookManager(events, { httpClient: client, sleep: async () => undefined, random: () => 0.5 });
    const created = await manager.create({ url: 'http://localhost:12345/hook', events: ['contract.created'] });
    events.emit('contract.created', {});
    await waitFor(() => manager.history(created.subscription.id).every((d) => d.status !== 'pending') && client.mock.calls.length >= 1);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(client).toHaveBeenCalledTimes(1);
    expect((await manager.history(created.subscription.id))[0]).toMatchObject({ status: 'failed', attempts: 1, statusCode: 404 });
  });

  it('honours a numeric Retry-After on 429 up to the 30s cap', async () => {
    const responses = [{ statusCode: 429, headers: { 'retry-after': '120' } }, { statusCode: 200 }];
    const client = jest.fn(async () => responses.shift() ?? { statusCode: 500 });
    const sleeps = jest.fn(async (_ms: number) => undefined);
    const events = new StoreEventEmitter();
    const manager = new WebhookManager(events, { httpClient: client as any, sleep: sleeps, random: () => 0.5 });
    const created = await manager.create({ url: 'http://localhost:12345/hook', events: ['contract.created'] });
    events.emit('contract.created', {});
    await waitFor(() => client.mock.calls.length === 2);
    expect(sleeps.mock.calls[0][0]).toBeLessThanOrEqual(30_000);
    expect((await manager.history(created.subscription.id))[0]).toMatchObject({ status: 'success', attempts: 2 });
  });

  it('supports wildcard subscriptions, bounded history, and secret rotation', async () => {
    const client = jest.fn(async () => ({ statusCode: 200 }));
    const events = new StoreEventEmitter();
    const manager = new WebhookManager(events, { httpClient: client, sleep: async () => undefined, maxHistory: 1 });
    const created = await manager.create({ url: 'http://localhost:12345/hook', events: ['*'] });
    expect(manager.get(created.subscription.id)).not.toHaveProperty('secret');
    events.emit('contract.created', {});
    events.emit('contract.cancelled', {});
    await waitFor(() => client.mock.calls.length === 2);
    expect((await manager.history(created.subscription.id))).toHaveLength(1);
    const rotated = manager.rotateSecret(created.subscription.id);
    expect(rotated.secret).not.toBe(created.secret);
    expect(manager.get(created.subscription.id)).not.toHaveProperty('secret');
  });

  it('filters by contract party and ID and skips events without a contract', async () => {
    const client = jest.fn(async () => ({ statusCode: 200 }));
    const events = new StoreEventEmitter();
    const manager = new WebhookManager(events, { httpClient: client, sleep: async () => undefined });
    const created = await manager.create({ url: 'http://localhost:12345/hook', events: ['*'], filter: { parties: ['client-a'], contractIds: [7] } });
    const contract = (id: number, clientName: string, freelancer: string) => ({ contract: { id, client: clientName, freelancer } });
    events.emit('contract.created', contract(7, 'client-a', 'freelancer'));
    events.emit('contract.created', contract(8, 'client-a', 'freelancer'));
    events.emit('contract.created', contract(7, 'other-client', 'other-freelancer'));
    events.emit('contract.created', { contractId: 7 });
    await waitFor(() => client.mock.calls.length === 1);
    expect(manager.get(created.subscription.id).filter).toEqual({ parties: ['client-a'], contractIds: [7] });
    expect(client).toHaveBeenCalledTimes(1);
  });

  it('does not block the originating mutation on a slow receiver', async () => {
    let resolveDelivery!: () => void;
    const client = jest.fn(() => new Promise<{ statusCode: number }>((resolve) => { resolveDelivery = () => resolve({ statusCode: 200 }); }));
    const events = new StoreEventEmitter();
    const manager = new WebhookManager(events, { httpClient: client });
    await manager.create({ url: 'http://localhost:12345/hook', events: ['contract.created'] });
    const store = new EscrowStore(events);
    const started = Date.now();
    store.create({ client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAKKFYA', freelancer: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAKM5BQ', milestones: [{ amount: 1 }] });
    expect(Date.now() - started).toBeLessThan(100);
    await waitFor(() => client.mock.calls.length === 1);
    resolveDelivery();
  });

  it('emits contract.withdrawn on delete and delivers to contract.withdrawn and * subscriptions', async () => {
    const received: Array<{ url: string; body: { eventType: string; data: { contract: Record<string, unknown> } } }> = [];
    const client = jest.fn(async (url: URL, body: string) => {
      received.push({ url: url.toString(), body: JSON.parse(body) });
      return { statusCode: 200 };
    });
    const events = new StoreEventEmitter();
    const manager = new WebhookManager(events, { httpClient: client, sleep: async () => undefined });
    const specific = await manager.create({ url: 'http://localhost:12345/withdrawn', events: ['contract.withdrawn'] });
    expect(specific.subscription.events).toEqual(['contract.withdrawn']);
    await manager.create({ url: 'http://localhost:12345/all', events: ['*'] });

    const store = new EscrowStore(events);
    const contract = store.create({
      title: 'Logo redesign',
      client: 'GCLIENT1',
      freelancer: 'GFREELANCER1',
      milestones: [{ amount: 100 }],
    });
    await waitFor(() => received.some((r) => r.body.eventType === 'contract.created'));

    store.delete(contract.id, 'GCLIENT1');
    await waitFor(() => received.filter((r) => r.body.eventType === 'contract.withdrawn').length === 2);

    const withdrawnDeliveries = received.filter((r) => r.body.eventType === 'contract.withdrawn');
    expect(withdrawnDeliveries.map((d) => d.url).sort()).toEqual([
      'http://localhost:12345/all',
      'http://localhost:12345/withdrawn',
    ]);
    for (const delivery of withdrawnDeliveries) {
      expect(delivery.body.data.contract).toMatchObject({
        id: contract.id,
        title: 'Logo redesign',
        client: 'GCLIENT1',
        freelancer: 'GFREELANCER1',
      });
    }
  });
});

describe('webhook reserved address ranges', () => {
  const rejectedIpv4 = [
    // Newly prohibited ranges, including their boundaries.
    '192.0.0.1', '192.0.0.255',
    '192.0.2.1', '192.0.2.255',
    '198.18.0.1', '198.19.255.255',
    '198.51.100.1', '198.51.100.255',
    '203.0.113.1', '203.0.113.255',
    '224.0.0.1', '239.255.255.255',
    '240.0.0.1', '255.255.255.254', '255.255.255.255',
    // Existing private/reserved protections.
    '0.0.0.0', '10.0.0.1', '100.64.0.1', '127.0.0.1',
    '169.254.169.254', '172.16.0.1', '172.31.255.255', '192.168.1.1',
  ];

  it.each(rejectedIpv4)('rejects IPv4 %s', async (address) => {
    await expect(validateWebhookUrl(`https://${address}/hook`, false)).rejects.toMatchObject({ code: 'invalid_url' });
  });

  const acceptedIpv4 = [
    '8.8.8.8', '1.1.1.1', '93.184.216.34',
    // Just outside each newly prohibited range.
    '192.0.1.1', '192.0.3.1', '198.17.255.255', '198.20.0.1', '198.51.101.1', '203.0.114.1', '223.255.255.255',
  ];

  it.each(acceptedIpv4)('keeps public IPv4 %s accepted', async (address) => {
    await expect(validateWebhookUrl(`https://${address}/hook`, false)).resolves.toBeInstanceOf(URL);
  });

  const rejectedIpv6 = [
    // Newly prohibited ranges: multicast, site-local, NAT64, plus compressed/expanded equivalents.
    '[ff00::]', '[ff02::1]', '[ffff::1]',
    '[fec0::1]', '[feff:ffff:ffff:ffff:ffff:ffff:ffff:ffff]',
    '[64:ff9b::1]', '[64:ff9b::192.0.2.1]', '[0064:ff9b:0000:0000:0000:0000:0000:0001]',
    // Boundary neighbours of the link-local and site-local blocks.
    '[fe80::1]', '[febf:ffff::1]',
    // IPv4-mapped and IPv4-compatible bypass attempts.
    '[::ffff:127.0.0.1]', '[::ffff:10.0.0.1]', '[::ffff:192.168.0.1]', '[::ffff:169.254.169.254]',
    '[0:0:0:0:0:ffff:7f00:1]', '[::ffff:7f00:1]', '[::7f00:1]',
    // Existing protections.
    '[::]', '[::1]', '[fc00::1]', '[fd12:3456::1]', '[2001:db8::1]',
  ];

  it.each(rejectedIpv6)('rejects IPv6 %s', async (address) => {
    await expect(validateWebhookUrl(`https://${address}/hook`, false)).rejects.toMatchObject({ code: 'invalid_url' });
  });

  const acceptedIpv6 = [
    '[2606:4700:4700::1111]', '[2001:4860:4860::8888]', '[2a00:1450:4001:80f::200e]', '[::ffff:8.8.8.8]',
  ];

  it.each(acceptedIpv6)('keeps public IPv6 %s accepted', async (address) => {
    await expect(validateWebhookUrl(`https://${address}/hook`, false)).resolves.toBeInstanceOf(URL);
  });

  it('rejects hostnames whose DNS results are prohibited addresses', async () => {
    const resolved: Array<{ address: string; family: number }> = [
      { address: '224.0.0.1', family: 4 },
      { address: '198.51.100.7', family: 4 },
      { address: 'ff02::1', family: 6 },
      { address: 'fec0::1', family: 6 },
      { address: '64:ff9b::1', family: 6 },
      { address: '::ffff:10.0.0.1', family: 6 },
    ];
    for (const record of resolved) {
      lookupMock.mockResolvedValueOnce([record]);
      await expect(validateWebhookUrl('https://webhooks.example.com/hook', false)).rejects.toMatchObject({ code: 'invalid_url' });
    }
  });

  it('accepts a hostname when every DNS result is public', async () => {
    lookupMock.mockResolvedValueOnce([
      { address: '93.184.216.34', family: 4 },
      { address: '2606:4700:4700::1111', family: 6 },
    ]);
    await expect(validateWebhookUrl('https://webhooks.example.com/hook', false)).resolves.toMatchObject({
      hostname: 'webhooks.example.com',
      addresses: ['93.184.216.34', '2606:4700:4700::1111'],
    });
  });

  it('fails safely for malformed IP literals', async () => {
    await expect(validateWebhookUrl('https://[not-an-ip]/hook', false)).rejects.toMatchObject({ code: 'invalid_url' });
    await expect(validateWebhookUrl('https://[::gggg]/hook', false)).rejects.toMatchObject({ code: 'invalid_url' });
    lookupMock.mockRejectedValueOnce(new Error('ENOTFOUND'));
    await expect(validateWebhookUrl('https://999.999.999.999/hook', false)).rejects.toMatchObject({ code: 'invalid_url' });
  });

  it('rejects a hostname whose DNS lookup fails', async () => {
    lookupMock.mockRejectedValueOnce(new Error('ENOTFOUND'));
    await expect(validateWebhookUrl('https://does-not-exist.example/hook', false)).rejects.toMatchObject({ code: 'invalid_url' });
  });
});

describe('webhook delivery history', () => {
  const build = async (statuses: Array<'success' | 'failed'>) => {
    let clock = 0;
    const responses = [...statuses];
    const client = jest.fn(async () => ({ statusCode: responses.shift() === 'failed' ? 400 : 200 }));
    const events = new StoreEventEmitter();
    const manager = new WebhookManager(events, {
      httpClient: client,
      sleep: async () => undefined,
      now: () => (clock += 1000),
    });
    const created = await manager.create({ url: 'http://localhost:12345/hook', events: ['*'] });
    const id = created.subscription.id;
    const eventIds = statuses.map(() => events.emit('contract.created', {}).eventId);
    await waitFor(() => {
      const history = manager.history(id, { limit: statuses.length });
      return history.length === statuses.length && history.every((delivery) => delivery.status !== 'pending');
    });
    return { manager, id, eventIds };
  };

  it('returns the newest 50 deliveries by default, newest first', async () => {
    const { manager, id, eventIds } = await build(Array.from({ length: 60 }, () => 'success' as const));
    const history = manager.history(id);
    expect(history).toHaveLength(50);
    expect(history[0].eventId).toBe(eventIds[59]);
    expect(history[49].eventId).toBe(eventIds[10]);
    const timestamps = history.map((delivery) => Date.parse(delivery.createdAt));
    expect([...timestamps].sort((a, b) => b - a)).toEqual(timestamps);
  });

  it('honours explicit limits of 1 and 100 without ever returning more than requested', async () => {
    const { manager, id, eventIds } = await build(Array.from({ length: 120 }, () => 'success' as const));
    const single = manager.history(id, { limit: 1 });
    expect(single).toHaveLength(1);
    expect(single[0].eventId).toBe(eventIds[119]);
    const hundred = manager.history(id, { limit: 100 });
    expect(hundred).toHaveLength(100);
    expect(hundred[0].eventId).toBe(eventIds[119]);
    expect(hundred[99].eventId).toBe(eventIds[20]);
  });

  it('filters by status before limiting and returns the newest matching records', async () => {
    const statuses: Array<'success' | 'failed'> = Array.from({ length: 20 }, (_, i) => (i >= 18 ? 'failed' : 'success'));
    const { manager, id, eventIds } = await build(statuses);
    const failed = manager.history(id, { status: 'failed', limit: 2 });
    expect(failed.map((delivery) => delivery.eventId)).toEqual([eventIds[19], eventIds[18]]);
    expect(failed.every((delivery) => delivery.status === 'failed')).toBe(true);
    // A naive limit-then-filter would find no successes in the newest two records.
    const successes = manager.history(id, { status: 'success', limit: 2 });
    expect(successes.map((delivery) => delivery.eventId)).toEqual([eventIds[17], eventIds[16]]);
    expect(manager.history(id, { status: 'success', limit: 100 })).toHaveLength(18);
  });

  it('filters pending deliveries while they are still in flight', async () => {
    let release!: () => void;
    const client = jest.fn(() => new Promise<{ statusCode: number }>((resolve) => { release = () => resolve({ statusCode: 200 }); }));
    const events = new StoreEventEmitter();
    const manager = new WebhookManager(events, { httpClient: client, sleep: async () => undefined });
    const created = await manager.create({ url: 'http://localhost:12345/hook', events: ['*'] });
    const id = created.subscription.id;
    events.emit('contract.created', {});
    await waitFor(() => manager.history(id, { status: 'pending' }).length === 1);
    expect(manager.history(id, { status: 'success' })).toEqual([]);
    release();
    await waitFor(() => manager.history(id).every((delivery) => delivery.status === 'success'));
  });

  it('returns an empty history when there are no deliveries and 404 for unknown subscriptions', async () => {
    const manager = new WebhookManager(new StoreEventEmitter());
    const created = await manager.create({ url: 'http://localhost:12345/hook', events: ['*'] });
    expect(manager.history(created.subscription.id)).toEqual([]);
    expect(() => manager.history('missing-subscription')).toThrow();
    expect(() => manager.history('missing-subscription', { status: 'failed', limit: 1 })).toThrow();
  });
});

describe('webhook management routes', () => {
  const token = 'test-admin-token';
  const auth = { Authorization: `Bearer ${token}` };

  beforeEach(() => { process.env.WEBHOOK_ADMIN_TOKEN = token; });
  afterEach(() => { delete process.env.WEBHOOK_ADMIN_TOKEN; });

  it('requires the configured token, returns one-time secrets, and supports CRUD/rotation/history', async () => {
    const app = createApp({ store: new EscrowStore() });
    const unauth = await request(app).get('/api/v1/webhook-subscriptions');
    expect(unauth.status).toBe(401);
    expect(unauth.headers['cache-control']).toBe('no-store');
    expect(unauth.headers['pragma']).toBe('no-cache');
    const created = await request(app).post('/api/v1/webhook-subscriptions').set(auth).send({ url: 'http://localhost:12345/hook', events: ['*'] }).expect(201);
    expect(created.body.secret).toMatch(/^whsec_/);
    expect(created.headers['cache-control']).toBe('no-store');
    expect(created.headers['pragma']).toBe('no-cache');
    const id = created.body.id;
    const fetched = await request(app).get(`/api/v1/webhook-subscriptions/${id}`).set(auth).expect(200);
    expect(fetched.body).not.toHaveProperty('secret');
    expect(fetched.headers['cache-control']).toBe('no-store');
    await request(app).patch(`/api/v1/webhook-subscriptions/${id}`).set(auth).send({ active: false }).expect(200);
    const rotated = await request(app).post(`/api/v1/webhook-subscriptions/${id}/rotate-secret`).set(auth).expect(200);
    expect(rotated.headers['cache-control']).toBe('no-store');
    await request(app).get(`/api/v1/webhook-subscriptions/${id}/deliveries`).set(auth).expect(200);
    await request(app).delete(`/api/v1/webhook-subscriptions/${id}`).set(auth).expect(200);
  });

  it('accepts, returns, updates, clears, and validates subscription filters', async () => {
    const app = createApp({ store: new EscrowStore() });
    const created = await request(app).post('/api/v1/webhook-subscriptions').set(auth).send({ url: 'http://localhost:12345/hook', events: ['*'], filter: { parties: ['client-a'] } }).expect(201);
    const id = created.body.id;
    expect(created.body.filter).toEqual({ parties: ['client-a'] });
    expect((await request(app).get(`/api/v1/webhook-subscriptions/${id}`).set(auth).expect(200)).body.filter).toEqual({ parties: ['client-a'] });
    const updated = await request(app).patch(`/api/v1/webhook-subscriptions/${id}`).set(auth).send({ filter: { contractIds: [7] } }).expect(200);
    expect(updated.body.filter).toEqual({ contractIds: [7] });
    expect((await request(app).patch(`/api/v1/webhook-subscriptions/${id}`).set(auth).send({ filter: null }).expect(200)).body).not.toHaveProperty('filter');
    for (const filter of [{ parties: [] }, { parties: Array.from({ length: 51 }, (_, i) => `p${i}`) }, { contractIds: [0] }, { contractIds: ['7'] }, { foo: ['bar'] }, {}]) {
      await request(app).post('/api/v1/webhook-subscriptions').set(auth).send({ url: 'http://localhost:12345/hook', events: ['*'], filter }).expect(400).expect(({ body }) => expect(body.error).toBe('invalid_filter'));
      await request(app).patch(`/api/v1/webhook-subscriptions/${id}`).set(auth).send({ filter }).expect(400).expect(({ body }) => expect(body.error).toBe('invalid_filter'));
    }
  });

  it('returns 404 when token configuration is unset and rejects malformed requests', async () => {
    delete process.env.WEBHOOK_ADMIN_TOKEN;
    await request(createApp({ store: new EscrowStore() })).get('/api/v1/webhook-subscriptions').expect(404);
    process.env.WEBHOOK_ADMIN_TOKEN = token;
    const app = createApp({ store: new EscrowStore() });
    await request(app).post('/api/v1/webhook-subscriptions').set(auth).send({ url: 'https://127.0.0.1/hook', events: ['*'] }).expect(400);
    await request(app).post('/api/v1/webhook-subscriptions').set(auth).send({ url: 'http://localhost:12345/hook', events: ['unknown.event'] }).expect(400);
  });

  it('validates delivery history limit and status query parameters', async () => {
    const app = createApp({ store: new EscrowStore() });
    const created = await request(app).post('/api/v1/webhook-subscriptions').set(auth).send({ url: 'http://localhost:12345/hook', events: ['*'] }).expect(201);
    const url = `/api/v1/webhook-subscriptions/${created.body.id}/deliveries`;
    expect((await request(app).get(url).set(auth).expect(200)).body).toEqual({ data: [] });
    await request(app).get(`${url}?limit=1`).set(auth).expect(200);
    await request(app).get(`${url}?limit=100`).set(auth).expect(200);
    for (const status of ['pending', 'success', 'failed']) {
      await request(app).get(`${url}?status=${status}`).set(auth).expect(200);
    }
    for (const invalid of ['0', '-1', '101', '1.5', 'abc', '', '1e2']) {
      const response = await request(app).get(`${url}?limit=${encodeURIComponent(invalid)}`).set(auth).expect(400);
      expect(response.body.error).toBe('invalid_limit');
    }
    const repeated = await request(app).get(`${url}?limit=1&limit=2`).set(auth).expect(400);
    expect(repeated.body.error).toBe('invalid_limit');
    for (const invalid of ['bogus', 'SUCCESS', '']) {
      const response = await request(app).get(`${url}?status=${encodeURIComponent(invalid)}`).set(auth).expect(400);
      expect(response.body.error).toBe('invalid_status');
    }
    const repeatedStatus = await request(app).get(`${url}?status=success&status=failed`).set(auth).expect(400);
    expect(repeatedStatus.body.error).toBe('invalid_status');
    await request(app).get('/api/v1/webhook-subscriptions/missing/deliveries').set(auth).expect(404);
  });

  it('serves a valid OpenAPI 3.0.3 document', async () => {
    const response = await request(createApp({ store: new EscrowStore() })).get('/openapi.json').expect(200);
    expect(response.body.openapi).toBe('3.0.3');
    expect(response.body.paths['/api/v1/webhook-subscriptions']).toBeDefined();
    expect(response.body.components.schemas.WebhookSubscription.properties).toMatchObject({
      consecutiveFailures: { type: 'integer', minimum: 0, default: 0 },
      disabledReason: { type: 'string', enum: ['consecutive_failures'] },
    });
    expect(response.body.paths['/api/v1/webhook-subscriptions/{id}'].patch.requestBody.content['application/json'].schema.properties.active)
      .toMatchObject({ type: 'boolean' });
  });

  it('documents the delivery history limit and status query parameters', async () => {
    const response = await request(createApp({ store: new EscrowStore() })).get('/openapi.json').expect(200);
    const operation = response.body.paths['/api/v1/webhook-subscriptions/{id}/deliveries'].get;
    const limit = operation.parameters.find((parameter: { name: string }) => parameter.name === 'limit');
    expect(limit).toMatchObject({ in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 100, default: 50 } });
    const status = operation.parameters.find((parameter: { name: string }) => parameter.name === 'status');
    expect(status).toMatchObject({ in: 'query', required: false, schema: { type: 'string', enum: ['pending', 'success', 'failed'] } });
    expect(operation.responses['400']).toBeDefined();
  });
});

describe('webhook redelivery', () => {
  const failThenSucceed = async (firstStatus = 400) => {
    const calls: Array<{ body: string; headers: Record<string, string> }> = [];
    const statuses = [firstStatus];
    const client = jest.fn(async (_url: URL, body: string, headers: Record<string, string>) => {
      calls.push({ body, headers });
      return { statusCode: statuses.shift() ?? 200 };
    });
    const events = new StoreEventEmitter();
    const manager = new WebhookManager(events, { httpClient: client, sleep: async () => undefined, random: () => 0.5 });
    const created = await manager.create({ url: 'http://localhost:12345/hook', events: ['*'] });
    const id = created.subscription.id;
    const event = events.emit('contract.created', { contract: { id: 1 } });
    await waitFor(() => manager.history(id)[0]?.status === 'failed');
    return { manager, id, event, calls, secret: created.secret };
  };

  it('re-sends the original payload with the same X-Event-ID and a fresh X-Delivery-ID', async () => {
    const { manager, id, event, calls, secret } = await failThenSucceed();
    const original = manager.history(id)[0];
    const redelivery = manager.redeliver(id, original.id);
    expect(redelivery).toMatchObject({ eventId: event.eventId, eventType: 'contract.created', status: 'pending', redeliveryOf: original.id });
    expect(redelivery.id).not.toBe(original.id);
    await waitFor(() => manager.history(id)[0]?.status === 'success');
    expect(calls).toHaveLength(2);
    expect(calls[1].body).toBe(calls[0].body);
    expect(JSON.parse(calls[1].body)).toEqual(event);
    expect(calls[1].headers['X-Event-ID']).toBe(event.eventId);
    expect(calls[1].headers['X-Delivery-ID']).toBe(redelivery.id);
    expect(calls[1].headers['X-Delivery-ID']).not.toBe(calls[0].headers['X-Delivery-ID']);
    expect(verifyWebhookSignature(secret, calls[1].headers, calls[1].body, Number.MAX_SAFE_INTEGER)).toBe(true);
    const history = manager.history(id);
    expect(history.map((delivery) => delivery.status)).toEqual(['success', 'failed']);
    for (const delivery of history) {
      expect(delivery).not.toHaveProperty('payload');
      expect(JSON.stringify(delivery)).not.toContain('"contract"');
    }
  });

  it('allows redelivering a successful delivery', async () => {
    const { manager, id, calls } = await failThenSucceed();
    manager.redeliver(id, manager.history(id)[0].id);
    await waitFor(() => manager.history(id)[0]?.status === 'success');
    manager.redeliver(id, manager.history(id)[0].id);
    await waitFor(() => calls.length === 3);
  });

  it('rejects pending deliveries with 409', async () => {
    let release: (value: { statusCode: number }) => void = () => undefined;
    const client = jest.fn(() => new Promise<{ statusCode: number }>((resolve) => { release = resolve; }));
    const events = new StoreEventEmitter();
    const manager = new WebhookManager(events, { httpClient: client, sleep: async () => undefined });
    const created = await manager.create({ url: 'http://localhost:12345/hook', events: ['*'] });
    events.emit('contract.created', {});
    await waitFor(() => client.mock.calls.length === 1);
    const pending = manager.history(created.subscription.id)[0];
    expect(pending.status).toBe('pending');
    expect(() => manager.redeliver(created.subscription.id, pending.id)).toThrow(expect.objectContaining({ status: 409, code: 'delivery_pending' }));
    release({ statusCode: 200 });
  });

  it('returns 404 for unknown subscriptions, unknown deliveries and deliveries of another subscription', async () => {
    const { manager, id } = await failThenSucceed();
    const other = await manager.create({ url: 'http://localhost:12345/other', events: ['contract.cancelled'] });
    const deliveryId = manager.history(id)[0].id;
    expect(() => manager.redeliver('missing', deliveryId)).toThrow(expect.objectContaining({ status: 404, code: 'webhook_not_found' }));
    expect(() => manager.redeliver(id, 'missing')).toThrow(expect.objectContaining({ status: 404, code: 'webhook_delivery_not_found' }));
    expect(() => manager.redeliver(other.subscription.id, deliveryId)).toThrow(expect.objectContaining({ status: 404, code: 'webhook_delivery_not_found' }));
  });

  it('keeps pending deliveries when trimming terminal history', async () => {
    let calls = 0;
    const client = jest.fn(async () => ({ statusCode: ++calls === 1 ? 500 : 200 }));
    const events = new StoreEventEmitter();
    const manager = new WebhookManager(events, {
      httpClient: client,
      sleep: async () => undefined,
      maxHistory: 1,
      queueRetriesOnly: true,
    });
    const created = await manager.create({ url: 'http://localhost:12345/hook', events: ['*'] });
    const id = created.subscription.id;
    events.emit('contract.created', {});
    await waitFor(() => manager.history(id)[0]?.status === 'pending');
    const pendingId = manager.history(id)[0].id;
    events.emit('contract.cancelled', {});
    events.emit('contract.created', {});
    await waitFor(() => client.mock.calls.length === 3);
    const history = manager.history(id);
    expect(history.map((d) => d.id)).toContain(pendingId);
    expect(history.filter((d) => d.status !== 'pending')).toHaveLength(1);
  });

  it('drops stored payloads together with trimmed history', async () => {
    const client = jest.fn(async () => ({ statusCode: 400 }));
    const events = new StoreEventEmitter();
    const manager = new WebhookManager(events, { httpClient: client, sleep: async () => undefined, maxHistory: 1 });
    const created = await manager.create({ url: 'http://localhost:12345/hook', events: ['*'] });
    const id = created.subscription.id;
    events.emit('contract.created', {});
    await waitFor(() => manager.history(id)[0]?.status === 'failed');
    const first = manager.history(id)[0].id;
    events.emit('contract.cancelled', {});
    await waitFor(() => manager.history(id).length === 1 && manager.history(id)[0].id !== first && manager.history(id)[0].status === 'failed');
    expect(() => manager.redeliver(id, first)).toThrow(expect.objectContaining({ status: 404 }));
  });

  describe('POST /api/v1/webhook-subscriptions/:id/deliveries/:deliveryId/redeliver', () => {
    const token = 'test-admin-token';
    const auth = { Authorization: `Bearer ${token}` };
    beforeEach(() => { process.env.WEBHOOK_ADMIN_TOKEN = token; });
    afterEach(() => { delete process.env.WEBHOOK_ADMIN_TOKEN; });

    it('redelivers a failed delivery and enforces auth, 404 and the payload-free history', async () => {
      const received: Array<{ body: string; headers: http.IncomingHttpHeaders }> = [];
      const statuses = [400];
      const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => { received.push({ body, headers: req.headers }); res.statusCode = statuses.shift() ?? 200; res.end(); });
      });
      await new Promise<void>((resolve) => server.listen(0, 'localhost', resolve));
      try {
        const port = (server.address() as { port: number }).port;
        const store = new EscrowStore();
        const app = createApp({ store });
        const created = await request(app).post('/api/v1/webhook-subscriptions').set(auth).send({ url: `http://localhost:${port}/hook`, events: ['contract.created'] }).expect(201);
        const id = created.body.id as string;
        store.create({ client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAKKFYA', freelancer: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAKM5BQ', milestones: [{ amount: 1 }] });
        let history: request.Response | undefined;
        await waitFor(() => received.length === 1);
        for (let i = 0; i < 50; i += 1) {
          history = await request(app).get(`/api/v1/webhook-subscriptions/${id}/deliveries`).set(auth);
          if (history.body.data[0]?.status === 'failed') break;
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        const original = history!.body.data[0];
        expect(original.status).toBe('failed');
        expect(original).not.toHaveProperty('payload');
        expect(JSON.stringify(history!.body)).not.toContain('freelancer');

        const path = `/api/v1/webhook-subscriptions/${id}/deliveries/${original.id}/redeliver`;
        await request(app).post(path).expect(401);
        await request(app).post(path).set('Authorization', 'Bearer wrong').expect(401);
        await request(app).post(`/api/v1/webhook-subscriptions/${id}/deliveries/unknown/redeliver`).set(auth).expect(404);
        await request(app).post(`/api/v1/webhook-subscriptions/unknown/deliveries/${original.id}/redeliver`).set(auth).expect(404);

        const redelivered = await request(app).post(path).set(auth).expect(202);
        expect(redelivered.headers['cache-control']).toBe('no-store');
        expect(redelivered.body).toMatchObject({ eventId: original.eventId, redeliveryOf: original.id, status: 'pending' });
        await waitFor(() => received.length === 2);
        expect(received[1].body).toBe(received[0].body);
        expect(received[1].headers['x-event-id']).toBe(received[0].headers['x-event-id']);
        expect(received[1].headers['x-delivery-id']).toBe(redelivered.body.id);
        expect(received[1].headers['x-delivery-id']).not.toBe(received[0].headers['x-delivery-id']);

        delete process.env.WEBHOOK_ADMIN_TOKEN;
        await request(app).post(path).set(auth).expect(404);
      } finally {
        await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      }
    });
  });
});

describe('contract.updated and reputation.updated events', () => {
  const setup = () => {
    const events = new StoreEventEmitter();
    const seen: Array<{ eventType: string; data: Record<string, unknown> }> = [];
    events.on((value) => seen.push({ eventType: value.eventType, data: value.data }));
    let nowMs = Date.parse('2026-01-01T00:00:00.000Z');
    const store = new EscrowStore({ events, clock: () => new Date(nowMs) });
    return { store, seen, advance: (ms: number) => { nowMs += ms; } };
  };

  it('emits contract.updated exactly once per edit, with the public contract and revision', () => {
    const { store, seen } = setup();
    const contract = store.create({ client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAKKFYA', freelancer: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAKM5BQ', milestones: [{ amount: 1 }] });
    seen.length = 0;
    store.edit(contract.id, { client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAKKFYA', title: 'Renamed' });
    expect(seen).toHaveLength(1);
    expect(seen[0].eventType).toBe('contract.updated');
    expect(seen[0].data.contract).toMatchObject({ id: contract.id, title: 'Renamed', revision: contract.revision + 1 });
    expect(seen[0].data.revision).toMatchObject({ revision: contract.revision + 1, changes: [{ field: 'title', to: 'Renamed' }] });
  });

  it('emits contract.updated exactly once per deadline extension, without a revision', () => {
    const { store, seen } = setup();
    const contract = store.create({ client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAKKFYA', freelancer: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAKM5BQ', milestones: [{ amount: 1 }] });
    seen.length = 0;
    const later = new Date(Date.parse(contract.fundingDeadline!) + 86_400_000).toISOString();
    const updated = store.extendDeadline(contract.id, 'client', later);
    expect(seen).toHaveLength(1);
    expect(seen[0].eventType).toBe('contract.updated');
    expect(seen[0].data).not.toHaveProperty('revision');
    expect(seen[0].data.contract).toMatchObject({ id: contract.id, fundingDeadline: updated.fundingDeadline });
  });

  it('does not emit contract.updated when an edit or extension fails', () => {
    const { store, seen } = setup();
    const contract = store.create({ client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAKKFYA', freelancer: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAKM5BQ', milestones: [{ amount: 1 }] });
    seen.length = 0;
    expect(() => store.edit(contract.id, { client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAMLMLM', title: 'x' })).toThrow();
    expect(() => store.edit(contract.id, { client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAKKFYA' })).toThrow();
    expect(() => store.extendDeadline(contract.id, 'intruder', '2026-01-10T00:00:00.000Z')).toThrow();
    expect(() => store.extendDeadline(contract.id, 'client', 'not-a-date')).toThrow();
    store.deposit(contract.id, 1);
    seen.length = 0;
    expect(() => store.edit(contract.id, { client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAKKFYA', title: 'x' })).toThrow();
    expect(seen).toEqual([]);
  });

  it('emits reputation.updated with the reviewee reputation for a freelancer-to-client review', () => {
    const { store, seen } = setup();
    const contract = store.create({ client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAKKFYA', freelancer: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAKM5BQ', milestones: [{ amount: 1 }] });
    store.deposit(contract.id, 1);
    store.release(contract.id, 0);
    seen.length = 0;
    expect(() => store.createReview(contract.id, { reviewer: 'intruder', rating: 5 })).toThrow();
    expect(() => store.createReview(contract.id, { reviewer: 'freelancer', rating: 9 })).toThrow();
    expect(seen).toEqual([]);
    store.createReview(contract.id, { reviewer: 'freelancer', rating: 4 });
    expect(seen.map((event) => event.eventType)).toEqual(['reputation.updated']);
    expect(seen[0].data.review).toMatchObject({ reviewer: 'freelancer', reviewee: 'client', role: 'freelancer_to_client', rating: 4 });
    expect(seen[0].data.reputation).toMatchObject({ address: 'client', asClient: { completedContracts: 1, averageRating: 4 } });
    expect(seen[0].data.contract).toMatchObject({ id: contract.id });
    expect(() => store.createReview(contract.id, { reviewer: 'freelancer', rating: 4 })).toThrow();
    expect(seen).toHaveLength(1);
  });

  it('keeps rate() on reputation.issued only', () => {
    const { store, seen } = setup();
    const contract = store.create({ client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAKKFYA', freelancer: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAKM5BQ', milestones: [{ amount: 1 }] });
    store.deposit(contract.id, 1);
    store.release(contract.id, 0);
    seen.length = 0;
    store.rate(contract.id, 5);
    expect(seen.map((event) => event.eventType)).toEqual(['reputation.issued']);
  });

  it('never includes dispute reasons in contract.updated or reputation.updated payloads', () => {
    const { store, seen } = setup();
    const contract = store.create({ client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAKKFYA', freelancer: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAKM5BQ', milestones: [{ amount: 2 }] });
    store.deposit(contract.id, 2);
    store.openDispute(contract.id, 'client', 'secret-dispute-reason');
    store.resolveDispute(contract.id, 1);
    seen.length = 0;
    store.createReview(contract.id, { reviewer: 'freelancer', rating: 3 });
    const other = store.create({ client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAKKFYA', freelancer: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAKM5BQ', milestones: [{ amount: 1 }] });
    store.edit(other.id, { client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAKKFYA', title: 'Edited' });
    expect(seen.map((event) => event.eventType)).toEqual(['reputation.updated', 'contract.created', 'contract.updated']);
    expect(JSON.stringify(seen)).not.toContain('secret-dispute-reason');
  });

  it('delivers contract.updated and reputation.updated over HTTP routes exactly once', async () => {
    const events = new StoreEventEmitter();
    const seen: string[] = [];
    events.on((value) => seen.push(value.eventType));
    const store = new EscrowStore(events);
    const app = createApp({ store });
    const created = await request(app).post('/api/v1/contracts').send({ client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHMCP3', freelancer: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHOKHL', milestones: [{ amount: 1 }] }).expect(201);
    seen.length = 0;
    await request(app).patch(`/api/v1/contracts/${created.body.id}`).send({ client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHMCP3', title: 'New title' }).expect(200);
    expect(seen).toEqual(['contract.updated']);
    await request(app).patch(`/api/v1/contracts/${created.body.id}`).send({ client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAJVK6H', title: 'Nope' }).expect(403);
    expect(seen).toEqual(['contract.updated']);
  });
});

describe('secret rotation grace period and dual-signing (Issue #1692)', () => {
  it('dual-signs deliveries during rotation grace period and allows verification with old and new secret', async () => {
    let capturedHeaders: Record<string, string> = {};
    let capturedBody = '';
    const client = jest.fn(async (_url: any, body: any, headers: any) => {
      capturedHeaders = headers;
      capturedBody = body;
      return { statusCode: 200 };
    });
    const events = new StoreEventEmitter();
    const manager = new WebhookManager(events, { httpClient: client, sleep: async () => undefined });
    const { subscription, secret: originalSecret } = await manager.create({ url: 'http://localhost:12345/hook', events: ['*'] });

    // Rotate with 3600 seconds grace period
    const { secret: newSecret, subscription: updatedSub } = manager.rotateSecret(subscription.id, 3600);
    expect(newSecret).not.toBe(originalSecret);
    expect(updatedSub.previousExpiresAt).toBeDefined();

    // Trigger delivery
    events.emit('contract.created', { contractId: 1 });
    await waitFor(() => client.mock.calls.length === 1);

    const sigHeader = capturedHeaders['X-Signature'];
    expect(sigHeader).toBeDefined();
    // Signature header should contain both signatures separated by comma
    expect(sigHeader.split(',')).toHaveLength(2);

    // Both new and original secrets verify the payload
    expect(verifyWebhookSignature(newSecret, capturedHeaders, capturedBody)).toBe(true);
    expect(verifyWebhookSignature(originalSecret, capturedHeaders, capturedBody)).toBe(true);
    expect(verifyWebhookSignature('wrong_secret', capturedHeaders, capturedBody)).toBe(false);
  });

  it('drops previous secret once grace period expires', async () => {
    let capturedHeaders: Record<string, string> = {};
    let capturedBody = '';
    const client = jest.fn(async (_url: any, body: any, headers: any) => {
      capturedHeaders = headers;
      capturedBody = body;
      return { statusCode: 200 };
    });
    const events = new StoreEventEmitter();
    const manager = new WebhookManager(events, { httpClient: client, sleep: async () => undefined });
    const { subscription, secret: originalSecret } = await manager.create({ url: 'http://localhost:12345/hook', events: ['*'] });

    // Rotate with 0 grace period (immediate expiry)
    const { secret: newSecret } = manager.rotateSecret(subscription.id, 0);

    events.emit('contract.created', { contractId: 1 });
    await waitFor(() => client.mock.calls.length === 1);

    const sigHeader = capturedHeaders['X-Signature'];
    expect(sigHeader.split(',')).toHaveLength(1);
    expect(verifyWebhookSignature(newSecret, capturedHeaders, capturedBody)).toBe(true);
    expect(verifyWebhookSignature(originalSecret, capturedHeaders, capturedBody)).toBe(false);
  });

  it('enforces 7-day maximum grace cap and never exposes previousSecret', async () => {
    const events = new StoreEventEmitter();
    const manager = new WebhookManager(events);
    const { subscription } = await manager.create({ url: 'http://localhost:12345/hook', events: ['*'] });

    // Request 30 days, should cap at 7 days (604800s)
    const now = Date.now();
    const rotated = manager.rotateSecret(subscription.id, 30 * 86400);
    expect(rotated.subscription).not.toHaveProperty('previousSecret');
    expect(manager.get(subscription.id)).not.toHaveProperty('previousSecret');

    const expiresAtMs = new Date(rotated.subscription.previousExpiresAt!).getTime();
    const diffSeconds = Math.round((expiresAtMs - now) / 1000);
    expect(diffSeconds).toBeLessThanOrEqual(604800);
    expect(diffSeconds).toBeGreaterThanOrEqual(604790);
  });
});

describe('on-chain event delivery and filtering (Issue #1710)', () => {
  it('delivers chain.event to subscribers filtering by escrowId', async () => {
    const client = jest.fn(async () => ({ statusCode: 200 }));
    const events = new StoreEventEmitter();
    const manager = new WebhookManager(events, { httpClient: client, sleep: async () => undefined });

    await manager.create({
      url: 'http://localhost:12345/hook',
      events: ['chain.event'],
      filter: { escrowId: ['ESCROW_TARGET_1', 'ESCROW_TARGET_2'] },
    });

    // Emit matching chain event
    events.emit('chain.event', { escrowId: 'ESCROW_TARGET_1', event: { id: 'evt-1' } });
    await waitFor(() => client.mock.calls.length === 1);

    // Emit non-matching chain event
    events.emit('chain.event', { escrowId: 'ESCROW_OTHER', event: { id: 'evt-2' } });
    // Emit non-chain event
    events.emit('contract.created', { contract: { id: 1 } });

    // Brief wait to ensure no extra invocations occurred
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(client).toHaveBeenCalledTimes(1);
  });
});

describe('persisted due queue retry runner (Issue #1716)', () => {
  it('schedules retries and processes due deliveries with processDue', async () => {
    let callCount = 0;
    const client = jest.fn(async () => {
      callCount++;
      if (callCount <= 1) {
        return { statusCode: 500 };
      }
      return { statusCode: 200 };
    });

    const events = new StoreEventEmitter();
    const manager = new WebhookManager(events, {
      httpClient: client,
      queueRetriesOnly: true,
      random: () => 0.5,
    });

    const created = await manager.create({ url: 'http://localhost:12345/hook', events: ['*'] });
    events.emit('contract.created', {});

    // Initial attempt fails and schedules nextAttemptAt
    await waitFor(() => client.mock.calls.length === 1);
    const history1 = await manager.history(created.subscription.id);
    expect(history1).toHaveLength(1);
    expect(history1[0].status).toBe('pending');
    expect(history1[0].attempts).toBe(1);
    expect(history1[0].nextAttemptAt).toBeDefined();

    // Advance time past nextAttemptAt and process due queue
    const futureTime = new Date(history1[0].nextAttemptAt!).getTime() + 1000;
    const result = await manager.processDue(futureTime);
    expect(result.processed).toBe(1);
    expect(result.succeeded).toBe(1);
    expect(result.failed).toBe(0);

    const history2 = await manager.history(created.subscription.id);
    expect(history2[0].status).toBe('success');
    expect(history2[0].attempts).toBe(2);
    expect(history2[0].nextAttemptAt).toBeNull();
  });

  it('does not process deliveries whose nextAttemptAt is in the future', async () => {
    const client = jest.fn(async () => ({ statusCode: 500 }));
    const events = new StoreEventEmitter();
    const manager = new WebhookManager(events, {
      httpClient: client,
      queueRetriesOnly: true,
      random: () => 0.5,
    });

    await manager.create({ url: 'http://localhost:12345/hook', events: ['*'] });
    events.emit('contract.created', {});
    await waitFor(() => client.mock.calls.length === 1);

    // Call processDue at current time (before nextAttemptAt)
    const result = await manager.processDue(Date.now() - 10_000);
    expect(result.processed).toBe(0);
    expect(result.remaining).toBe(0);
    expect(result.timedOut).toBe(false);
  });

  it('bounds processDue by limit, processes oldest due deliveries first, and reports remaining', async () => {
    let clock = Date.parse('2026-01-01T00:00:00.000Z');
    let failInitial = true;
    const deliveredEventIds: string[] = [];
    const client = jest.fn(async (_url: URL, body: string) => {
      if (failInitial) return { statusCode: 500 };
      deliveredEventIds.push(JSON.parse(body).eventId);
      return { statusCode: 200 };
    });

    const events = new StoreEventEmitter();
    const manager = new WebhookManager(events, {
      httpClient: client,
      queueRetriesOnly: true,
      random: () => 0.5,
      now: () => clock,
    });

    const created = await manager.create({ url: 'http://localhost:12345/hook', events: ['*'] });
    const emittedIds: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      clock += 1000;
      emittedIds.push(events.emit('contract.created', { seq: i }).eventId);
      await waitFor(() => client.mock.calls.length === i + 1);
    }

    // Advance clock past all nextAttemptAt timestamps and switch to succeeding.
    clock += 60_000;
    failInitial = false;

    const firstBatch = await manager.processDue({ limit: 2 });
    expect(firstBatch).toEqual({
      processed: 2,
      succeeded: 2,
      failed: 0,
      remaining: 3,
      timedOut: false,
    });
    expect(deliveredEventIds).toEqual([emittedIds[0], emittedIds[1]]);

    const secondBatch = await manager.processDue({ limit: 2 });
    expect(secondBatch).toEqual({
      processed: 2,
      succeeded: 2,
      failed: 0,
      remaining: 1,
      timedOut: false,
    });
    expect(deliveredEventIds).toEqual([emittedIds[0], emittedIds[1], emittedIds[2], emittedIds[3]]);

    const finalBatch = await manager.processDue({ limit: 10 });
    expect(finalBatch).toEqual({
      processed: 1,
      succeeded: 1,
      failed: 0,
      remaining: 0,
      timedOut: false,
    });
    expect(deliveredEventIds).toEqual(emittedIds);
    expect(manager.history(created.subscription.id).every((d) => d.status === 'success')).toBe(true);
  });

  it('stops processDue with timedOut: true when timeBudgetMs is exhausted', async () => {
    let clock = Date.parse('2026-01-01T00:00:00.000Z');
    let failInitial = true;
    const client = jest.fn(async () => {
      if (failInitial) return { statusCode: 500 };
      clock += 60;
      return { statusCode: 200 };
    });

    const events = new StoreEventEmitter();
    const manager = new WebhookManager(events, {
      httpClient: client,
      queueRetriesOnly: true,
      random: () => 0.5,
      now: () => clock,
    });

    await manager.create({ url: 'http://localhost:12345/hook', events: ['*'] });
    for (let i = 0; i < 5; i += 1) {
      clock += 1000;
      events.emit('contract.created', { seq: i });
      await waitFor(() => client.mock.calls.length === i + 1);
    }

    clock += 60_000;
    failInitial = false;

    const result = await manager.processDue({ timeBudgetMs: 100 });
    expect(result.timedOut).toBe(true);
    expect(result.processed).toBe(2);
    expect(result.succeeded).toBe(2);
    expect(result.failed).toBe(0);
    expect(result.remaining).toBe(3);
  });

  it('runs up to concurrency deliveries across subscriptions while serializing per subscription', async () => {
    let clock = Date.parse('2026-01-01T00:00:00.000Z');
    let failInitial = true;
    let activeTotal = 0;
    let maxActiveTotal = 0;
    const activeByUrl = new Map<string, number>();
    const maxActiveByUrl = new Map<string, number>();

    const client = jest.fn(async (url: URL) => {
      if (failInitial) return { statusCode: 500 };
      const key = url.pathname;
      activeTotal += 1;
      maxActiveTotal = Math.max(maxActiveTotal, activeTotal);
      const perUrl = (activeByUrl.get(key) ?? 0) + 1;
      activeByUrl.set(key, perUrl);
      maxActiveByUrl.set(key, Math.max(maxActiveByUrl.get(key) ?? 0, perUrl));
      await new Promise((resolve) => setTimeout(resolve, 25));
      activeByUrl.set(key, (activeByUrl.get(key) ?? 1) - 1);
      activeTotal -= 1;
      return { statusCode: 200 };
    });

    const events = new StoreEventEmitter();
    const manager = new WebhookManager(events, {
      httpClient: client,
      queueRetriesOnly: true,
      random: () => 0.5,
      now: () => clock,
    });

    // 5 subscriptions, 2 events -> 10 due deliveries (2 per subscription).
    for (let s = 1; s <= 5; s += 1) {
      await manager.create({ url: `http://localhost:12345/sub-${s}`, events: ['*'] });
    }
    events.emit('contract.created', { seq: 1 });
    await waitFor(() => client.mock.calls.length === 5);
    clock += 1000;
    events.emit('contract.created', { seq: 2 });
    await waitFor(() => client.mock.calls.length === 10);

    clock += 60_000;
    failInitial = false;

    const result = await manager.processDue({ concurrency: 4 });
    expect(result).toEqual({
      processed: 10,
      succeeded: 10,
      failed: 0,
      remaining: 0,
      timedOut: false,
    });
    expect(maxActiveTotal).toBeLessThanOrEqual(4);
    expect(maxActiveTotal).toBeGreaterThan(1);
    for (let s = 1; s <= 5; s += 1) {
      expect(maxActiveByUrl.get(`/sub-${s}`)).toBe(1);
    }
  });

  it('exports and imports subscriptions (with grace secrets) and pending deliveries', async () => {
    const events1 = new StoreEventEmitter();
    const failingClient = jest.fn(async () => ({ statusCode: 503 }));
    const manager1 = new WebhookManager(events1, {
      httpClient: failingClient,
      queueRetriesOnly: true,
      random: () => 0.5,
    });

    const created = await manager1.create({ url: 'http://localhost:12345/hook', events: ['contract.created'] });
    const rotated = manager1.rotateSecret(created.subscription.id, 3600);
    events1.emit('contract.created', { contractId: 42 });
    await waitFor(() => failingClient.mock.calls.length === 1);

    const exported = manager1.exportState();
    expect(exported.subscriptions).toHaveLength(1);
    expect(exported.subscriptions[0].secret).toBe(rotated.secret);
    expect(exported.subscriptions[0].previousSecret).toBe(created.secret);
    expect(exported.pendingDeliveries).toHaveLength(1);
    expect(exported.pendingDeliveries[0].nextAttemptAt).toBeTruthy();

    const events2 = new StoreEventEmitter();
    const succeedingClient = jest.fn(async () => ({ statusCode: 200 }));
    const manager2 = new WebhookManager(events2, {
      httpClient: succeedingClient,
      queueRetriesOnly: true,
      random: () => 0.5,
    });
    manager2.importState(exported);

    const futureTime = new Date(exported.pendingDeliveries[0].nextAttemptAt!).getTime() + 1000;
    const result = await manager2.processDue(futureTime);
    expect(result).toEqual({ processed: 1, succeeded: 1, failed: 0 });
    expect(succeedingClient).toHaveBeenCalledTimes(1);

    // createApp exposes injected WebhookManager on app.locals.webhooks
    const store = new EscrowStore();
    const app = createApp({ store, webhooks: manager2 });
    expect(app.locals.webhooks).toBe(manager2);
  });

  it('sends byte-identical bodies for inline and queued delivery attempts', async () => {
    const bodies: string[] = [];
    const statuses = [500, 200];
    const client = jest.fn(async (_url: URL, body: string) => {
      bodies.push(body);
      return { statusCode: statuses.shift() ?? 200 };
    });

    const events = new StoreEventEmitter();
    const manager = new WebhookManager(events, {
      httpClient: client,
      queueRetriesOnly: true,
      random: () => 0.5,
    });

    const created = await manager.create({ url: 'http://localhost:12345/hook', events: ['*'] });
    events.emit('contract.created', { contract: { id: 42, client: 'GCLIENT', freelancer: 'GFREELANCER' } });

    await waitFor(() => bodies.length === 1);
    const pending = manager.history(created.subscription.id)[0];
    expect(pending.status).toBe('pending');

    const dueAt = new Date(pending.nextAttemptAt!).getTime() + 1000;
    const result = await manager.processDue(dueAt);
    expect(result).toEqual({ processed: 1, succeeded: 1, failed: 0 });
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toBe(bodies[0]);
    expect(Buffer.from(bodies[1], 'utf8')).toEqual(Buffer.from(bodies[0], 'utf8'));
  });

  it('marks a due retry failed without sending when its subscription is inactive', async () => {
    const client = jest.fn(async () => ({ statusCode: 500 }));
    const events = new StoreEventEmitter();
    const manager = new WebhookManager(events, {
      httpClient: client,
      queueRetriesOnly: true,
      random: () => 0.5,
      now: () => 10_000,
    });
    const created = await manager.create({ url: 'http://localhost:12345/hook', events: ['*'] });
    events.emit('contract.created', {});
    await waitFor(() => client.mock.calls.length === 1);
    const pending = manager.history(created.subscription.id)[0];
    await manager.update(created.subscription.id, { active: false });

    const result = await manager.processDue(new Date(pending.nextAttemptAt!).getTime());
    expect(result).toEqual({ processed: 1, succeeded: 0, failed: 1 });
    expect(client).toHaveBeenCalledTimes(1);
    expect(manager.history(created.subscription.id)[0]).toMatchObject({
      status: 'failed',
      attempts: 1,
      lastError: 'subscription_inactive',
      nextAttemptAt: null,
    });
  });

  it('marks a due retry failed without sending when its subscription is missing', async () => {
    const client = jest.fn(async () => ({ statusCode: 500 }));
    const events = new StoreEventEmitter();
    const manager = new WebhookManager(events, {
      httpClient: client,
      queueRetriesOnly: true,
      random: () => 0.5,
      now: () => 10_000,
    });
    const created = await manager.create({ url: 'http://localhost:12345/hook', events: ['*'] });
    events.emit('contract.created', {});
    await waitFor(() => client.mock.calls.length === 1);
    const pending = manager.history(created.subscription.id)[0];
    const internals = manager as unknown as {
      subscriptions: Map<string, unknown>;
      deliveries: Map<string, { status: string; lastError?: string; nextAttemptAt?: string | null }>;
    };
    internals.subscriptions.delete(created.subscription.id);

    const result = await manager.processDue(new Date(pending.nextAttemptAt!).getTime());
    expect(result).toEqual({ processed: 1, succeeded: 0, failed: 1 });
    expect(client).toHaveBeenCalledTimes(1);
    expect(internals.deliveries.get(pending.id)).toMatchObject({
      status: 'failed',
      lastError: 'subscription_inactive',
      nextAttemptAt: null,
    });
  });

  it('removes a subscription deliveries and payloads from memory', async () => {
    const client = jest.fn(async () => ({ statusCode: 500 }));
    const events = new StoreEventEmitter();
    const manager = new WebhookManager(events, {
      httpClient: client,
      queueRetriesOnly: true,
      random: () => 0.5,
      now: () => 10_000,
    });
    const created = await manager.create({ url: 'http://localhost:12345/hook', events: ['*'] });
    events.emit('contract.created', {});
    await waitFor(() => client.mock.calls.length === 1);
    const deliveryId = manager.history(created.subscription.id)[0].id;
    const internals = manager as unknown as {
      deliveries: Map<string, unknown>;
      deliveriesBySubscription: Map<string, unknown[]>;
      payloads: Map<string, string>;
    };

    manager.remove(created.subscription.id);

    expect(internals.deliveries.has(deliveryId)).toBe(false);
    expect(internals.deliveriesBySubscription.has(created.subscription.id)).toBe(false);
    expect(internals.payloads.has(deliveryId)).toBe(false);
    await expect(manager.processDue(60_000)).resolves.toEqual({ processed: 0, succeeded: 0, failed: 0 });
  });
});

describe('webhook sequence numbers and ordered delivery', () => {
  it('assigns monotonically increasing X-Event-Sequence per subscription and records it in history', async () => {
    const seen: Record<string, string[]> = { a: [], b: [] };
    const client = jest.fn(async (url: URL, _body: string, headers: Record<string, string>) => {
      const key = url.pathname === '/a' ? 'a' : 'b';
      seen[key].push(headers['X-Event-Sequence']);
      return { statusCode: 200 };
    });
    const events = new StoreEventEmitter();
    const manager = new WebhookManager(events, { httpClient: client, sleep: async () => undefined });
    const subA = await manager.create({ url: 'http://localhost:12345/a', events: ['*'] });
    const subB = await manager.create({ url: 'http://localhost:12345/b', events: ['contract.funded'] });

    events.emit('contract.created', {});
    events.emit('contract.funded', {});
    events.emit('milestone.released', {});

    await waitFor(() => seen.a.length === 3 && seen.b.length === 1);
    expect(seen.a).toEqual(['1', '2', '3']);
    expect(seen.b).toEqual(['1']);

    // History is newest-first
    expect(manager.history(subA.subscription.id).map((d) => d.sequence)).toEqual([3, 2, 1]);
    expect(manager.history(subB.subscription.id).map((d) => d.sequence)).toEqual([1]);
  });

  it('delivers ordered subscriptions strictly in FIFO order in inline retry mode', async () => {
    const attempts: Array<{ eventType: string; seq: string }> = [];
    let firstEventAttempts = 0;
    const client = jest.fn(async (_url: URL, _body: string, headers: Record<string, string>) => {
      const eventType = headers['X-Event-Type'];
      const seq = headers['X-Event-Sequence'];
      attempts.push({ eventType, seq });
      if (seq === '1') {
        firstEventAttempts += 1;
        return { statusCode: firstEventAttempts === 1 ? 500 : 200 };
      }
      return { statusCode: 200 };
    });
    const events = new StoreEventEmitter();
    const manager = new WebhookManager(events, {
      httpClient: client,
      sleep: async () => new Promise((resolve) => setTimeout(resolve, 10)),
      random: () => 0.5,
      queueRetriesOnly: false,
    });

    const created = await manager.create({ url: 'http://localhost:12345/ordered', events: ['*'], ordered: true });
    expect(created.subscription.ordered).toBe(true);

    events.emit('contract.funded', {});
    events.emit('milestone.released', {});

    await waitFor(() => attempts.length === 3);
    expect(attempts).toEqual([
      { eventType: 'contract.funded', seq: '1' },
      { eventType: 'contract.funded', seq: '1' },
      { eventType: 'milestone.released', seq: '2' },
    ]);
    const history = manager.history(created.subscription.id);
    expect(history.map((d) => ({ eventType: d.eventType, sequence: d.sequence, status: d.status }))).toEqual([
      { eventType: 'milestone.released', sequence: 2, status: 'success' },
      { eventType: 'contract.funded', sequence: 1, status: 'success' },
    ]);
  });

  it('holds event 2 while event 1 is pending a retry in queueRetriesOnly mode and delivers after processDue', async () => {
    const attempts: Array<{ eventType: string; seq: string }> = [];
    let firstEventAttempts = 0;
    const client = jest.fn(async (_url: URL, _body: string, headers: Record<string, string>) => {
      const eventType = headers['X-Event-Type'];
      const seq = headers['X-Event-Sequence'];
      attempts.push({ eventType, seq });
      if (seq === '1') {
        firstEventAttempts += 1;
        return { statusCode: firstEventAttempts === 1 ? 500 : 200 };
      }
      return { statusCode: 200 };
    });
    const events = new StoreEventEmitter();
    const manager = new WebhookManager(events, {
      httpClient: client,
      queueRetriesOnly: true,
      random: () => 0.5,
    });

    const created = await manager.create({ url: 'http://localhost:12345/ordered-q', events: ['*'], ordered: true });
    events.emit('contract.funded', {});
    events.emit('milestone.released', {});

    await waitFor(() => attempts.length === 1);
    // Give event loop a tick to confirm event 2 is NOT attempted while event 1 is pending retry
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(attempts).toEqual([{ eventType: 'contract.funded', seq: '1' }]);

    const pendingHistory = manager.history(created.subscription.id);
    const event1 = pendingHistory.find((d) => d.sequence === 1)!;
    const event2 = pendingHistory.find((d) => d.sequence === 2)!;
    expect(event1.status).toBe('pending');
    expect(event1.nextAttemptAt).toBeTruthy();
    expect(event2.status).toBe('pending');
    expect(event2.attempts).toBe(0);

    // Advance time past event 1's nextAttemptAt and processDue
    const future = new Date(event1.nextAttemptAt!).getTime() + 1000;
    const result = await manager.processDue(future);
    expect(result).toEqual({ processed: 1, succeeded: 1, failed: 0 });

    await waitFor(() => attempts.length === 3);
    expect(attempts).toEqual([
      { eventType: 'contract.funded', seq: '1' },
      { eventType: 'contract.funded', seq: '1' },
      { eventType: 'milestone.released', seq: '2' },
    ]);
    expect(manager.history(created.subscription.id).every((d) => d.status === 'success')).toBe(true);
  });

  it('advances an ordered subscription queue when event 1 fails permanently', async () => {
    const attempts: string[] = [];
    const client = jest.fn(async (_url: URL, _body: string, headers: Record<string, string>) => {
      attempts.push(headers['X-Event-Sequence']);
      return { statusCode: headers['X-Event-Sequence'] === '1' ? 400 : 200 };
    });
    const events = new StoreEventEmitter();
    const manager = new WebhookManager(events, { httpClient: client, queueRetriesOnly: true });

    const created = await manager.create({ url: 'http://localhost:12345/ordered-fail', events: ['*'], ordered: true });
    events.emit('contract.created', {});
    events.emit('contract.funded', {});

    await waitFor(() => attempts.length === 2);
    expect(attempts).toEqual(['1', '2']);
    const history = manager.history(created.subscription.id);
    expect(history.find((d) => d.sequence === 1)?.status).toBe('failed');
    expect(history.find((d) => d.sequence === 2)?.status).toBe('success');
  });

  it('keeps concurrent delivery for unordered subscriptions', async () => {
    let releaseFirst!: () => void;
    const delivered: string[] = [];
    const client = jest.fn(async (_url: URL, _body: string, headers: Record<string, string>) => {
      const seq = headers['X-Event-Sequence'];
      if (seq === '1') {
        await new Promise<void>((resolve) => { releaseFirst = resolve; });
      }
      delivered.push(seq);
      return { statusCode: 200 };
    });
    const events = new StoreEventEmitter();
    const manager = new WebhookManager(events, { httpClient: client, sleep: async () => undefined });
    const created = await manager.create({ url: 'http://localhost:12345/unordered', events: ['*'] });
    expect(created.subscription.ordered).toBe(false);

    events.emit('contract.created', {});
    events.emit('contract.funded', {});

    // Event 2 finishes while event 1 is still blocked in flight
    await waitFor(() => delivered.includes('2'));
    expect(delivered).toEqual(['2']);
    releaseFirst();
    await waitFor(() => delivered.length === 2);
    expect(delivered).toEqual(['2', '1']);
  });

  it('does not let a blocked ordered subscription delay other subscriptions', async () => {
    let releaseBlocked!: () => void;
    const deliveredOther: string[] = [];
    const client = jest.fn(async (url: URL, _body: string, headers: Record<string, string>) => {
      if (url.pathname === '/blocked') {
        await new Promise<void>((resolve) => { releaseBlocked = resolve; });
        return { statusCode: 200 };
      }
      deliveredOther.push(`${url.pathname}:${headers['X-Event-Sequence']}`);
      return { statusCode: 200 };
    });
    const events = new StoreEventEmitter();
    const manager = new WebhookManager(events, { httpClient: client, sleep: async () => undefined });
    await manager.create({ url: 'http://localhost:12345/blocked', events: ['*'], ordered: true });
    await manager.create({ url: 'http://localhost:12345/other-ordered', events: ['*'], ordered: true });
    await manager.create({ url: 'http://localhost:12345/other-unordered', events: ['*'], ordered: false });

    events.emit('contract.created', {});
    events.emit('contract.funded', {});

    await waitFor(() => deliveredOther.length === 4);
    expect(deliveredOther.filter((e) => e.startsWith('/other-ordered:'))).toEqual(['/other-ordered:1', '/other-ordered:2']);
    expect(deliveredOther.filter((e) => e.startsWith('/other-unordered:')).sort()).toEqual(['/other-unordered:1', '/other-unordered:2']);
    releaseBlocked();
  });

  it('accepts, updates, and validates the ordered flag via the HTTP API', async () => {
    process.env.WEBHOOK_ADMIN_TOKEN = 'test-admin-token';
    try {
      const app = createApp(new EscrowStore());
      const auth = { Authorization: 'Bearer test-admin-token' };
      const created = await request(app)
        .post('/api/v1/webhook-subscriptions')
        .set(auth)
        .send({ url: 'http://localhost:12345/hook', events: ['*'], ordered: true })
        .expect(201);
      expect(created.body.ordered).toBe(true);

      const updated = await request(app)
        .patch(`/api/v1/webhook-subscriptions/${created.body.id}`)
        .set(auth)
        .send({ ordered: false })
        .expect(200);
      expect(updated.body.ordered).toBe(false);

      await request(app)
        .post('/api/v1/webhook-subscriptions')
        .set(auth)
        .send({ url: 'http://localhost:12345/hook', events: ['*'], ordered: 'yes' })
        .expect(400)
        .expect(({ body }) => expect(body.error).toBe('invalid_ordered'));

      await request(app)
        .patch(`/api/v1/webhook-subscriptions/${created.body.id}`)
        .set(auth)
        .send({ ordered: 1 })
        .expect(400)
        .expect(({ body }) => expect(body.error).toBe('invalid_ordered'));
    } finally {
      delete process.env.WEBHOOK_ADMIN_TOKEN;
    }
  });
});



describe('retries use the subscription\'s current secret and URL (Issue #1814)', () => {
  const failOnceThenSucceed = () => {
    const calls: Array<{ url: string; body: string; headers: Record<string, string> }> = [];
    const client = jest.fn(async (url: URL, body: string, headers: Record<string, string>) => {
      calls.push({ url: url.toString(), body, headers });
      return { statusCode: calls.length === 1 ? 500 : 200 };
    });
    return { calls, client };
  };

  const queueFirstAttempt = async (client: jest.Mock) => {
    const events = new StoreEventEmitter();
    const manager = new WebhookManager(events, { httpClient: client, queueRetriesOnly: true, random: () => 0.5 });
    const created = await manager.create({ url: 'http://localhost:12345/hook', events: ['*'] });
    events.emit('contract.created', { contractId: 1 });
    await waitFor(() => client.mock.calls.length === 1);
    const [pending] = manager.history(created.subscription.id);
    expect(pending.status).toBe('pending');
    const dueAt = new Date(pending.nextAttemptAt!).getTime() + 1;
    return { manager, created, dueAt };
  };

  it('signs a retry after a grace-0 rotation with the new secret only', async () => {
    const { calls, client } = failOnceThenSucceed();
    const { manager, created, dueAt } = await queueFirstAttempt(client);
    const originalSecret = created.secret;

    const { secret: newSecret } = manager.rotateSecret(created.subscription.id, 0);
    const result = await manager.processDue(dueAt);

    expect(result).toEqual({ processed: 1, succeeded: 1, failed: 0 });
    const retry = calls[1];
    expect(retry.headers['X-Signature'].split(',')).toHaveLength(1);
    expect(verifyWebhookSignature(newSecret, retry.headers, retry.body)).toBe(true);
    expect(verifyWebhookSignature(originalSecret, retry.headers, retry.body)).toBe(false);
  });

  it('carries both signatures on a retry during the grace period', async () => {
    const { calls, client } = failOnceThenSucceed();
    const { manager, created, dueAt } = await queueFirstAttempt(client);
    const originalSecret = created.secret;

    const { secret: newSecret } = manager.rotateSecret(created.subscription.id, 3600);
    await manager.processDue(dueAt);

    const retry = calls[1];
    expect(retry.headers['X-Signature'].split(',')).toHaveLength(2);
    expect(verifyWebhookSignature(newSecret, retry.headers, retry.body)).toBe(true);
    expect(verifyWebhookSignature(originalSecret, retry.headers, retry.body)).toBe(true);
  });

  it('sends a retry after a URL update to the new URL', async () => {
    const { calls, client } = failOnceThenSucceed();
    const { manager, created, dueAt } = await queueFirstAttempt(client);

    await manager.update(created.subscription.id, { url: 'http://localhost:23456/moved' });
    await manager.processDue(dueAt);

    expect(calls[0].url).toBe('http://localhost:12345/hook');
    expect(calls[1].url).toBe('http://localhost:23456/moved');
  });

  it('keeps the payload and X-Event-ID stable across retries', async () => {
    const { calls, client } = failOnceThenSucceed();
    const { manager, created, dueAt } = await queueFirstAttempt(client);

    manager.rotateSecret(created.subscription.id, 0);
    await manager.processDue(dueAt);

    expect(calls[1].body).toBe(calls[0].body);
    expect(calls[1].headers['X-Event-ID']).toBe(calls[0].headers['X-Event-ID']);
    expect(calls[1].headers['X-Delivery-ID']).toBe(calls[0].headers['X-Delivery-ID']);
  });

  it('fails a queued retry whose subscription was deleted without sending it', async () => {
    const { calls, client } = failOnceThenSucceed();
    const { manager, created, dueAt } = await queueFirstAttempt(client);

    manager.remove(created.subscription.id);
    const result = await manager.processDue(dueAt);

    expect(result).toEqual({ processed: 1, succeeded: 0, failed: 1 });
    expect(calls).toHaveLength(1);
  });

  it('keeps no URL or secret copies on delivery records', async () => {
    const { client } = failOnceThenSucceed();
    const { manager, created } = await queueFirstAttempt(client);

    const records = [...((manager as unknown as { deliveries: Map<string, object> }).deliveries.values())];
    expect(records).toHaveLength(1);
    for (const record of records) {
      expect(record).not.toHaveProperty('secret');
      expect(record).not.toHaveProperty('previousSecret');
      expect(record).not.toHaveProperty('previousExpiresAt');
      expect(record).not.toHaveProperty('url');
      expect(JSON.stringify(record)).not.toContain(created.secret);
    }
  });
});

describe('background webhook retry runner (Issue #1815)', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  const flush = async () => {
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  };

  it('sends a due retry on the next tick without calling the cron', async () => {
    let calls = 0;
    const client = jest.fn(async () => ({ statusCode: ++calls === 1 ? 500 : 200 }));
    const events = new StoreEventEmitter();
    let now = 1_700_000_000_000;
    const manager = new WebhookManager(events, { httpClient: client, queueRetriesOnly: true, random: () => 0.5, now: () => now });
    const created = await manager.create({ url: 'http://localhost:12345/hook', events: ['*'] });
    events.emit('contract.created', { contractId: 1 });
    await waitFor(() => client.mock.calls.length === 1);
    expect(manager.history(created.subscription.id)[0].status).toBe('pending');

    jest.useFakeTimers();
    const runner = manager.startRetryRunner(1000);
    // The first retry is due 1000ms after the failed attempt.
    now += 1000;
    jest.advanceTimersByTime(1000);
    await jest.runOnlyPendingTimersAsync();
    await flush();
    runner.stop();
    jest.useRealTimers();

    await waitFor(() => client.mock.calls.length === 2);
    await waitFor(() => manager.history(created.subscription.id)[0].status === 'success');
    expect(manager.history(created.subscription.id)[0].attempts).toBe(2);
  });

  it('stops calling processDue once stopped', () => {
    jest.useFakeTimers();
    const manager = new WebhookManager(new StoreEventEmitter(), { queueRetriesOnly: true });
    const processDue = jest.spyOn(manager, 'processDue').mockResolvedValue({ processed: 0, succeeded: 0, failed: 0 });
    const runner = manager.startRetryRunner(1000);
    jest.advanceTimersByTime(1000);
    expect(processDue).toHaveBeenCalledTimes(1);
    runner.stop();
    jest.advanceTimersByTime(10_000);
    expect(processDue).toHaveBeenCalledTimes(1);
  });

  it('skips a tick while the previous run is still in flight', async () => {
    jest.useFakeTimers();
    const manager = new WebhookManager(new StoreEventEmitter(), { queueRetriesOnly: true });
    let release!: () => void;
    const processDue = jest.spyOn(manager, 'processDue').mockImplementation(
      () => new Promise((resolve) => { release = () => resolve({ processed: 0, succeeded: 0, failed: 0 }); }),
    );
    const runner = manager.startRetryRunner(1000);
    jest.advanceTimersByTime(3000);
    expect(processDue).toHaveBeenCalledTimes(1);
    release();
    await flush();
    jest.advanceTimersByTime(1000);
    expect(processDue).toHaveBeenCalledTimes(2);
    runner.stop();
  });

  it('starts nothing for a zero or invalid interval', () => {
    jest.useFakeTimers();
    const manager = new WebhookManager(new StoreEventEmitter(), { queueRetriesOnly: true });
    const processDue = jest.spyOn(manager, 'processDue');
    manager.startRetryRunner(0).stop();
    manager.startRetryRunner(-5).stop();
    manager.startRetryRunner(Number.NaN).stop();
    jest.advanceTimersByTime(60_000);
    expect(processDue).not.toHaveBeenCalled();
  });

  it('createApp starts the runner from the configured interval and exposes a stop function', () => {
    const start = jest.spyOn(WebhookManager.prototype, 'startRetryRunner');
    try {
      const app = createApp(new EscrowStore(), undefined, { webhookRetryIntervalMs: 1000 });
      expect(start).toHaveBeenCalledWith(1000);
      expect(typeof app.locals.stopWebhookRetryRunner).toBe('function');
      app.locals.stopWebhookRetryRunner();
    } finally {
      start.mockRestore();
    }
  });

  it('createApp reads WEBHOOK_RETRY_INTERVAL_MS when no interval is passed', () => {
    const previous = process.env.WEBHOOK_RETRY_INTERVAL_MS;
    process.env.WEBHOOK_RETRY_INTERVAL_MS = '1000';
    try {
      jest.isolateModules(() => {
        /* eslint-disable @typescript-eslint/no-var-requires */
        const { createApp: isolatedCreateApp } = require('../src/app');
        const { WebhookManager: IsolatedManager } = require('../src/webhooks');
        const { EscrowStore: IsolatedStore } = require('../src/store');
        const start = jest.spyOn(IsolatedManager.prototype, 'startRetryRunner');
        const app = isolatedCreateApp(new IsolatedStore());
        expect(start).toHaveBeenCalledWith(1000);
        app.locals.stopWebhookRetryRunner();
      });
    } finally {
      if (previous === undefined) delete process.env.WEBHOOK_RETRY_INTERVAL_MS;
      else process.env.WEBHOOK_RETRY_INTERVAL_MS = previous;
    }
  });

  it('vercel.json schedules the deliver-webhooks cron', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const vercel = require('../vercel.json') as { crons: Array<{ path: string; schedule: string }> };
    const cron = vercel.crons.find((entry) => entry.path === '/api/cron/deliver-webhooks');
    expect(cron).toBeDefined();
    expect(cron!.schedule).toMatch(/^\S+ \S+ \S+ \S+ \S+$/);
  });
});

describe('webhook test delivery (POST /:id/test)', () => {
  it('sends one signed webhook.test event even when the filter excludes it and the subscription is paused', async () => {
    const resolver = async () => [{ address: '93.184.216.34', family: 4 }];
    const calls: Array<{ body: string; headers: Record<string, string> }> = [];
    const client = jest.fn(async (_url: URL, body: string, headers: Record<string, string>) => {
      calls.push({ body, headers });
      return { statusCode: 204 };
    });
    const events = new StoreEventEmitter();
    const manager = new WebhookManager(events, { httpClient: client, resolver });
    const created = await manager.create({ url: 'https://hooks.example.com/hook', events: ['milestone.released'] });
    await manager.update(created.subscription.id, { active: false });

    const delivery = await manager.sendTest(created.subscription.id);

    expect(client).toHaveBeenCalledTimes(1);
    const [{ body, headers }] = calls;
    expect(JSON.parse(body)).toMatchObject({
      eventType: 'webhook.test',
      data: { subscriptionId: created.subscription.id, test: true },
    });
    expect(headers['X-Event-Type']).toBe('webhook.test');
    expect(verifyWebhookSignature(created.secret, headers, body)).toBe(true);
    expect(delivery).toMatchObject({ eventType: 'webhook.test', status: 'success', attempts: 1, statusCode: 204 });
    expect(manager.history(created.subscription.id)).toEqual([
      expect.objectContaining({ id: delivery.id, eventId: delivery.eventId, eventType: 'webhook.test' }),
    ]);
  });

  it('makes exactly one attempt and never retries or sleeps', async () => {
    const resolver = async () => [{ address: '93.184.216.34', family: 4 }];
    const client = jest.fn(async () => ({ statusCode: 500 }));
    const sleeps = jest.fn(async () => undefined);
    const events = new StoreEventEmitter();
    const manager = new WebhookManager(events, { httpClient: client, sleep: sleeps, resolver });
    const created = await manager.create({ url: 'https://hooks.example.com/hook', events: ['*'] });

    const delivery = await manager.sendTest(created.subscription.id);

    expect(client).toHaveBeenCalledTimes(1);
    expect(sleeps).not.toHaveBeenCalled();
    expect(delivery).toMatchObject({ status: 'failed', attempts: 1, statusCode: 500, lastError: 'HTTP 500' });
    expect(delivery.nextAttemptAt).toBeNull();
  });

  it('returns 404 for an unknown subscription', async () => {
    const manager = new WebhookManager(new StoreEventEmitter(), { httpClient: jest.fn() });
    await expect(manager.sendTest('missing')).rejects.toMatchObject({ status: 404, code: 'webhook_not_found' });
  });

  it('returns 202 with the delivery, delivers a signed request, and lists it in history', async () => {
    const token = 'test-admin-token';
    const auth = { Authorization: `Bearer ${token}` };
    const received: Array<{ body: string; headers: http.IncomingHttpHeaders }> = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => { received.push({ body, headers: req.headers }); res.statusCode = 200; res.end('ok'); });
    });
    await new Promise<void>((resolve) => server.listen(0, 'localhost', resolve));
    const port = (server.address() as { port: number }).port;
    process.env.WEBHOOK_ADMIN_TOKEN = token;
    try {
      const app = createApp(new EscrowStore());
      const created = await request(app)
        .post('/api/v1/webhook-subscriptions')
        .set(auth)
        .send({ url: `http://localhost:${port}/hook`, events: ['contract.created'] })
        .expect(201);

      const response = await request(app)
        .post(`/api/v1/webhook-subscriptions/${created.body.id}/test`)
        .set(auth)
        .expect(202);

      expect(response.body).toMatchObject({ eventType: 'webhook.test', status: 'success', attempts: 1 });
      await waitFor(() => received.length === 1);
      expect(received[0].headers['x-event-type']).toBe('webhook.test');
      expect(
        verifyWebhookSignature(created.body.secret, received[0].headers as Record<string, string>, received[0].body),
      ).toBe(true);

      const history = await request(app)
        .get(`/api/v1/webhook-subscriptions/${created.body.id}/deliveries`)
        .set(auth)
        .expect(200);
      expect(history.body.data).toEqual([
        expect.objectContaining({ id: response.body.id, eventType: 'webhook.test', status: 'success' }),
      ]);
    } finally {
      delete process.env.WEBHOOK_ADMIN_TOKEN;
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    }
  });

  it('returns 401 without a token and 404 for an unknown subscription', async () => {
    process.env.WEBHOOK_ADMIN_TOKEN = 'test-admin-token';
    try {
      const app = createApp(new EscrowStore());
      await request(app).post('/api/v1/webhook-subscriptions/missing/test').expect(401);
      await request(app)
        .post('/api/v1/webhook-subscriptions/missing/test')
        .set('Authorization', 'Bearer test-admin-token')
        .expect(404)
        .expect(({ body }) => expect(body.error).toBe('webhook_not_found'));
    } finally {
      delete process.env.WEBHOOK_ADMIN_TOKEN;
    }
  });
});
