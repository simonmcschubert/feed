// The page (app/app.mjs) in jsdom, against a Feed started here: what it asks
// of the server when an item is opened or named in the address (/share),
// where it shows a link shared from elsewhere, and how the Discover tab gets
// today's list.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';
import { APP_DIR } from '../src/app.ts';
import { localDate } from '../src/knowledge.ts';
import { clock } from '../src/store.ts';
import { TestFeed, fakeClaude, tempDir } from './helpers.ts';

const realFetch = globalThis.fetch;
const realSetInterval = globalThis.setInterval;

let feed: TestFeed;
let pages = 0;
let pending = 0; // the page's requests not answered yet

beforeEach(async (t) => {
  const dir = tempDir(t as unknown as { after: (fn: () => void) => void });
  feed = await new TestFeed(dir).start({ claude: fakeClaude(path.join(dir, 'bin')) });
});

afterEach(async () => {
  await until(() => pending === 0);
  await feed.stop();
});

/** Waits until `done` is true, 3 s at most. */
async function until(done: () => unknown): Promise<void> {
  const end = Date.now() + 3000;
  while (!done()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

interface Page {
  main: HTMLElement;
  requests: string[]; // "POST /api/items/1/open"
  storage: Storage;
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
  return { main, requests, storage: window.localStorage };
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
