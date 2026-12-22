import type { Request, Response } from 'express';
import type { StoreEventEmitter, EscrowEvent } from './events';
import { publicContract, type EscrowContract } from './store';

export function createStreams(events: StoreEventEmitter) {
  const sseStreams = new Set<() => void>();
  const configuredSseLimit = Number(process.env.SSE_MAX_CONNECTIONS ?? 100);
  const sseMaxConnections = Number.isInteger(configuredSseLimit) && configuredSseLimit > 0 ? configuredSseLimit : 100;
  const closeAll = () => {
    for (const closeStream of [...sseStreams]) closeStream();
  };
  const perAddress = new Map<string, number>();
  const limit = Number(process.env.SSE_MAX_CONNECTIONS_PER_ADDRESS);
  const maxPerAddress = Number.isSafeInteger(limit) && limit > 0 ? limit : 5;

  function open(req: Request, res: Response, matches: (contract: EscrowContract) => boolean, address?: string) {
    const count = address ? perAddress.get(address) ?? 0 : 0;
    if (req.app.get('draining')) {
      res.setHeader('Connection', 'close');
      return res.status(503).json({ status: 'draining' });
    }
    if (sseStreams.size >= sseMaxConnections || count >= maxPerAddress) {
      return res.status(503).json({ error: 'sse_connection_limit', message: 'SSE connection limit reached' });
    }

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    const writeEvent = (event: EscrowEvent) => {
      const eventContract = event.data.contract as EscrowContract | undefined;
      if (!eventContract || !matches(eventContract) || res.writableEnded) return;
      const payload: Record<string, unknown> = { ...event.data, contract: publicContract(eventContract) };
      if (payload.dispute && typeof payload.dispute === 'object') {
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        const { reason: _reason, ...publicDispute } = payload.dispute as Record<string, unknown>;
        payload.dispute = publicDispute;
      }
      res.write(`event: ${event.eventType}\nid: ${event.eventId}\ndata: ${JSON.stringify(payload)}\n\n`);
    };
    const lastEventId = req.header('Last-Event-ID');
    if (lastEventId) {
      for (const event of events.replayAfter(lastEventId)) writeEvent(event);
    }
    const unsubscribe = events.on(writeEvent);
    let heartbeat: NodeJS.Timeout;
    const closeStream = () => {
      if (!sseStreams.delete(closeStream)) return;
      if (address) {
        const remaining = (perAddress.get(address) ?? 1) - 1;
        if (remaining) perAddress.set(address, remaining);
        else perAddress.delete(address);
      }
      clearInterval(heartbeat);
      unsubscribe();
      if (!res.writableEnded) res.end();
    };
    heartbeat = setInterval(() => {
      if (req.app.get('draining')) closeStream();
      else if (!res.writableEnded) res.write(': heartbeat\n\n');
    }, 15_000);
    if (address) perAddress.set(address, count + 1);
    sseStreams.add(closeStream);
    res.once('close', closeStream);
  }

  return { open, closeAll };
}
