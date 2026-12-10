// Starts Feed: the store, the transcriber, the summarizer, the syncs on a
// timer and the HTTP server on 127.0.0.1.

import type { AddressInfo } from 'node:net';
import { serve, type ServerType } from '@hono/node-server';
import { createApp } from './app.ts';
import type { Config } from './config.ts';
import { Discover } from './discover.ts';
import { Guard } from './guard.ts';
import { Links } from './links.ts';
import { Saver } from './saver.ts';
import { Store } from './store.ts';
import { Summarizer, findClaude } from './summarizer.ts';
import { Syncer } from './sync.ts';
import { Updater } from './updater.ts';
import { Transcriber, findUv } from './transcriber.ts';

export interface Feed {
  port: number;
  publicOrigin: string;
  store: Store;
  syncer: Syncer;
  summarizer: Summarizer;
  transcriber: Transcriber;
  saver: Saver;
  discover: Discover;
  updater: Updater;
  close(): Promise<void>;
}

export interface StartOptions {
  findClaude?: () => string | null;
  findUv?: () => string | null;
  whisperScript?: string; // tests stand in for Whisper
  appDir?: string;
  log?: (line: string) => void;
  syncOnStart?: boolean; // tests turn the syncs on a timer off
  repoDir?: string; // the git checkout Feed runs from; tests name another
  deploy?: string; // the script the Update button runs; tests name another
}

export const log = (line: string) => process.stderr.write(`${line}\n`);

export async function start(config: Config, options: StartOptions = {}): Promise<Feed> {
  const write = options.log ?? log;
  const store = new Store(config.dataDir);
  const summarizer = new Summarizer(store, options.findClaude ?? findClaude, write);
  const transcriber = new Transcriber(store, options.findUv ?? findUv,
    { model: config.whisperModel, threads: config.whisperThreads, script: options.whisperScript }, write);
  transcriber.after = () => summarizer.wake(); // an episode's transcript: its summary next
  const saver = new Saver(store, summarizer, { dir: config.knowledgeDir, remote: config.knowledgeRemote }, write);
  saver.transcribe = () => transcriber.wake(); // an episode a save waits for
  summarizer.after = () => saver.wake(); // a video's summary may be what a save waits for
  const discover = new Discover(store, options.findClaude ?? findClaude, config.knowledgeDir, write);
  const syncer = new Syncer(store, () => {
    transcriber.wake();
    summarizer.wake();
    saver.wake(true); // failed saves are tried again once per sync
    discover.wake(true); // new Discover items are scored; today's list is made
  }, write);
  const updater = new Updater({ enabled: config.updates, repoDir: options.repoDir, deploy: options.deploy, log: write });
  await updater.start();
  let guard: Guard | null = null;
  const app = createApp({
    store,
    syncer,
    summarizer,
    transcriber,
    saver,
    discover,
    links: new Links(store, summarizer, write),
    updater,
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
  saver.wake(); // saves left waiting when the server stopped
  transcriber.wake(); // episodes left waiting

  let closed: Promise<void> | null = null;
  return {
    port,
    publicOrigin,
    store,
    syncer,
    summarizer,
    transcriber,
    saver,
    discover,
    updater,
    close() {
      closed ??= (async () => {
        syncer.stop();
        summarizer.close();
        transcriber.close();
        saver.close();
        discover.close();
        updater.close();
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
          if ('closeAllConnections' in server) (server as unknown as { closeAllConnections(): void }).closeAllConnections();
        });
        await summarizer.idle();
        await transcriber.idle();
        await saver.idle();
        await discover.idle();
        // A sync running now may finish for a few seconds; one that takes
        // longer fails at its next write, and the next start syncs again.
        await Promise.race([syncer.lock.run(() => undefined), new Promise((resolve) => setTimeout(resolve, 5000).unref())]);
        store.close();
      })();
      return closed;
    },
  };
}
