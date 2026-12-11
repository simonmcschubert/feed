// A sync: fetches the sources, then the pages of new articles, the
// transcripts of new videos and those podcasts publish for their episodes,
// and cleans up and saves the articles with their images. The transcriber
// and the summarizer follow after each sync.

import { clean, downloadImages, type Pending } from './articles.ts';
import { FetchError, decodeHtml, fetchUrl } from './fetch.ts';
import { MAX_PAGE, fetchEntries, headInfo, pageTitle } from './feeds.ts';
import { localDate } from './knowledge.ts';
import { Lock, mapLimit } from './limit.ts';
import { ADDED, KEEP_READ_DAYS, clock, type Store } from './store.ts';
import { YouTubeBlocked, fetchPodcastTranscript, fetchTranscript } from './transcripts.ts';

const WORKERS = 6;
const CLEANERS = 3;

// Tests stand in for these.
export const steps = { fetchEntries, fetchTranscript, fetchPodcastTranscript };

export interface SyncResult {
  added: number;
  errors: Record<number, string>;
  saved: number; // articles cleaned up and saved
  failed: number; // articles that could not be saved
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export async function sync(store: Store, sourceIds: number[] | null = null): Promise<SyncResult> {
  // Added has no feed: its links come in by hand (links.ts).
  let sources = store.sources().filter((s) => s.kind !== ADDED);
  if (sourceIds) sources = sources.filter((s) => sourceIds.includes(s.id));
  const results = await mapLimit(sources, WORKERS, async (source) => {
    try {
      return { entries: await steps.fetchEntries(source), error: null };
    } catch (error) {
      if (!(error instanceof FetchError)) throw error;
      return { entries: null, error: error.message };
    }
  });
  let added = 0;
  const errors: Record<number, string> = {};
  sources.forEach((source, index) => {
    const { entries, error } = results[index];
    if (error !== null || !entries) {
      store.syncFailed(source.id, error ?? 'failed');
      errors[source.id] = error ?? 'failed';
    } else {
      added += store.addEntries(source.id, entries);
    }
  });

  const transcripts = store.transcriptsToFetch();
  await Promise.all([
    mapLimit(store.pagesToFetch(), WORKERS, async (item) => {
      try {
        const page = await fetchUrl(item.url, MAX_PAGE, { accept: 'text/html,application/xhtml+xml' });
        const text = decodeHtml(page.body, page.contentType);
        const title = item.source_kind === 'sitemap' ? pageTitle(headInfo(text)) : null;
        store.pageFetched(item.id, page.url, text, title);
      } catch (error) {
        if (!(error instanceof FetchError)) throw error;
        store.pageFailed(item.id, error.message);
      }
    }),
    mapLimit(transcripts.filter((t) => t.kind === 'podcast'), WORKERS, async (item) => {
      try {
        store.transcriptFetched(item.id, await steps.fetchPodcastTranscript(item.transcript_url!, item.transcript_type ?? ''));
      } catch (error) {
        if (!(error instanceof FetchError)) throw error;
        store.transcriptFailed(item.id, error.message);
      }
    }),
    // One at a time, as YouTube refuses a network that asks too fast; once
    // it refuses, the others wait for the next sync.
    (async () => {
      for (const item of transcripts.filter((t) => t.kind !== 'podcast')) {
        if (!(await videoTranscript(store, item.id, item.url))) break;
      }
    })(),
  ]);

  const { saved, failed } = await saveArticles(store);
  store.prune(clock.now() - KEEP_READ_DAYS * 86400);
  store.expire(clock.now(), localDate(clock.now())); // Discover items nobody touched
  return { added, errors, saved, failed };
}

/** Fetches a video's transcript and keeps it, or why there is none. False
 * when YouTube refuses this network: then the try does not count. */
export async function videoTranscript(store: Store, id: number, url: string): Promise<boolean> {
  try {
    store.transcriptFetched(id, await steps.fetchTranscript(url));
  } catch (error) {
    if (!(error instanceof FetchError)) throw error;
    const blocked = error instanceof YouTubeBlocked;
    store.transcriptFailed(id, error.message, !blocked);
    return !blocked;
  }
  return true;
}

/** Cleans up the articles waiting for it and saves them with their images. */
export async function saveArticles(store: Store): Promise<{ saved: number; failed: number }> {
  let saved = 0;
  let failed = 0;
  await mapLimit(store.pending(), CLEANERS, async (item: Pending) => {
    const done = await cleanAndSave(store, item);
    if (done === 'saved') saved++;
    else if (done === 'failed') failed++;
  });
  return { saved, failed };
}

/** Cleans up one article waiting for it and saves it with its images, or
 * marks it failed. null when it was no longer waiting (done meanwhile, or
 * its source removed). */
export async function cleanAndSave(store: Store, item: Pending): Promise<'saved' | 'failed' | null> {
  const raw = store.raw(item.id);
  if (raw === null) return null;
  let result: { html: string; removed: Record<string, number> };
  try {
    result = clean(raw, item);
  } catch (error) {
    return store.cleanupFailed(item.id, `Cleanup failed: ${message(error)}`.slice(0, 500)) ? 'failed' : null;
  }
  if (!result.html.trim()) return store.cleanupFailed(item.id, 'No article text found') ? 'failed' : null;
  const { html, images } = await downloadImages(item.id, result.html);
  return store.saveArticle(item.id, html, result.removed, images) ? 'saved' : null;
}

/** Runs syncs one at a time: on start, every `everyMinutes`, and when asked.
 * Asked while one runs, the answer is that one's. */
export class Syncer {
  readonly lock = new Lock(); // also held while a source is removed
  private current: Promise<SyncResult> | null = null;
  private timer: NodeJS.Timeout | null = null;
  last: { at: number; added: number; errors: number } | null = null;
  readonly store: Store;
  readonly after: () => void;
  readonly log: (line: string) => void;

  constructor(store: Store, after: () => void, log: (line: string) => void = () => {}) {
    this.store = store;
    this.after = after; // the summarizer's turn
    this.log = log;
  }

  get syncing(): boolean {
    return this.current !== null;
  }

  /** The sync running now, or a new one. */
  run(): Promise<SyncResult> {
    if (this.current) return this.current;
    const started = Date.now();
    this.current = this.lock.run(() => sync(this.store)).then((result) => {
      const failed = Object.keys(result.errors).length;
      this.last = { at: clock.now(), added: result.added, errors: failed };
      this.log(`sync: ${result.added} new, ${result.saved} articles saved, ${result.failed} not saved, ${failed} sources failed (${((Date.now() - started) / 1000).toFixed(1)} s)`);
      for (const [id, error] of Object.entries(result.errors)) this.log(`sync: source ${id}: ${error}`);
      return result;
    }).finally(() => {
      this.current = null;
      this.after();
    });
    return this.current;
  }

  /** Syncs now and then every `everyMinutes` (0: only when asked). */
  start(everyMinutes: number): void {
    const tick = () => {
      this.run().catch((error) => this.log(`sync failed: ${(error as Error)?.stack ?? error}`));
    };
    tick();
    if (everyMinutes > 0) this.timer = setInterval(tick, everyMinutes * 60_000);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
