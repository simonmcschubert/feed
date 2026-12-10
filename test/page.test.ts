// The page (app/app.mjs) in jsdom, against a Feed started here: what it asks
// of the server when an item is opened or named in the address (/share),
// where it shows a link shared from elsewhere, and how the Discover tab gets
// today's list.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { JSDOM, type DOMWindow } from 'jsdom';
import { APP_DIR } from '../src/app.ts';
import { localDate } from '../src/knowledge.ts';
import { clock } from '../src/store.ts';
import { TestFeed, commit, fakeClaude, git, isolateGit, tempDir, updateRepos } from './helpers.ts';

const realFetch = globalThis.fetch;
const realSetInterval = globalThis.setInterval;
const realTimeout = AbortSignal.timeout;

let feed: TestFeed;
let pages = 0;
let pending = 0; // the page's requests not answered yet
const held = new Map<string, { until: Promise<void>; release: () => void }>(); // requests ("GET /api/items/1") held back
const failing = new Set<string>(); // requests answered once with 503, as by a server starting

/** Holds the page's requests `request` back until release() is called. */
function hold(request: string): () => void {
  let release!: () => void;
  const until = new Promise<void>((resolve) => { release = resolve; });
  held.set(request, { until, release });
  return () => {
    held.delete(request);
    release();
  };
}

beforeEach(async (t) => {
  const dir = tempDir(t as unknown as { after: (fn: () => void) => void });
  feed = await new TestFeed(dir).start({ claude: fakeClaude(path.join(dir, 'bin')) });
});

afterEach(async () => {
  AbortSignal.timeout = realTimeout;
  failing.clear();
  for (const { release } of held.values()) release();
  held.clear();
  await until(() => pending === 0);
  await feed.stop();
});

/** Waits until `done` is true, 3 s (`ms`) at most. */
async function until(done: () => unknown, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!done()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

interface Page {
  main: HTMLElement;
  requests: string[]; // "POST /api/items/1/open"
  storage: Storage;
  window: DOMWindow;
}

/** Loads the page at `/${hash}`, with `tab` as the tab kept in the browser,
 * as a fresh copy of app.mjs whose requests go to the Feed started here
 * (from its own origin, as the browser sends them). */
async function openPage(hash: string, tab = 'following'): Promise<Page> {
  const base = `http://127.0.0.1:${feed.port}`;
  const html = fs.readFileSync(path.join(APP_DIR, 'index.html'), 'utf8').replace(/<script\b[^>]*><\/script>/, '');
  const { window } = new JSDOM(html, { url: `${base}/${hash}` });
  window.localStorage.setItem('feed.tab', tab);
  window.HTMLElement.prototype.scrollIntoView = () => {};
  const requests: string[] = [];
  Object.assign(globalThis, {
    window, document: window.document, location: window.location, history: window.history,
    addEventListener: window.addEventListener.bind(window),
    scrollY: 0, scrollTo: () => {}, scrollBy: () => {}, confirm: () => true,
    fetch: async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET';
      requests.push(`${method} ${url}`);
      pending++;
      try {
        const wait = held.get(`${method} ${url}`)?.until;
        if (wait) {
          await new Promise<void>((resolve, reject) => {
            wait.then(resolve);
            init.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
          });
        }
        if (failing.delete(`${method} ${url}`)) return new Response(JSON.stringify({ error: 'Feed is starting' }), { status: 503 });
        return await realFetch(new URL(url, base), { ...init, headers: { ...(init.headers as Record<string, string>), ...(method === 'GET' ? {} : { Origin: base }) } });
      } finally {
        pending--;
      }
    },
  });
  globalThis.setInterval = (() => 0) as unknown as typeof setInterval; // the page's refresh every minute
  try {
    await import(`${pathToFileURL(path.join(APP_DIR, 'app.mjs')).href}?page=${++pages}`);
  } finally {
    globalThis.setInterval = realSetInterval;
  }
  const main = window.document.getElementById('main')!;
  await until(() => !main.textContent!.includes('Loading…'));
  return { main, requests, storage: window.localStorage, window };
}

/** The page loads what is new, as when its window is shown again. */
function refresh(page: Page): void {
  Object.defineProperty(page.window.document, 'hidden', { configurable: true, get: () => false });
  page.window.document.dispatchEvent(new page.window.Event('visibilitychange'));
}

/** Settings, as Ctrl+2 opens it. */
function settings(page: Page): void {
  page.window.dispatchEvent(new page.window.KeyboardEvent('keydown', { key: '2', ctrlKey: true }));
}

/** A Discover article, saved here and scored; in today's list with `pick`. */
function discoverItem(title: string, score = 70): number {
  const store = feed.feed.store;
  const source = store.sources().find((s) => s.tier === 'discover')?.id
    ?? store.addSource({ kind: 'feed', platform: null, site: 'pool.example', title: 'Pool', url: 'https://pool.example/', fetch_url: 'https://pool.example/feed' }, 'discover');
  return store.run(
    "INSERT INTO items (source_id, key, kind, state, title, url, added_at, content, score, reason, fits_profile, scored_at) VALUES (?, ?, 'article', 'ready', ?, ?, ?, '<p>The text.</p>', ?, 'Why', 1, ?)",
    [source, title, title, `https://pool.example/${encodeURIComponent(title)}`, clock.now(), score, clock.now()],
  ).lastInsertRowid;
}

const opened = (id: number) => feed.feed.store.query<{ opened_at: number | null }>('SELECT opened_at FROM items WHERE id = ?', [id])[0].opened_at;
const readerTitle = (page: Page) => page.main.querySelector('article.reader h1')?.textContent ?? null;

test('an item the address names (#item=, from /share) is shown and noted nowhere; opening it from the list notes it', async () => {
  const id = discoverItem('Shared');
  feed.feed.store.setProfile('- AI');
  assert.equal(feed.feed.store.makePicks(localDate(clock.now())), 1);
  const page = await openPage(`#item=${id}`, 'discover');
  await until(() => readerTitle(page) === 'Shared');
  await until(() => pending === 0);
  assert.ok(page.requests.includes(`GET /api/items/${id}`));
  assert.ok(!page.requests.some((r) => r.startsWith('POST')), page.requests.join('\n'));
  assert.equal(opened(id), null);
  assert.deepEqual(feed.feed.store.query('SELECT item_id FROM article_asks'), [], 'no summary asked for');

  (page.main.querySelector('.reader-bar button') as HTMLElement).click(); // ← Feed
  (page.main.querySelector('.items .pick') as HTMLElement).click();
  await until(() => opened(id) !== null);
  assert.ok(page.requests.includes(`POST /api/items/${id}/open`));
  assert.deepEqual(feed.feed.store.query('SELECT item_id FROM article_asks').map((r) => r.item_id), [id], 'the summary of a Discover item opened');
});

test('a shared Discover item that is not in today’s list is shown, not said to be gone', async () => {
  const id = discoverItem('Not picked');
  const page = await openPage(`#item=${id}`);
  await until(() => readerTitle(page) === 'Not picked');
  assert.equal(page.main.ownerDocument.getElementById('toast')!.hidden, true);
  assert.equal(opened(id), null);
  const gone = await openPage('#item=999');
  await until(() => !gone.main.ownerDocument.getElementById('toast')!.hidden);
  assert.equal(gone.main.ownerDocument.getElementById('toast')!.textContent, 'The shared item is no longer in Feed');
});

test('a link shared from elsewhere waits in the Add link field of Following, also when Discover was the tab', async () => {
  const page = await openPage(`#${new URLSearchParams({ add: 'https://example.com/post' })}`, 'discover');
  const field = () => page.main.querySelector<HTMLInputElement>('input[name="link"]');
  await until(() => field());
  assert.equal(field()!.value, 'https://example.com/post');
  assert.match(page.main.textContent!, /Shared from elsewhere: Enter adds it\./);
  assert.equal(page.main.querySelector('.feed-tabs .active')!.textContent, 'Following');
  assert.equal(page.storage.getItem('feed.tab'), 'following');
  assert.ok(!page.requests.includes('POST /api/links'), 'nothing added before Enter');
});

test('the Discover tab makes today’s list with a POST; the state alone does not', async () => {
  const id = discoverItem('Today', 80);
  feed.feed.store.setProfile('- AI');
  const following = await openPage('');
  await until(() => pending === 0);
  assert.deepEqual(feed.feed.store.picks(localDate(clock.now())), [], 'Following asks for no list');
  assert.ok(!following.requests.some((r) => r.includes('/api/discover')));
  const page = await openPage('', 'discover');
  await until(() => page.main.querySelector('.items .pick'));
  assert.ok(page.requests.includes('POST /api/discover'), page.requests.join('\n'));
  assert.ok(!page.requests.includes('GET /api/discover'));
  assert.deepEqual(feed.feed.store.picks(localDate(clock.now())).map((p) => p.id), [id]);
});

test('a shared item or link is shown before anything makes today’s list; the list is made once the Discover feed shows', async () => {
  const store = feed.feed.store;
  const best = discoverItem('Best', 80);
  const shared = discoverItem('Shared', 60);
  store.setProfile('- AI');
  const day = localDate(clock.now());

  const link = await openPage(`#${new URLSearchParams({ add: 'https://example.com/post' })}`, 'discover');
  await until(() => link.main.querySelector<HTMLInputElement>('input[name="link"]')?.value === 'https://example.com/post');
  await until(() => pending === 0);
  assert.ok(!link.requests.includes('POST /api/discover'), link.requests.join('\n'));
  assert.equal(store.dayMade(day), false, 'shown in Following: no list');

  const page = await openPage(`#item=${shared}`, 'discover');
  await until(() => readerTitle(page) === 'Shared');
  await until(() => pending === 0);
  assert.ok(!page.requests.includes('POST /api/discover'), page.requests.join('\n'));
  assert.equal(store.dayMade(day), false, 'shown in the reader: no list');

  (page.main.querySelector('.reader-bar button') as HTMLElement).click(); // ← Feed: Discover shows
  await until(() => page.main.querySelectorAll('.items .pick').length === 2);
  assert.ok(page.requests.includes('POST /api/discover'));
  assert.deepEqual(store.picks(day).map((p) => p.id), [best, shared]);
});

test('the reader shows what changes of an item in neither list (a Discover item not picked today)', async () => {
  const id = discoverItem('Elsewhere');
  const page = await openPage(`#item=${id}`);
  await until(() => readerTitle(page) === 'Elsewhere');
  await until(() => pending === 0);
  feed.feed.store.articleSummaryMade(id, 'A fresh summary.', 'Briefing');
  feed.feed.store.setReaction(id, 'like');
  refresh(page);
  await until(() => page.main.querySelector('article.reader .summary')?.textContent!.includes('A fresh summary.'));
  assert.equal(page.main.querySelector('.reader-bar .react[aria-label="More like this"]')!.getAttribute('aria-pressed'), 'true');
  assert.ok(page.requests.filter((r) => r === `GET /api/items/${id}`).length >= 2, 'asked for by itself');

  // Gone in the meantime (expired): it stays as it is.
  feed.feed.store.run('DELETE FROM reactions');
  assert.equal(feed.feed.store.expire(clock.now() + 30 * 86400, '2000-01-01'), 1);
  refresh(page);
  await until(() => pending === 0);
  assert.equal(readerTitle(page), 'Elsewhere');
});

test('today’s picks stay in the Discover tab after the profile is removed, with Mark all read', async () => {
  const store = feed.feed.store;
  const id = discoverItem('Picked', 80);
  store.setProfile('- AI');
  assert.equal(store.makePicks(localDate(clock.now())), 1);
  store.setProfile('');
  const page = await openPage('', 'discover');
  await until(() => page.main.querySelector('.items .pick'));
  const markAll = () => [...page.main.querySelectorAll('button')].find((b) => b.textContent === 'Mark all read')!;
  assert.equal(markAll().disabled, false);
  assert.doesNotMatch(page.main.textContent!, /there is none yet/);

  // All read: no rows, and nothing to mark.
  store.markRead([id], true);
  refresh(page);
  await until(() => page.main.textContent!.includes('All of today’s picks are read.'));
  assert.equal(markAll().disabled, true);
});

test('a suggestion made from a profile that was removed since says so', async () => {
  const store = feed.feed.store;
  store.setProfile('- AI');
  store.run("INSERT INTO profile_suggestions (kind, text, reason, base, base_revision, created_at) VALUES ('update', '- AI\n- Evals', 'Liked evals', '- AI', ?, ?)",
    [store.profileRevision(), clock.now()]);
  const page = await openPage('');
  settings(page);
  await until(() => page.main.querySelector('.suggestion'));
  assert.equal(page.main.querySelector('.suggestion .bad'), null, 'made from the profile as it is');

  store.setProfile('');
  refresh(page);
  await until(() => page.main.querySelector('.suggestion .bad'));
  assert.match(page.main.querySelector('.suggestion .bad')!.textContent!, /The profile was removed after this was suggested/);
});

test('a suggestion too long to compare with the profile line by line is shown whole', async () => {
  const store = feed.feed.store;
  const long = (word: string) => Array.from({ length: 600 }, (_, i) => `- ${word} ${i}`).join('\n');
  store.setProfile(long('old'));
  store.run("INSERT INTO profile_suggestions (kind, text, reason, base, base_revision, created_at) VALUES ('update', ?, 'Long', ?, ?, ?)",
    [long('new'), long('old'), store.profileRevision(), clock.now()]);
  const page = await openPage('');
  settings(page);
  await until(() => page.main.querySelector('.suggestion'));
  assert.match(page.main.querySelector('.suggestion')!.textContent!, /Too long to compare line by line/);
  assert.equal(page.main.querySelector('.suggestion pre.diff')!.textContent, long('new'));
  assert.equal(page.main.querySelector('.suggestion .removed'), null);
});

test('while a shared item is fetched, neither a refresh nor a view shown makes today’s list; the Discover feed does after', async () => {
  const store = feed.feed.store;
  const best = discoverItem('Best', 80);
  const shared = discoverItem('Shared', 60);
  store.setProfile('- AI');
  const day = localDate(clock.now());
  const release = hold(`GET /api/items/${shared}`);
  const page = await openPage(`#item=${shared}`, 'discover');
  await until(() => page.requests.includes(`GET /api/items/${shared}`));
  const before = page.requests.length;
  refresh(page); // the window shown again
  page.window.dispatchEvent(new page.window.KeyboardEvent('keydown', { key: '1', ctrlKey: true })); // Ctrl+1: the feed
  await until(() => page.requests.length > before && pending === 1); // all but the item held
  assert.ok(!page.requests.includes('POST /api/discover'), page.requests.join('\n'));
  assert.equal(store.dayMade(day), false);

  release();
  await until(() => readerTitle(page) === 'Shared');
  await until(() => pending === 0);
  assert.ok(!page.requests.includes('POST /api/discover'), 'the reader shows, not the Discover feed');
  assert.equal(store.dayMade(day), false);
  (page.main.querySelector('.reader-bar button') as HTMLElement).click(); // ← Feed: Discover shows
  await until(() => page.main.querySelectorAll('.items .pick').length === 2);
  assert.deepEqual(store.picks(day).map((p) => p.id), [best, shared]);
});

test('a shared item that comes while the first state loads is shown, and nothing makes today’s list before it', async () => {
  const store = feed.feed.store;
  const best = discoverItem('Best', 80);
  const shared = discoverItem('Shared', 60);
  store.setProfile('- AI');
  const day = localDate(clock.now());
  const release = hold('GET /api/state');
  const opening = openPage('', 'discover');
  await until(() => pending === 1); // the first state, held
  location.hash = `#item=${shared}`; // the page's address (openPage made it global)
  await new Promise((resolve) => setTimeout(resolve, 50)); // its hashchange comes meanwhile
  release();
  const page = await opening;
  await until(() => readerTitle(page) === 'Shared');
  await until(() => pending === 0);
  assert.ok(!page.requests.includes('POST /api/discover'), page.requests.join('\n'));
  assert.equal(store.dayMade(day), false);

  (page.main.querySelector('.reader-bar button') as HTMLElement).click(); // ← Feed: Discover shows
  await until(() => page.main.querySelectorAll('.items .pick').length === 2);
  assert.deepEqual(store.picks(day).map((p) => p.id), [best, shared]);
});

test('Sync pressed while a shared item is fetched waits until the item shows, as the sync makes today’s list', async () => {
  const store = feed.feed.store;
  // A Discover source whose sync fails at once (Feed itself has no such feed).
  store.addSource({ kind: 'feed', platform: null, site: '127.0.0.1', title: 'Pool', url: `http://127.0.0.1:${feed.port}/`, fetch_url: `http://127.0.0.1:${feed.port}/no-feed` }, 'discover');
  const best = discoverItem('Best', 80);
  const shared = discoverItem('Shared', 60);
  store.setProfile('- AI');
  const day = localDate(clock.now());
  const release = hold(`GET /api/items/${shared}`);
  const page = await openPage(`#item=${shared}`, 'discover');
  await until(() => page.requests.includes(`GET /api/items/${shared}`));
  page.window.document.getElementById('sync')!.click();
  await new Promise((resolve) => setTimeout(resolve, 300));
  await until(() => pending === 1); // all but the item held
  await feed.feed.discover.idle();
  assert.ok(!page.requests.includes('POST /api/sync'), page.requests.join('\n'));
  assert.equal(store.dayMade(day), false);

  release();
  await until(() => readerTitle(page) === 'Shared');
  await until(() => page.requests.includes('POST /api/sync') && pending === 0);
  await feed.feed.discover.idle();
  assert.equal(readerTitle(page), 'Shared', 'the reader stays');
  assert.ok(!page.requests.includes('POST /api/discover'), 'the reader shows, not the Discover feed');
  assert.deepEqual(store.picks(day).map((p) => p.id), [best, shared], 'made by the sync, after the item showed');
});

test('a shared item named when the first state failed shows once a refresh loads the state, before anything makes today’s list', async () => {
  const store = feed.feed.store;
  const best = discoverItem('Best', 80);
  const shared = discoverItem('Shared', 60);
  store.setProfile('- AI');
  const day = localDate(clock.now());
  failing.add('GET /api/state');
  const page = await openPage(`#item=${shared}`, 'discover');
  assert.equal(page.main.textContent, 'Feed is starting');
  refresh(page); // the window shown again
  await until(() => readerTitle(page) === 'Shared');
  await until(() => pending === 0);
  assert.ok(!page.requests.includes('POST /api/discover'), page.requests.join('\n'));
  assert.equal(store.dayMade(day), false);

  // Started now: a share that comes later shows too.
  location.hash = `#item=${best}`;
  await until(() => readerTitle(page) === 'Best');
});

test('Sync pressed while the address names a shared item whose hashchange is still to come shows the item first', async () => {
  const store = feed.feed.store;
  store.addSource({ kind: 'feed', platform: null, site: '127.0.0.1', title: 'Pool', url: `http://127.0.0.1:${feed.port}/`, fetch_url: `http://127.0.0.1:${feed.port}/no-feed` }, 'discover');
  const shared = discoverItem('Shared', 60);
  store.setProfile('- AI');
  const page = await openPage('');
  await until(() => pending === 0);
  location.hash = `#item=${shared}`;
  page.window.document.getElementById('sync')!.click(); // before its hashchange
  await until(() => readerTitle(page) === 'Shared');
  await until(() => page.requests.includes('POST /api/sync') && pending === 0);
  const item = page.requests.indexOf(`GET /api/items/${shared}`);
  assert.ok(item >= 0 && item < page.requests.indexOf('POST /api/sync'), page.requests.join('\n'));
  assert.equal(page.requests.filter((r) => r === `GET /api/items/${shared}`).length, 1, 'shown once');
  assert.equal(readerTitle(page), 'Shared');
});

test('a shared item that does not come in time is given up: Sync goes on, and the page loads what is new while it waits', async () => {
  const store = feed.feed.store;
  store.addSource({ kind: 'feed', platform: null, site: '127.0.0.1', title: 'Pool', url: `http://127.0.0.1:${feed.port}/`, fetch_url: `http://127.0.0.1:${feed.port}/no-feed` }, 'discover');
  const shared = discoverItem('Shared', 60);
  const timeout = new AbortController(); // the shared item's timeout, ended here
  AbortSignal.timeout = () => timeout.signal;
  hold(`GET /api/items/${shared}`); // never answered
  const page = await openPage(`#item=${shared}`);
  await until(() => page.requests.includes(`GET /api/items/${shared}`));
  page.window.document.getElementById('sync')!.click();
  const states = () => page.requests.filter((r) => r === 'GET /api/state').length;
  const before = states();
  refresh(page); // the window shown again while Sync waits
  await until(() => states() > before && pending === 1);
  assert.ok(!page.requests.includes('POST /api/sync'), page.requests.join('\n'));

  timeout.abort(new DOMException('The operation timed out.', 'TimeoutError'));
  await until(() => page.requests.includes('POST /api/sync') && pending === 0);
  assert.equal(page.window.document.getElementById('toast')!.textContent, 'Feed took too long to answer');
  assert.equal(readerTitle(page), null);
  await until(() => page.window.document.getElementById('status')!.textContent !== 'Syncing…');
});

test('a source picked in Following that moved to Discover elsewhere: refreshed, Following shows all sources and what is unread', async () => {
  const store = feed.feed.store;
  const source = (name: string) => store.addSource({ kind: 'feed', platform: null, site: `${name}.example`, title: name, url: `https://${name}.example/`, fetch_url: `https://${name}.example/feed` });
  const article = (sourceId: number, title: string) => store.run(
    "INSERT INTO items (source_id, key, kind, state, title, url, added_at, content) VALUES (?, ?, 'article', 'ready', ?, ?, ?, '<p>x</p>')",
    [sourceId, title, title, `https://example.com/${encodeURIComponent(title)}`, clock.now()],
  );
  const [a, b] = [source('A'), source('B')];
  article(a, 'From A');
  article(b, 'From B');
  const page = await openPage('');
  const menu = () => page.main.querySelector<HTMLSelectElement>('select[aria-label="Source"]')!;
  const titles = () => [...page.main.querySelectorAll('.items .item .title')].map((e) => e.textContent);
  menu().value = String(b);
  menu().dispatchEvent(new page.window.Event('change'));
  assert.deepEqual(titles(), ['From B']);

  store.setTier(b, 'discover'); // on another device
  const before = page.requests.length;
  refresh(page);
  await until(() => page.requests.length > before && pending === 0);
  assert.equal(menu().value, '0', 'All sources');
  assert.deepEqual(titles(), ['From A']);
  assert.doesNotMatch(page.main.textContent!, /Nothing unread/);
});

test('an empty Discover tab shows a profile saved in another session once refreshed', async () => {
  const store = feed.feed.store;
  store.addSource({ kind: 'feed', platform: null, site: 'pool.example', title: 'Pool', url: 'https://pool.example/', fetch_url: 'https://pool.example/feed' }, 'discover');
  const page = await openPage('', 'discover');
  await until(() => page.main.textContent!.includes('there is none yet'));
  await until(() => pending === 0);

  store.setProfile('- AI'); // in another session
  const before = page.requests.length;
  refresh(page);
  await until(() => page.requests.length > before && pending === 0);
  assert.doesNotMatch(page.main.textContent!, /there is none yet/);
  assert.match(page.main.textContent!, /Nothing to pick today yet\./);
});

test('the Discover tab while Claude scores: today’s list is being made, and shows by itself once it is', async () => {
  const store = feed.feed.store;
  const pool = store.addSource({ kind: 'feed', platform: null, site: 'pool.example', title: 'Pool', url: 'https://pool.example/', fetch_url: 'https://pool.example/feed' }, 'discover');
  const fresh = store.run("INSERT INTO items (source_id, key, kind, state, title, url, added_at, content) VALUES (?, 'fresh', 'article', 'ready', 'Fresh', 'https://pool.example/fresh', ?, '<p>x</p>')",
    [pool, clock.now()]).lastInsertRowid;
  store.setProfile('- AI'); // by hand: nothing scores the new item yet
  const scoreHold = path.join(path.dirname(feed.claude!), 'score-hold');
  fs.writeFileSync(scoreHold, '');
  const page = await openPage('', 'discover');
  await until(() => page.main.textContent!.includes('It is made as soon as Claude has scored the new items.'));
  assert.match(page.main.textContent!, /Claude scores 1 new item first\./);
  assert.equal(store.dayMade(localDate(clock.now())), false);

  fs.unlinkSync(scoreHold);
  await feed.feed.discover.idle();
  // The page looks again every 3 s while the list is being made.
  await until(() => page.main.querySelectorAll('.items .pick').length === 1, 5000);
  assert.deepEqual(store.picks(localDate(clock.now())).map((p) => p.id), [fresh]);
  assert.ok(page.requests.filter((r) => r === 'POST /api/discover').length === 1, 'asked once; then it waited');
});

test('Settings › Update lists what is new on main; Update runs the deploy and shows how it went', async (t) => {
  const dir = tempDir(t as unknown as { after: (fn: () => void) => void });
  const env = { GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM };
  t.after(() => {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  isolateGit(dir);
  const repos = updateRepos(dir);
  commit(repos.other, 'Add the Update button');
  git(['push', '--quiet'], repos.other);
  await feed.stop();
  feed = await new TestFeed(path.join(dir, 'feed')).start({ updates: true, repoDir: repos.checkout, deploy: repos.deploy });

  const page = await openPage('');
  settings(page);
  const section = () => page.main.querySelector('#update-settings')!;
  await until(() => section().textContent!.includes('1 new change on main'));
  assert.match(section().textContent!, /Running [0-9a-f]{7,} · First/);
  assert.match(section().querySelector('.changes')!.textContent!, /^[0-9a-f]{7,} Add the Update button$/);
  assert.ok(page.requests.includes('POST /api/update/check'));
  const update = [...section().querySelectorAll('button')].find((b) => b.textContent === 'Update') as HTMLButtonElement;
  assert.ok(update, section().innerHTML);

  update.click();
  await until(() => page.requests.includes('POST /api/update'));
  assert.match(section().textContent!, /Updating…/);
  // The stand-in for deploy/deploy pulls and restarts nothing: the page,
  // asking for the version every 2 s, finds the old one, and says so.
  await until(() => section().textContent!.includes('did not restart'), 8000);
  assert.equal(fs.readFileSync(repos.deploys, 'utf8'), 'ran\n');
  assert.equal(section().querySelector('button.primary')?.textContent, 'Update', 'it can be pressed again');
});

test('Settings › Update with updates off shows the version and how to update by hand, and checks nothing', async () => {
  const page = await openPage('');
  settings(page);
  await until(() => page.requests.includes('GET /api/update'));
  await until(() => page.main.querySelector('#update-settings')!.textContent!.includes('deploy/deploy'));
  const text = page.main.querySelector('#update-settings')!.textContent!;
  assert.match(text, /The Update button is on only on the server run as its service/);
  assert.equal(page.main.querySelector('#update-settings button'), null);
  assert.ok(!page.requests.includes('POST /api/update/check'));
});
