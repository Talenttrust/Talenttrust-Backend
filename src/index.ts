import { createApp } from './app';
import { config } from './config';
import { startServer, parsePort, resolveTimeouts, resolveShutdownGraceMs } from './server';
import { EscrowStore } from './store';
import { WebhookManager } from './webhooks';
import {
  loadSnapshotFile,
  parseSnapshotIntervalMs,
  startSnapshotPersistence,
  type SnapshotController,
} from './persistence';
import { InMemoryEventStore } from './indexer/store';
import { EventIndexer, withBackoff } from './indexer/indexer';

const port = parsePort(process.env.PORT);
const timeouts = resolveTimeouts(process.env);
const shutdownGraceMs = resolveShutdownGraceMs(process.env);

if (require.main === module) {
  const store = new EscrowStore();
  const webhooks = new WebhookManager(store.events);
  // The poller and the API share one event store, so indexed events are served by /api/v1/chain/events.
  const eventStore = new InMemoryEventStore();
  const snapshotPath = process.env.STORE_SNAPSHOT_PATH?.trim();
  let snapshotController: SnapshotController | undefined;

  if (snapshotPath) {
    const intervalMs = parseSnapshotIntervalMs(process.env.STORE_SNAPSHOT_INTERVAL_MS);
    const loaded = loadSnapshotFile(snapshotPath, store, eventStore);
    const loaded = loadSnapshotFile(snapshotPath, store, webhooks);
    if (!loaded) {
      store.seed();
    }
      eventStore,
    snapshotController = startSnapshotPersistence(
      store,
      {
        filePath: snapshotPath,
        intervalMs,
      },
      webhooks,
    );
  } else {
    store.seed();
  }

  const indexer = new EventIndexer(eventStore);
  startServer({ app: createApp({ eventStore, eventIndexer: indexer }), port, timeouts, shutdownGraceMs });
  startServer({
    app: createApp({ store, ...(snapshotController ? { snapshot: snapshotController } : {}) }, eventStore, indexer),
    app: createApp({ store, eventStore, eventIndexer: indexer }),
    app: createApp({ store, webhooks }, eventStore, indexer),
    port,
    onShutdown: snapshotController ? () => snapshotController.stop() : undefined,
  });

  if (config.indexerIntervalMs > 0) {
    const poll = async () => {
      try {
        await withBackoff(() => indexer.runOnce());
      } catch (err) {
        console.error('Indexer error:', err instanceof Error ? err.message : err);
      }
    };
    console.log(`Starting indexer poller with interval ${config.indexerIntervalMs}ms`);
    void poll();
    setInterval(() => void poll(), config.indexerIntervalMs).unref();
  }
}

export { createApp };
