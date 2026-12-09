// Starts Feed: the store, the summarizer, the syncs on a timer and the HTTP
// server on 127.0.0.1.

import type { AddressInfo } from 'node:net';
import { serve, type ServerType } from '@hono/node-server';
import { createApp } from './app.ts';
import type { Config } from './config.ts';
import { Guard } from './guard.ts';
import { Store } from './store.ts';
import { Summarizer, findClaude } from './summarizer.ts';
import { Syncer } from './sync.ts';

export interface Feed {
  port: number;
  publicOrigin: string;
  store: Store;
  syncer: Syncer;
  summarizer: Summarizer;
  close(): Promise<void>;
}

export interface StartOptions {
  findClaude?: () => string | null;
  appDir?: string;
  log?: (line: string) => void;
  syncOnStart?: boolean; // tests turn the syncs on a timer off
}

export const log = (line: string) => process.stderr.write(`${line}\n`);

export async function start(config: Config, options: StartOptions = {}): Promise<Feed> {
  const write = options.log ?? log;
  const store = new Store(config.dataDir);
  const summarizer = new Summarizer(store, options.findClaude ?? findClaude, write);
  const syncer = new Syncer(store, () => summarizer.wake(), write);
  let guard: Guard | null = null;
  const app = createApp({
    store,
    syncer,
    summarizer,
    guard: () => guard!,
    syncMinutes: config.syncMinutes,
    appDir: options.appDir,
    log: write,
  });
  let server: ServerType;
  try {
    server = await new Promise<ServerType>((resolve, reject) => {
      const s = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: config.port }, () => resolve(s));
      s.once('error', reject);
    });
  } catch (error) {
    store.close();
    throw error;
  }
  const port = (server.address() as AddressInfo).port;
  const publicOrigin = config.publicOrigin ?? `http://localhost:${port}`;
  guard = new Guard({ publicOrigin, owner: config.owner, dev: config.dev, port });
  if (options.syncOnStart !== false) syncer.start(config.syncMinutes);

  let closed: Promise<void> | null = null;
  return {
    port,
    publicOrigin,
    store,
    syncer,
    summarizer,
    close() {
      closed ??= (async () => {
        syncer.stop();
        summarizer.close();
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
          if ('closeAllConnections' in server) (server as unknown as { closeAllConnections(): void }).closeAllConnections();
        });
        await summarizer.idle();
        // A sync running now may finish for a few seconds; one that takes
        // longer fails at its next write, and the next start syncs again.
        await Promise.race([syncer.lock.run(() => undefined), new Promise((resolve) => setTimeout(resolve, 5000).unref())]);
        store.close();
      })();
      return closed;
    },
  };
}
