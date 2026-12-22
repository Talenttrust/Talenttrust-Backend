import { issueWalletToken } from '../src/auth/jwt';
import http, { IncomingMessage } from 'http';
import request from 'supertest';
import { createApp } from '../src/app';
import { EscrowStore } from '../src/store';

async function listen(app: ReturnType<typeof createApp>) {
  const server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP server address');
  return { server, port: address.port };
}

async function connect(port: number, path: string, lastEventId?: string): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const req = http.get({ port, path, headers: lastEventId ? { 'Last-Event-ID': lastEventId } : {} }, resolve);
    req.once('error', reject);
  });
}

function waitForText(response: IncomingMessage, expected: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = '';
    const timeout = setTimeout(() => reject(new Error(`Timed out waiting for ${expected}; received ${body}`)), 2000);
    response.on('data', (chunk: Buffer) => {
      body += chunk.toString('utf8');
      if (body.includes(expected)) {
        clearTimeout(timeout);
        resolve(body);
      }
    });
    response.once('error', (err) => {
      clearTimeout(timeout);
      reject(err);
    });
  });
}

describe('contract SSE stream', () => {
  const createContract = (store: EscrowStore) => store.create({ client: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGR5QI', freelancer: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGTVYY', milestones: [100] });

  it('streams only matching contract events with public JSON', async () => {
    const store = new EscrowStore();
    const contract = createContract(store);
    const other = createContract(store);
    const app = createApp({ store });
    const { server, port } = await listen(app);
    const stream = await connect(port, `/api/v1/contracts/${contract.id}/stream`);
    expect(stream.headers['content-type']).toContain('text/event-stream');
    expect(stream.headers['cache-control']).toBe('no-cache');
    expect(stream.headers['x-accel-buffering']).toBe('no');
    const received = waitForText(stream, 'event: contract.funded');
    store.deposit(other.id, 100);
    store.deposit(contract.id, 100);
    const text = await received;
    expect(text).toContain(`"id":${contract.id}`);
    expect(text).not.toContain(`"id":${other.id}`);
    stream.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('replays events after Last-Event-ID', async () => {
    const store = new EscrowStore();
    const contract = createContract(store);
    const createdEvent = store.events.replayAfter('')[0];
    store.deposit(contract.id, 100);
    const app = createApp({ store });
    const { server, port } = await listen(app);
    const stream = await connect(port, `/api/v1/contracts/${contract.id}/stream`, createdEvent.eventId);
    const text = await waitForText(stream, 'event: contract.funded');
    expect(text).toContain('id: ');
    stream.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('does not expose dispute reasons in stream payloads', async () => {
    const store = new EscrowStore();
    const contract = createContract(store);
    const app = createApp({ store });
    const { server, port } = await listen(app);
    const stream = await connect(port, `/api/v1/contracts/${contract.id}/stream`);
    const received = waitForText(stream, 'event: dispute.raised');
    const dispute = { raisedBy: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGR5QI', reason: 'private dispute details' };
    store.events.emit('dispute.raised', { contract: { ...contract, dispute }, dispute });
    const text = await received;
    expect(text).not.toContain('private dispute details');
    expect(text).toContain('event: dispute.raised');
    stream.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('streams contract.withdrawn when the contract is deleted', async () => {
    const store = new EscrowStore();
    const contract = store.create({ title: 'Draft scope', client: 'GA', freelancer: 'GB', milestones: [100] });
    const app = createApp(store);
    const { server, port } = await listen(app);
    const stream = await connect(port, `/api/v1/contracts/${contract.id}/stream`);
    const received = waitForText(stream, 'event: contract.withdrawn');
    store.delete(contract.id, 'GA');
    const text = await received;
    expect(text).toContain(`"id":${contract.id}`);
    expect(text).toContain('"title":"Draft scope"');
    expect(text).toContain('"client":"GA"');
    expect(text).toContain('"freelancer":"GB"');
    stream.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('caps connections and closes active streams during shutdown', async () => {
    const previousLimit = process.env.SSE_MAX_CONNECTIONS;
    process.env.SSE_MAX_CONNECTIONS = '1';
    const store = new EscrowStore();
    const contract = createContract(store);
    const app = createApp({ store });
    const { server, port } = await listen(app);
    const first = await connect(port, `/api/v1/contracts/${contract.id}/stream`);
    first.on('data', () => undefined);
    const second = await request(`http://127.0.0.1:${port}`).get(`/api/v1/contracts/${contract.id}/stream`).expect(503);
    expect(second.body.error).toBe('sse_connection_limit');
    app.locals.closeSseStreams();
    await new Promise<void>((resolve) => first.once('end', resolve));
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (previousLimit === undefined) delete process.env.SSE_MAX_CONNECTIONS;
    else process.env.SSE_MAX_CONNECTIONS = previousLimit;
  });
});

describe('party SSE stream', () => {
  it('rejects missing credentials and another wallet', async () => {
    const authSecret = 's'.repeat(32);
    const app = createApp({ store: new EscrowStore(), authSecret, authRequired: true });
    const { token } = issueWalletToken('GB', authSecret);
    const path = '/api/v1/parties/GA/stream';
    await request(app).get(path).expect(401);
    await request(app).get(path).set('Authorization', `Bearer ${token}`).expect(403);
  });

  it('filters replay and live events by both roles and strips dispute reasons', async () => {
    const store = new EscrowStore();
    const app = createApp({ store, authRequired: false });
    const { server, port } = await listen(app);
    const first = store.create({ client: 'GA', freelancer: 'GB', milestones: [100] });
    const cursor = store.events.emit('contract.updated', { contract: first, marker: 'before-cursor' });
    store.create({ client: 'GC', freelancer: 'GD', milestones: [100] });
    const dispute = { reason: 'private details' };
    store.events.emit('dispute.raised', { contract: { ...first, dispute }, dispute });
    const stream = await connect(port, '/api/v1/parties/GA/stream', cursor.eventId);
    try {
      const received = waitForText(stream, '"GE"');
      store.create({ client: 'GE', freelancer: 'GA', milestones: [100] });
      const body = await received;
      expect(body).toContain('event: dispute.raised');
      expect(body).not.toMatch(/before-cursor|private details|"GC"/);
    } finally {
      stream.destroy();
      app.locals.closeSseStreams();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('limits each wallet independently', async () => {
    const previous = process.env.SSE_MAX_CONNECTIONS_PER_ADDRESS;
    process.env.SSE_MAX_CONNECTIONS_PER_ADDRESS = '1';
    const app = createApp({ store: new EscrowStore(), authRequired: false });
    if (previous === undefined) delete process.env.SSE_MAX_CONNECTIONS_PER_ADDRESS;
    else process.env.SSE_MAX_CONNECTIONS_PER_ADDRESS = previous;
    const { server, port } = await listen(app);
    const path = '/api/v1/parties/GA/stream';
    const first = await connect(port, path);
    try {
      await request(app).get(path).expect(503);
      const other = await connect(port, '/api/v1/parties/GB/stream');
      expect(other.statusCode).toBe(200);
      other.destroy();
    } finally {
      first.destroy();
      app.locals.closeSseStreams();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
