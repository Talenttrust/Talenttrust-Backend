import { createApp } from './app';
import { config } from './config';
import {
  startServer,
  parsePort,
  resolveTimeouts,
  resolveShutdownGraceMs,
  type StartServerOptions,
  type StartServerResult,
} from './server';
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

export interface MainDeps {
  env?: NodeJS.ProcessEnv;
  createAppFn?: typeof createApp;
  startServerFn?: typeof startServer;
  loadSnapshotFileFn?: typeof loadSnapshotFile;
  startSnapshotPersistenceFn?: typeof startSnapshotPersistence;
  indexerIntervalMs?: number;
}

export interface BuiltServerContext {
  serverOptions: StartServerOptions;
  store: EscrowStore;
  webhooks: WebhookManager;
  eventStore: InMemoryEventStore;
  indexer: EventIndexer;
  snapshotController?: SnapshotController;
}

export function buildServerOptions(deps: MainDeps = {}): BuiltServerContext {
  const env = deps.env ?? process.env;
  const createAppFn = deps.createAppFn ?? createApp;
  const loadSnapshotFileFn = deps.loadSnapshotFileFn ?? loadSnapshotFile;
  const startSnapshotPersistenceFn = deps.startSnapshotPersistenceFn ?? startSnapshotPersistence;

  const port = parsePort(env.PORT);
  const timeouts = resolveTimeouts(env);
  const shutdownGraceMs = resolveShutdownGraceMs(env);

  const store = new EscrowStore();
  const webhooks = new WebhookManager(store.events);
  // The poller and the API share one event store, so indexed events are served by /api/v1/chain/events.
  const eventStore = new InMemoryEventStore();
  const snapshotPath = env.STORE_SNAPSHOT_PATH?.trim();
  let snapshotController: SnapshotController | undefined;

  if (snapshotPath) {
    const intervalMs = parseSnapshotIntervalMs(env.STORE_SNAPSHOT_INTERVAL_MS);
    const loaded = loadSnapshotFileFn(snapshotPath, store, webhooks);
    if (!loaded) {
      store.seed();
    }
    snapshotController = startSnapshotPersistenceFn(
      store,
      {
        filePath: snapshotPath,
        intervalMs,
        eventStore,
      },
      webhooks,
    );
  } else {
    store.seed();
  }

  const indexer = new EventIndexer(eventStore);
  const app = createAppFn({
    store,
    webhooks,
    eventStore,
    eventIndexer: indexer,
    ...(snapshotController ? { snapshot: snapshotController } : {}),
  });

  const serverOptions: StartServerOptions = {
    app,
    port,
    timeouts,
    shutdownGraceMs,
    onShutdown: snapshotController ? () => snapshotController.stop() : undefined,
  };

  return {
    serverOptions,
    store,
    webhooks,
    eventStore,
    indexer,
    snapshotController,
  };
}

export function main(deps: MainDeps = {}): StartServerResult {
  const { serverOptions, indexer } = buildServerOptions(deps);
  const startServerFn = deps.startServerFn ?? startServer;
  const result = startServerFn(serverOptions);

  const indexerIntervalMs = deps.indexerIntervalMs ?? config.indexerIntervalMs;
  if (indexerIntervalMs > 0) {
    const poll = async () => {
      try {
        await withBackoff(() => indexer.runOnce());
      } catch (err) {
        console.error('Indexer error:', err instanceof Error ? err.message : err);
      }
    };
    console.log(`Starting indexer poller with interval ${indexerIntervalMs}ms`);
    void poll();
    setInterval(() => void poll(), indexerIntervalMs).unref();
  }

  return result;
}

if (require.main === module) {
  main();
}

export { createApp };
