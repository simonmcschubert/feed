// The HTTP side: the page, the API and the saved images.

import fs from 'node:fs';
import path from 'node:path';
import { Hono, type Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { IMAGE_TYPES } from './articles.ts';
import { MAX_PROFILE, type Discover } from './discover.ts';
import { FetchError } from './fetch.ts';
import { resolveSource } from './feeds.ts';
import type { Guard } from './guard.ts';
import { ValidationError, importData, templateFields } from './importer.ts';
import { oneLine } from './knowledge.ts';
import { sharedUrl, type Links } from './links.ts';
import type { Saver } from './saver.ts';
import { ADDED, DISCOVER_DAYS, KEEP_READ_DAYS, READER_STYLES, REACTIONS, TIERS, type Reaction, type Store, type Tier } from './store.ts';
import { SUMMARY_MODEL, type Summarizer } from './summarizer.ts';
import { sync, type Syncer } from './sync.ts';
import type { Updater } from './updater.ts';
import type { Transcriber } from './transcriber.ts';

export const APP_DIR = path.resolve(import.meta.dirname, '..', 'app');
const MAX_BODY = 20 * 1024 * 1024;
export const MAX_NOTE = 500; // characters of the note written when saving
const SECURITY_HEADERS = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };

// The page loads nothing from outside this server: articles are read from
// local copies, and the browser refuses anything else. The one exception is
// a podcast episode's audio, which its player in the reader loads from the
// podcast's host once Play is pressed (preload none), as a podcast app does.
export const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; media-src https:; " +
  "connect-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const FONTS = ['source-serif-4', 'source-serif-4-italic', 'inter', 'inter-italic', 'literata', 'literata-italic'];
export const STATIC: Record<string, [string, string]> = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/app.mjs': ['app.mjs', 'text/javascript; charset=utf-8'],
  '/markdown.mjs': ['markdown.mjs', 'text/javascript; charset=utf-8'],
  '/links.mjs': ['links.mjs', 'text/javascript; charset=utf-8'],
  '/diff.mjs': ['diff.mjs', 'text/javascript; charset=utf-8'],
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
  '/icon-192.png': ['icon-192.png', 'image/png'],
  '/icon-512.png': ['icon-512.png', 'image/png'],
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'],
  ...Object.fromEntries(FONTS.map((name) => [`/fonts/${name}.woff2`, [`fonts/${name}.woff2`, 'font/woff2']])),
};

export interface Deps {
  store: Store;
  syncer: Syncer;
  summarizer: Summarizer;
  transcriber: Transcriber;
  saver: Saver;
  discover: Discover;
  links: Links;
  updater: Updater;
  guard: () => Guard;
  syncMinutes: number;
  appDir?: string;
  log: (line: string) => void;
}

async function readJson(c: Context): Promise<Record<string, unknown>> {
  if (!(c.req.header('content-type') ?? '').toLowerCase().startsWith('application/json')) throw new ValidationError('Send JSON');
  let body: unknown;
  try {
    const text = await c.req.text();
    body = JSON.parse(text || '{}');
  } catch {
    throw new ValidationError('Invalid JSON');
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new ValidationError('Send a JSON object');
  return body as Record<string, unknown>;
}

const isId = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value);
const isTier = (value: unknown): value is Tier => (TIERS as readonly unknown[]).includes(value);

/** Whether a request to /share may add its link: a navigation the browser
 * started itself (the phone's share sheet, a bookmark, an address typed:
 * Sec-Fetch-Site none) or one from Feed's own page, not one another site
 * started, a prefetch, or a request without these headers. Otherwise the
 * page shows the link in the Add link field, to be added with Enter. */
export function shareMayAdd(method: string, header: (name: string) => string | undefined): boolean {
  const site = header('sec-fetch-site');
  const mode = header('sec-fetch-mode');
  const dest = header('sec-fetch-dest');
  return method === 'GET' && (site === 'none' || site === 'same-origin') && mode === 'navigate' && dest === 'document'
    && header('sec-purpose') === undefined && header('purpose') === undefined;
}

export function createApp(deps: Deps): Hono {
  const { store, syncer, summarizer, transcriber, saver, discover, links, updater } = deps;
  const appDir = deps.appDir ?? APP_DIR;
  // The page as it was when the server started: a `git pull` changes the
  // files, not this server's code, and a page newer than its server may
  // not load. The deploy script restarts the server.
  const files = new Map(Object.entries(STATIC).map(([route, [name]]) => [route, fs.readFileSync(path.join(appDir, name))]));
  const app = new Hono();

  app.use(async (c, next) => {
    const refused = deps.guard().refuse({
      method: c.req.method,
      host: c.req.header('host'),
      origin: c.req.header('origin'),
      secFetchSite: c.req.header('sec-fetch-site'),
      login: c.req.header('tailscale-user-login'),
    });
    if (refused) return c.json({ error: refused }, 403, { ...SECURITY_HEADERS, 'Cache-Control': 'no-store' });
    if (Number(c.req.header('content-length') ?? 0) > MAX_BODY) throw new ValidationError('Too large');
    await next();
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) c.res.headers.set(name, value);
    if (!c.res.headers.has('Cache-Control')) c.res.headers.set('Cache-Control', 'no-store');
  });

  app.onError((error, c) => {
    if (error instanceof ValidationError) return c.json({ error: error.message }, 400);
    if (error instanceof FetchError) return c.json({ error: error.message }, 502);
    if (error instanceof HTTPException) return c.json({ error: error.message }, error.status);
    try {
      deps.log(`error in ${c.req.method} ${c.req.path}: ${(error as Error)?.stack ?? error}`);
    } catch {
      // nowhere to write it
    }
    return c.json({ error: 'Something went wrong; the server log says what' }, 500);
  });

  app.notFound((c) => c.json({ error: 'Not found' }, 404));

  // --- the page

  for (const [route, [name, type]] of Object.entries(STATIC)) {
    app.get(route, (c) => {
      const headers: Record<string, string> = { 'Content-Type': type };
      if (name.endsWith('.html')) headers['Content-Security-Policy'] = CSP;
      return c.body(new Uint8Array(files.get(route)!), 200, headers);
    });
  }

  app.get('/img/:item{[0-9]+}/:file{[0-9]+\\.[a-z]+}', (c) => {
    const [number, extension] = c.req.param('file').split('.');
    const type = IMAGE_TYPES[extension];
    if (!type) return c.json({ error: 'Not found' }, 404);
    let body: Buffer;
    try {
      body = fs.readFileSync(path.join(store.images, String(Number(c.req.param('item'))), `${Number(number)}.${extension}`));
    } catch {
      return c.json({ error: 'Not found' }, 404);
    }
    return c.body(new Uint8Array(body), 200, { 'Content-Type': type, 'Cache-Control': 'private, max-age=86400' });
  });

  // --- reading

  // Discover: the profile and its revision (also with none: a suggestion
  // made from another one says so), a suggestion waiting, what Claude does,
  // and today's list once it is made (made: POST /api/discover makes it;
  // preparing: it is made once Claude has scored what waits).
  function discoverState() {
    return {
      ...discover.snapshot(),
      sources: store.sources().filter((s) => s.tier === 'discover').length,
      profile: store.profile(),
      profileRevision: store.profileRevision(),
      suggestion: store.pendingSuggestion(),
      keepDays: DISCOVER_DAYS,
      ...discover.current(),
    };
  }

  app.get('/api/ping', (c) => c.json({ app: 'feed' }));

  // Today's Discover list, once it is made. A GET (or HEAD) changes
  // nothing: a prefetch must not fix the day's list.
  app.get('/api/discover', (c) => c.json(discover.current()));

  app.get('/api/state', (c) => {
    const preset = store.defaultTemplate();
    return c.json({
      sources: store.sources().map(({ id, kind, platform, site, title, url, synced_at, error, auto_save, tier }) => ({ id, kind, platform, site, title, url, synced_at, error, auto_save: auto_save === 1, tier })),
      items: store.items(),
      discover: discoverState(),
      dataDir: store.dir,
      keepReadDays: KEEP_READ_DAYS,
      readerStyle: store.readerStyle(),
      syncing: syncer.syncing,
      lastSync: syncer.last,
      syncMinutes: deps.syncMinutes,
      templates: store.templates(),
      summaries: {
        ...summarizer.snapshot(),
        template: preset ? preset.id : null,
        waiting: store.waitingSummaries(),
        model: SUMMARY_MODEL,
      },
      transcripts: transcriber.snapshot(),
      saves: saver.snapshot(),
    });
  });

  app.get('/api/items/:id{[0-9]+}', (c) => {
    const item = store.item(Number(c.req.param('id')));
    return item ? c.json(item) : c.json({ error: 'No such item' }, 404);
  });

  // --- changes

  app.post('/api/sync', async (c) => c.json(await syncer.run()));

  // Today's Discover list, made now when a sync has not made it yet: the
  // page asks at the first view of the Discover tab that day. While Claude
  // scores, it answers preparing, and the list is made once scoring is over.
  // After a failed scoring call, until the next sync, asking again calls
  // Claude no more: the list is made from what is scored.
  app.post('/api/discover', (c) => c.json(discover.today()));

  // {url, tier: "following" (the default) or "discover"}.
  app.post('/api/sources', async (c) => {
    const { url: address, tier = 'following' } = await readJson(c);
    if (typeof address !== 'string' || !address.trim()) throw new ValidationError('Enter an address');
    if (!isTier(tier)) throw new ValidationError(`tier is one of: ${TIERS.join(', ')}`);
    const found = await resolveSource(address);
    const { id, result } = await syncer.lock.run(async () => {
      const id = store.addSource(found, tier);
      return { id, result: await sync(store, [id]) };
    });
    transcriber.wake();
    summarizer.wake();
    if (tier === 'discover') discover.wake(true); // its first items are scored
    const source = store.source(id)!;
    return c.json({ source: { id, kind: source.kind, platform: source.platform, site: source.site, title: source.title, tier: source.tier }, ...result });
  });

  // {tier: "following" or "discover"}: moves a source; Added stays in Following.
  app.post('/api/sources/:id{[0-9]+}/tier', async (c) => {
    const { tier } = await readJson(c);
    if (!isTier(tier)) throw new ValidationError(`Expected {tier: ${TIERS.map((t) => `"${t}"`).join(' or ')}}`);
    const source = store.source(Number(c.req.param('id')));
    if (!source) return c.json({ error: 'No such source' }, 404);
    if (source.kind === ADDED) throw new ValidationError('Added holds the links added in the Feed; it stays in Following');
    store.setTier(source.id, tier);
    // Its items not scored yet are scored, and nothing more: no other
    // source's items, no suggestion; the day's list is made after a sync or
    // by the Discover tab, and items an answer left out are tried again
    // after the next sync, as always.
    if (tier === 'discover') {
      discover.scoreSource(source.id);
    } else {
      transcriber.wake(); // its new videos and episodes get their summaries
      summarizer.wake();
    }
    return c.json({ ok: true });
  });

  app.delete('/api/sources/:id{[0-9]+}', async (c) => {
    const id = Number(c.req.param('id'));
    const source = store.source(id);
    if (!source) return c.json({ error: 'No such source' }, 404);
    if (source.kind === ADDED) throw new ValidationError('Added holds the links added in the Feed; it cannot be removed');
    await syncer.lock.run(() => store.deleteSource(id)); // a running sync would add items to it
    return c.json({ ok: true });
  });

  app.post('/api/items/:id{[0-9]+}/read', async (c) => {
    const { read } = await readJson(c);
    if (typeof read !== 'boolean') throw new ValidationError('Expected {read: true or false}');
    store.markRead([Number(c.req.param('id'))], read);
    return c.json({ ok: true });
  });

  // The reader opened the item: kept, and a Discover item without a
  // summary gets one. A POST, as it changes things (and may ask Claude).
  app.post('/api/items/:id{[0-9]+}/open', (c) => {
    const opened = store.opened(Number(c.req.param('id')));
    if (!opened) return c.json({ error: 'No such item' }, 404);
    if (opened.asked) {
      transcriber.wake(); // an episode without a transcript
      summarizer.wake();
    }
    return c.json({ ok: true, ...opened });
  });

  app.post('/api/read', async (c) => {
    const { ids } = await readJson(c);
    if (!Array.isArray(ids) || !ids.every(isId)) throw new ValidationError('Expected {ids: [numbers]}');
    store.markRead(ids, true);
    return c.json({ ok: true });
  });

  // Changes either or both of readerStyle and summaryTemplate (the default
  // template's id); both or none.
  app.post('/api/settings', async (c) => {
    const body = await readJson(c);
    if (!['readerStyle', 'summaryTemplate'].some((key) => key in body)) {
      throw new ValidationError('Expected readerStyle or summaryTemplate');
    }
    if ('readerStyle' in body && !(READER_STYLES as readonly unknown[]).includes(body.readerStyle)) {
      throw new ValidationError(`readerStyle is one of: ${READER_STYLES.join(', ')}`);
    }
    if ('summaryTemplate' in body && !(isId(body.summaryTemplate) && store.template(body.summaryTemplate))) {
      throw new ValidationError('summaryTemplate is the id of a template');
    }
    if ('readerStyle' in body) store.setReaderStyle(body.readerStyle as string);
    if ('summaryTemplate' in body) store.setDefaultTemplate(body.summaryTemplate as number);
    if ('summaryTemplate' in body) summarizer.wake();
    return c.json({ ok: true });
  });

  app.post('/api/templates', async (c) => {
    const { name, prompt } = templateFields(await readJson(c));
    return c.json({ template: store.template(store.addTemplate(name, prompt)) });
  });

  app.post('/api/templates/:id{[0-9]+}', async (c) => {
    const id = Number(c.req.param('id'));
    const { name, prompt } = templateFields(await readJson(c));
    if (!store.changeTemplate(id, name, prompt)) return c.json({ error: 'No such template' }, 404);
    return c.json({ template: store.template(id) });
  });

  app.delete('/api/templates/:id{[0-9]+}', (c) => {
    if (!store.removeTemplate(Number(c.req.param('id')))) return c.json({ error: 'No such template' }, 404);
    return c.json({ ok: true });
  });

  // Asks for a video's or an episode's summary, with {template: id}, or the
  // default template without one. It is made next; an episode without a
  // transcript is transcribed first, also after that failed.
  app.post('/api/items/:id{[0-9]+}/summarize', async (c) => {
    const { template } = await readJson(c);
    if (template !== undefined && template !== null && !(isId(template) && store.template(template))) {
      throw new ValidationError('template is the id of a template');
    }
    if (summarizer.find() === null) return c.json({ error: 'Summaries need Claude Code, which Feed did not find' }, 409);
    const id = Number(c.req.param('id'));
    const templateId = (template as number | undefined) ?? null;
    if (store.askSummary(id, templateId)) {
      summarizer.wake();
      return c.json({ ok: true });
    }
    const item = store.item(id);
    if (item?.kind === 'podcast' && !item.transcript) {
      if (transcriber.find() === null) return c.json({ error: 'Transcripts of podcasts need uv, which Feed did not find' }, 409);
      if (store.askTranscript(id, templateId)) {
        transcriber.wake();
        return c.json({ ok: true, transcribing: true });
      }
    }
    return c.json({ error: 'This item has no transcript to summarize' }, 404);
  });

  // --- reactions and saving to knowledge

  // {reaction: "like", "dislike" or null (neither)}.
  app.post('/api/items/:id{[0-9]+}/reaction', async (c) => {
    const { reaction } = await readJson(c);
    if (reaction !== null && !(REACTIONS as readonly unknown[]).includes(reaction)) {
      throw new ValidationError('Expected {reaction: "like", "dislike" or null}');
    }
    if (!store.setReaction(Number(c.req.param('id')), reaction as Reaction | null)) return c.json({ error: 'No such item' }, 404);
    discover.wake(); // enough new reactions: Claude suggests a change to the profile
    return c.json({ ok: true });
  });

  // Save, with {note} or without: saves the item to the knowledge repo once
  // it has a summary, and gives it 👍. Again once saved, nothing changes.
  app.post('/api/items/:id{[0-9]+}/save', async (c) => {
    const { note } = await readJson(c);
    if (note !== undefined && note !== null && (typeof note !== 'string' || note.length > MAX_NOTE)) {
      throw new ValidationError(`The note is text, up to ${MAX_NOTE} characters`);
    }
    if (summarizer.find() === null) return c.json({ error: 'Saving needs Claude Code, which Feed did not find' }, 409);
    const id = Number(c.req.param('id'));
    const state = store.askSave(id, typeof note === 'string' ? oneLine(note) || null : null);
    if (state === null) return c.json({ error: 'No such item' }, 404);
    if (state === 'waiting') {
      // A video or an episode without a summary gets one, also after its
      // summary failed; an episode without a transcript gets one first,
      // also after its transcription failed.
      const item = store.item(id);
      const media = item?.kind === 'video' || item?.kind === 'podcast';
      if (media && item.transcript && !item.summary && item.summary_state !== 'waiting' && store.askSummary(id, null)) {
        summarizer.wake();
      } else if (item?.kind === 'podcast' && !item.transcript && item.summary_state === 'failed' && store.askTranscript(id, null)) {
        transcriber.wake();
      }
      saver.wake();
    }
    discover.wake();
    return c.json({ ok: true, state });
  });

  // {on: true or false}: the source's new items are saved by themselves.
  app.post('/api/sources/:id{[0-9]+}/auto-save', async (c) => {
    const { on } = await readJson(c);
    if (typeof on !== 'boolean') throw new ValidationError('Expected {on: true or false}');
    if (!store.setAutoSave(Number(c.req.param('id')), on)) return c.json({ error: 'No such source' }, 404);
    return c.json({ ok: true });
  });

  // --- the interest profile of Discover (discover.ts)

  // {text}: the profile as written in Settings; empty removes it.
  app.post('/api/profile', async (c) => {
    const { text } = await readJson(c);
    if (typeof text !== 'string' || text.length > MAX_PROFILE) throw new ValidationError(`The profile is text, up to ${MAX_PROFILE.toLocaleString('en')} characters`);
    if (store.setProfile(text.trim())) discover.profileChanged(); // the items waiting are scored with it
    return c.json({ ok: true, profile: store.profile() });
  });

  // Draft pressed: Claude writes a profile in the background, which comes
  // back as a suggestion. While one is asked for or made, that is the one
  // (already: true), not a second call.
  app.post('/api/profile/draft', (c) => {
    if (discover.find() === null) return c.json({ error: 'Drafting needs Claude Code, which Feed did not find' }, 409);
    return c.json({ ok: true, already: !discover.askDraft() });
  });

  app.post('/api/profile/suggestions/:id{[0-9]+}/:decision{accept|dismiss}', (c) => {
    const accept = c.req.param('decision') === 'accept';
    if (!store.decideSuggestion(Number(c.req.param('id')), accept)) return c.json({ error: 'No such suggestion waiting' }, 404);
    if (accept) discover.profileChanged();
    return c.json({ ok: true, profile: store.profile() });
  });

  // --- links added by hand (links.ts)

  // {url}: adds a video or an article to Added, with its transcript or
  // text, and asks for its summary; or answers with the item that has it.
  app.post('/api/links', async (c) => {
    const { url } = await readJson(c);
    if (typeof url !== 'string') throw new ValidationError('Expected {url: "https://…"}');
    const added = await links.add(url);
    const item = store.item(added.id);
    return c.json({ ...added, kind: item?.kind ?? null, title: item?.title ?? null });
  });

  // The web app's share target (manifest.webmanifest): a page shared from
  // another app, with its address in url or, as Android sends it, in text.
  // Adds it as the Add link field does and opens the page on the item, or
  // shows the error in the field.
  app.get('/share', async (c) => {
    const page = (params: Record<string, string>) => c.redirect(`/#${new URLSearchParams(params)}`, 303);
    const url = sharedUrl(c.req.query('url'), c.req.query('text'));
    if (!url) return page({ error: 'No link found in what was shared' });
    if (!shareMayAdd(c.req.method, (name) => c.req.header(name))) return page({ add: url });
    try {
      return page({ item: String((await links.add(url)).id) });
    } catch (error) {
      if (!(error instanceof ValidationError || error instanceof FetchError)) throw error;
      return page({ add: url, error: error.message });
    }
  });

  // --- updates (updater.ts)

  // The version that runs, and what the last check found. A GET runs no git.
  app.get('/api/update', (c) => c.json(updater.snapshot()));

  // Fetches main and says what is new; only with updates on.
  app.post('/api/update/check', async (c) => {
    if (!updater.enabled) return c.json({ error: 'Updates from Feed are off on this server (FEED_UPDATES)' }, 409);
    try {
      await updater.check();
    } catch {
      // in the snapshot's error
    }
    return c.json(updater.snapshot());
  });

  // Update pressed: runs deploy/deploy when main has something new. It
  // restarts the service, so this server stops; the page waits for the new
  // version and reloads.
  app.post('/api/update', async (c) => {
    const refused = await updater.update();
    if (refused) return c.json({ ...updater.snapshot(), error: refused }, 409);
    return c.json({ ok: true, ...updater.snapshot() });
  });

  app.post('/api/import', async (c) => {
    const result = await importData(store, syncer, await readJson(c));
    transcriber.wake();
    summarizer.wake();
    deps.log(`import: ${result.sources.added} sources added, ${result.sources.skipped} skipped, ${result.sources.failed.length} failed; ${result.templates.added} templates added`);
    return c.json(result);
  });

  return app;
}
