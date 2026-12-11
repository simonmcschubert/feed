// Feed over HTTP, in --dev mode, with stand-ins for the web and Claude Code.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { APP_DIR, CSP } from '../src/app.ts';
import { clock, MAX_ATTEMPTS, TEMPLATES } from '../src/store.ts';
import { SUMMARY_MODEL } from '../src/summarizer.ts';
import { steps } from '../src/sync.ts';
import { youtube } from '../src/transcripts.ts';
import { CAPTIONS, FIVE, FULL, PNG, TestFeed, VIDEO_FEED, Web, fakeClaude, gzip, json3, player, request, rss, tempDir } from './helpers.ts';

let web: Web;
let feed: TestFeed;
let dir: string;

beforeEach(async (t) => {
  dir = tempDir(t as never);
  web = await new Web().listen();
  feed = await new TestFeed(dir).start();
});

afterEach(async () => {
  await feed.stop();
  await web.close();
});

function substack(items = FIVE) {
  web.pages.set('/blog/', [200, 'text/html', '<html><head><title>Letter</title><link rel="alternate" type="application/rss+xml" href="/blog/feed"></head><body>substackcdn.com</body></html>']);
  web.pages.set('/blog/feed', [200, 'application/xml', rss(items)]);
}

async function restart(options = {}) {
  await feed.stop();
  feed = await new TestFeed(dir).start(options);
}

describe('the page and its protections', () => {
  test('serves the page with a policy that blocks outside content', async () => {
    const response = await request(feed.port, 'GET', '/');
    assert.equal(response.status, 200);
    assert.equal(response.headers['content-security-policy'], CSP);
    assert.match(CSP, /default-src 'self'/);
    assert.match(CSP, /img-src 'self';/);
    assert.match(response.body.toString(), /\/app\.mjs/);
    assert.equal(response.headers['x-content-type-options'], 'nosniff');
    assert.equal(response.headers['cache-control'], 'no-store');
  });

  test('serves the page as it was when it started', async () => {
    // A `git pull` changes the files, not the running server's code; a newer
    // page can need files the server does not know.
    const app = path.join(dir, 'app');
    fs.cpSync(APP_DIR, app, { recursive: true });
    await restart({ appDir: app });
    const started = fs.readFileSync(path.join(app, 'app.mjs'));
    fs.writeFileSync(path.join(app, 'app.mjs'), "import './new.mjs';\n");
    const response = await request(feed.port, 'GET', '/app.mjs');
    assert.equal(response.status, 200);
    assert.deepEqual(response.body, started);
  });

  test('serves every font the stylesheet names, the manifest and its icons', async () => {
    const css = fs.readFileSync(path.join(APP_DIR, 'style.css'), 'utf8');
    const fonts = [...css.matchAll(/url\("(\/fonts\/[^"]+)"\)/g)].map((m) => m[1]);
    assert.ok(fonts.length);
    for (const font of fonts) {
      const response = await request(feed.port, 'GET', font);
      assert.equal(response.status, 200, font);
      assert.equal(response.headers['content-type'], 'font/woff2');
      assert.deepEqual(response.body, fs.readFileSync(path.join(APP_DIR, font)));
    }
    const manifest = await request(feed.port, 'GET', '/manifest.webmanifest');
    assert.equal(manifest.headers['content-type'], 'application/manifest+json');
    for (const icon of JSON.parse(manifest.body.toString()).icons) {
      assert.equal((await request(feed.port, 'GET', icon.src)).status, 200, icon.src);
    }
  });

  test('refuses other hosts, writes from other sites, and writes without an origin', async () => {
    assert.equal((await request(feed.port, 'GET', '/api/state', undefined, { Host: 'evil.example' })).status, 403);
    assert.equal((await request(feed.port, 'POST', '/api/read', { ids: [] }, { Origin: 'https://evil.example' })).status, 403);
    assert.equal((await request(feed.port, 'POST', '/api/sync', undefined, { Origin: undefined })).status, 403);
    assert.equal((await request(feed.port, 'POST', '/api/read', { ids: [] }, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
    assert.equal((await request(feed.port, 'POST', '/api/read', { ids: [] }, { 'Sec-Fetch-Site': 'same-origin' })).status, 200);
    assert.equal((await request(feed.port, 'GET', '/api/state', undefined, { Host: `127.0.0.1:${feed.port}` })).status, 200);
  });

  test('without --dev: only the owner, through the public host', async () => {
    await restart({ dev: false, publicOrigin: 'https://feed.example.ts.net:8443', owner: 'owner@github' });
    const host = 'feed.example.ts.net:8443';
    const origin = 'https://feed.example.ts.net:8443';
    const ok = { Host: host, 'Tailscale-User-Login': 'owner@github' };
    assert.equal((await request(feed.port, 'GET', '/api/state', undefined, { Host: host })).status, 403, 'no Tailscale login');
    assert.equal((await request(feed.port, 'GET', '/api/state', undefined, { ...ok, 'Tailscale-User-Login': 'someone@github' })).status, 403, 'another login');
    assert.equal((await request(feed.port, 'GET', '/api/state', undefined, { ...ok, Host: `localhost:${feed.port}` })).status, 403, 'localhost');
    assert.equal((await request(feed.port, 'GET', '/', undefined, ok)).status, 200);
    assert.equal((await request(feed.port, 'GET', '/api/state', undefined, ok)).status, 200);
    assert.equal((await request(feed.port, 'POST', '/api/read', { ids: [] }, { ...ok, Origin: origin })).status, 200);
    assert.equal((await request(feed.port, 'POST', '/api/read', { ids: [] }, { ...ok, Origin: `http://localhost:${feed.port}` })).status, 403);
    assert.equal((await request(feed.port, 'POST', '/api/read', { ids: [] }, { ...ok, Origin: undefined })).status, 403);
  });

  test('an unexpected error gets an answer, and the log says what', async () => {
    const store = feed.feed.store;
    const items = store.items;
    store.items = () => {
      throw new Error('database is locked');
    };
    try {
      const response = await request(feed.port, 'GET', '/api/state');
      assert.deepEqual([response.status, response.json], [500, { error: 'Something went wrong; the server log says what' }]);
    } finally {
      store.items = items;
    }
    assert.ok(feed.logs.some((line) => line.includes('database is locked')));
    assert.deepEqual(await feed.api('GET', '/api/ping'), { app: 'feed' });
  });

  test('refuses anything but a JSON object', async () => {
    const response = await request(feed.port, 'POST', '/api/read', undefined, { 'Content-Type': 'text/plain' });
    assert.equal(response.status, 400);
    assert.equal((await request(feed.port, 'POST', '/api/read', [1])).status, 400);
    assert.equal((await request(feed.port, 'GET', '/api/nothing')).status, 404);
  });
});

describe('sources and sync', () => {
  test('a new feed shows its three newest items, saved on the server, and later only new ones', async () => {
    substack();
    const result = await feed.api('POST', '/api/sources', { url: `${web.url}/blog/` });
    assert.deepEqual([result.source.kind, result.source.platform, result.source.title], ['feed', 'substack', 'Example Letter']);
    assert.equal(result.saved, 3, 'full text from the feed is cleaned up and saved');
    const items = await feed.items();
    assert.deepEqual(items.map((i) => i.title), ['Fifth', 'Fourth', 'Third']);
    assert.ok(items.every((i) => i.state === 'ready'));

    web.pages.set('/blog/feed', [200, 'application/xml', rss([['Sixth', 'six', 'Sat, 14 Nov 2026 10:00:00 GMT', FULL], ...FIVE])]);
    const synced = await feed.api('POST', '/api/sync');
    assert.equal(synced.added, 1);
    assert.deepEqual((await feed.items()).map((i) => i.title), ['Sixth', 'Fifth', 'Fourth', 'Third']);

    const again = await request(feed.port, 'POST', '/api/sources', { url: `${web.url}/blog/feed` });
    assert.equal(again.status, 502, 'the same feed twice is refused');
  });

  test('short feed entries: the page is downloaded and cleaned up on the server', async () => {
    web.pages.set('/feed', [200, 'application/rss+xml', rss([['Teaser', 'teaser', 'Fri, 13 Nov 2026 10:00:00 GMT', '<p>Only a teaser</p>']])]);
    web.pages.set('/p/teaser', [200, 'text/html; charset=utf-8', `<html><head><script>x()</script><style>p{}</style></head><body><nav>Menu</nav><article><h1>Teaser</h1><p style="color:red">Whole article</p><iframe src="https://elsewhere.example/"></iframe></article></body></html>`]);
    await feed.api('POST', '/api/sources', { url: `${web.url}/feed` });
    const [item] = await feed.items();
    const saved = await feed.api('GET', `/api/items/${item.id}`);
    assert.equal(saved.state, 'ready');
    assert.equal(saved.content, '<p>Whole article</p>');
    assert.deepEqual(saved.removed, { embeds: 1 });
  });

  test("Ben's Bites: the ad rules run on the server, and what they took out is shown", async () => {
    const post = `<p>Hi folks,</p><div class="subscription-widget-wrap-editor"><p>Subscribe to keep reading</p></div>
      <p>${'A real paragraph. '.repeat(80)}</p><div><hr></div>
      <p><em>Ben’s Bites is brought to you by <a href="https://sponsor.example">Sponsor</a></em></p>
      <blockquote><p>Sponsor pitch, buy now.</p></blockquote><div><hr></div><p>The last real paragraph.</p>`;
    web.pages.set('/', [200, 'text/html', '<html><head><link rel="alternate" type="application/rss+xml" href="/feed"></head><body>substackcdn.com</body></html>']);
    web.pages.set('/feed', [200, 'application/rss+xml', rss([['Post', 'post', 'Fri, 13 Nov 2026 10:00:00 GMT', post]])]);
    // The rules are chosen by site; this test's site is 127.0.0.1, so it
    // stands in for bensbites.com.
    await feed.api('POST', '/api/sources', { url: `${web.url}/` });
    feed.feed.store.run("UPDATE sources SET site = 'bensbites.com'");
    feed.feed.store.run("UPDATE items SET state = 'clean', raw = ?, raw_is_page = 0", [post]);
    await feed.api('POST', '/api/sync');
    const [item] = await feed.items();
    const saved = await feed.api('GET', `/api/items/${item.id}`);
    assert.doesNotMatch(saved.content, /Sponsor|Subscribe/);
    assert.match(saved.content, /The last real paragraph/);
    assert.deepEqual(saved.removed, { ads: 1, promos: 1 });
  });

  test('an article that moved: relative images resolve against its new address', async () => {
    web.pages.set('/feed', [200, 'application/rss+xml', rss([['Moved', 'moved', 'Fri, 13 Nov 2026 10:00:00 GMT', '<p>Teaser</p>']])]);
    web.pages.set('/p/moved', [301, 'text/html', '/p/moved/']);
    web.pages.set('/p/moved/', [200, 'text/html', '<html><body><p>Article text</p><img src="chart.png"></body></html>']);
    web.pages.set('/p/moved/chart.png', [200, 'image/png', PNG]);
    await feed.api('POST', '/api/sources', { url: `${web.url}/feed` });
    const [item] = await feed.items();
    const saved = await feed.api('GET', `/api/items/${item.id}`);
    assert.equal(saved.url, `${web.url}/p/moved/`);
    assert.equal(saved.content, `<p>Article text</p><img src="/img/${item.id}/0.png" alt="" loading="lazy">`);
  });

  test('article addresses with non-ASCII characters', async () => {
    web.pages.set('/feed', [200, 'application/rss+xml', rss([['Café', 'café', 'Fri, 13 Nov 2026 10:00:00 GMT', '<p>Teaser</p>']])]);
    web.pages.set('/p/caf%C3%A9', [200, 'text/html', '<html><body><p>Article</p></body></html>']);
    await feed.api('POST', '/api/sources', { url: `${web.url}/feed` });
    assert.deepEqual((await feed.api('POST', '/api/sync')).errors, {});
    const [item] = await feed.items();
    assert.equal((await feed.api('GET', `/api/items/${item.id}`)).content, '<p>Article</p>');
  });

  test('a beehiiv site without feed uses its site map', async () => {
    web.pages.set('/', [200, 'text/html', '<html><head><meta property="og:site_name" content="Letter AI"></head><body>beehiiv</body></html>']);
    web.pages.set('/sitemap.xml', [200, 'application/xml',
      '<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
      '<url><loc>{web}/about</loc><lastmod>2026-11-14</lastmod></url>' +
      '<url><loc>{web}/p/older-post</loc><lastmod>2026-11-12</lastmod></url>' +
      '<url><loc>{web}/p/newest-post</loc><lastmod>2026-11-14</lastmod></url></urlset>']);
    web.pages.set('/p/newest-post', [200, 'text/html', '<html><head><meta property="og:title" content="The Newest Post"></head><body><p>Text</p></body></html>']);
    web.pages.set('/p/older-post', [200, 'text/html', '<html><head><title>Older &amp; wiser</title></head><body><p>Text</p></body></html>']);
    const result = await feed.api('POST', '/api/sources', { url: `${web.url}/` });
    assert.deepEqual([result.source.kind, result.source.title], ['sitemap', 'Letter AI']);
    assert.deepEqual((await feed.items()).map((i) => i.title), ['The Newest Post', 'Older & wiser']);
  });

  test('no feed found', async () => {
    web.pages.set('/', [200, 'text/html', '<html><body>Just a page</body></html>']);
    const response = await request(feed.port, 'POST', '/api/sources', { url: `${web.url}/` });
    assert.equal(response.status, 502);
    assert.match(response.json.error, /No feed found/);
  });

  test('a failing source keeps its items and shows the error', async () => {
    substack();
    await feed.api('POST', '/api/sources', { url: `${web.url}/blog/` });
    web.pages.delete('/blog/feed');
    const result = await feed.api('POST', '/api/sync');
    assert.match(Object.values(result.errors)[0] as string, /HTTP 404/);
    const state = await feed.api('GET', '/api/state');
    assert.match(state.sources[0].error, /HTTP 404/);
    assert.equal(state.items.length, 3);
    assert.equal(state.lastSync.errors, 1);
  });

  test('removing a source during a sync waits for the sync', async () => {
    substack();
    const { source } = await feed.api('POST', '/api/sources', { url: `${web.url}/blog/` });
    const real = steps.fetchEntries;
    let started!: () => void;
    let goOn!: () => void;
    const isStarted = new Promise<void>((resolve) => { started = resolve; });
    const mayGoOn = new Promise<void>((resolve) => { goOn = resolve; });
    steps.fetchEntries = async (s) => {
      started();
      await mayGoOn;
      return real(s);
    };
    try {
      const synced = feed.api('POST', '/api/sync');
      await isStarted;
      const removed = feed.api('DELETE', `/api/sources/${source.id}`);
      await new Promise((resolve) => setTimeout(resolve, 200));
      goOn();
      await Promise.all([synced, removed]);
    } finally {
      steps.fetchEntries = real;
    }
    const state = await feed.api('GET', '/api/state');
    assert.deepEqual([state.sources.map((s: { kind: string }) => s.kind), state.items], [['added'], []], 'only the built-in Added is left');
  });

  test('pressing Sync while a sync runs answers with that sync', async () => {
    substack();
    await feed.api('POST', '/api/sources', { url: `${web.url}/blog/` });
    const [a, b] = await Promise.all([feed.api('POST', '/api/sync'), feed.api('POST', '/api/sync')]);
    assert.deepEqual(a, b);
    assert.equal(web.requests.filter((r) => r === '/blog/feed').length, 3, 'resolve, the first sync, and one more');
  });

  test('item numbers are not reused after a source is removed', async () => {
    // Image addresses contain the item number and may be cached.
    substack();
    const { source } = await feed.api('POST', '/api/sources', { url: `${web.url}/blog/` });
    const before = Math.max(...(await feed.items()).map((i) => i.id));
    await feed.api('DELETE', `/api/sources/${source.id}`);
    await feed.api('POST', '/api/sources', { url: `${web.url}/blog/` });
    assert.ok(Math.min(...(await feed.items()).map((i) => i.id)) > before);
  });

  test('the server syncs on start and then on its timer', async (t) => {
    substack();
    await feed.api('POST', '/api/sources', { url: `${web.url}/blog/` });
    await feed.stop();
    const { start } = await import('../src/feed.ts');
    const { network } = await import('../src/fetch.ts');
    network.allowPrivate = true;
    const logs: string[] = [];
    const running = await start({ port: 0, dataDir: path.join(dir, 'data'), dev: true, publicOrigin: null, owner: null, syncMinutes: 0.0005 as number, knowledgeDir: path.join(dir, 'knowledge'), knowledgeRemote: null, updates: false, whisperModel: 'tiny', whisperThreads: 1 }, { log: (l) => logs.push(l), findClaude: () => null, findUv: () => null });
    t.after(() => running.close());
    for (let i = 0; i < 100 && logs.filter((l) => l.startsWith('sync:')).length < 2; i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(logs.filter((l) => l.startsWith('sync:')).length >= 2, logs.join('\n'));
    await running.close();
    feed = await new TestFeed(dir).start();
  });
});

describe('articles', () => {
  test('saved articles keep only local copies of their images', async () => {
    const content = `${'<p>Text that is long enough. </p>'.repeat(40)}<p>Text</p><img src="{web}/a.png" alt="A &quot;chart&quot;">` +
      '<img src="{web}/missing.png"><img src="{web}/fake.png"><img src="data:image/png;base64,AA">';
    web.pages.set('/feed', [200, 'application/rss+xml', rss([['Pictures', 'pictures', 'Fri, 13 Nov 2026 10:00:00 GMT', content]])]);
    web.pages.set('/a.png', [200, 'image/png', PNG]);
    web.pages.set('/fake.png', [200, 'image/png', '<svg onload=alert(1)>']);
    await feed.api('POST', '/api/sources', { url: `${web.url}/feed` });
    const [item] = await feed.items();
    const saved = await feed.api('GET', `/api/items/${item.id}`);
    assert.equal(saved.state, 'ready');
    assert.ok(saved.content.endsWith(`<p>Text</p><img src="/img/${item.id}/0.png" alt="A &quot;chart&quot;" loading="lazy">`), saved.content);
    assert.equal((saved.content.match(/<img/g) ?? []).length, 1);
    const image = await request(feed.port, 'GET', `/img/${item.id}/0.png`);
    assert.deepEqual([image.status, image.headers['content-type'], image.body], [200, 'image/png', PNG]);
    assert.equal((await request(feed.port, 'GET', `/img/${item.id}/1.svg`)).status, 404);
    assert.equal((await request(feed.port, 'GET', `/img/${item.id}/../../feed.db`)).status, 404);
  });

  test('a page without article text marks the article failed', async () => {
    web.pages.set('/feed', [200, 'application/rss+xml', rss([['Empty', 'empty', 'Fri, 13 Nov 2026 10:00:00 GMT', '<p>Teaser</p>']])]);
    web.pages.set('/p/empty', [200, 'text/html', '<html><body><script>app()</script></body></html>']);
    await feed.api('POST', '/api/sources', { url: `${web.url}/feed` });
    const [item] = await feed.items();
    const saved = await feed.api('GET', `/api/items/${item.id}`);
    assert.deepEqual([saved.state, saved.error], ['failed', 'No article text found']);
  });

  test('read, unread and mark all', async () => {
    substack();
    await feed.api('POST', '/api/sources', { url: `${web.url}/blog/` });
    const [first, second, third] = await feed.items();
    await feed.api('POST', `/api/items/${first.id}/read`, { read: true });
    assert.notEqual((await feed.items())[0].read_at, null);
    await feed.api('POST', `/api/items/${first.id}/read`, { read: false });
    assert.equal((await feed.items())[0].read_at, null);
    await feed.api('POST', '/api/read', { ids: [second.id, third.id] });
    assert.deepEqual((await feed.items()).map((i) => i.read_at !== null), [false, true, true]);
    await feed.api('POST', '/api/read', { ids: ['x'] }, 400);
  });

  test('old read items are deleted with their images and not added again', async () => {
    substack();
    web.pages.set('/image.png', [200, 'image/png', PNG]);
    await feed.api('POST', '/api/sources', { url: `${web.url}/blog/` });
    const [item] = await feed.items();
    const images = path.join(feed.feed.store.images, String(item.id));
    assert.ok(fs.existsSync(images));
    await feed.api('POST', `/api/items/${item.id}/read`, { read: true });
    const now = clock.now;
    const later = now() + 31 * 86400;
    clock.now = () => later;
    try {
      await feed.api('POST', '/api/sync');
    } finally {
      clock.now = now;
    }
    assert.ok(!(await feed.items()).some((i) => i.id === item.id));
    assert.ok(!fs.existsSync(images));
    assert.equal((await feed.api('POST', '/api/sync')).added, 0);
  });

  test('removing a source removes its items and images', async () => {
    substack();
    web.pages.set('/image.png', [200, 'image/png', PNG]);
    const { source } = await feed.api('POST', '/api/sources', { url: `${web.url}/blog/` });
    assert.ok(fs.readdirSync(feed.feed.store.images).length);
    await feed.api('DELETE', `/api/sources/${source.id}`);
    const state = await feed.api('GET', '/api/state');
    assert.deepEqual([state.sources.map((s: { kind: string }) => s.kind), state.items], [['added'], []], 'only the built-in Added is left');
    assert.deepEqual(fs.readdirSync(feed.feed.store.images), []);
  });

  test('the reader style is editorial until Settings change it, and only known styles are kept', async () => {
    assert.equal((await feed.api('GET', '/api/state')).readerStyle, 'editorial');
    for (const value of ['comic', null, 3]) {
      const { error } = await feed.api('POST', '/api/settings', { readerStyle: value }, 400);
      assert.match(error, /editorial, modern, book, system/);
    }
    await feed.api('POST', '/api/settings', { readerStyle: 'book' });
    await restart();
    assert.equal((await feed.api('GET', '/api/state')).readerStyle, 'book');
  });
});

describe('videos: transcripts and summaries', () => {
  function channel(playerAnswer?: string, captions = CAPTIONS) {
    youtube.player = `${web.url}/youtubei/v1/player?prettyPrint=false`;
    web.pages.set('/videos.xml', [200, 'application/atom+xml', VIDEO_FEED]);
    web.pages.set('/youtubei/v1/player?prettyPrint=false', [200, 'application/json', playerAnswer ?? player('{web}/api/timedtext?v=abcdefghijk')]);
    web.pages.set('/api/timedtext?v=abcdefghijk&lang=en&fmt=json3', [200, 'application/json', captions]);
    feed.feed.store.addSource({ kind: 'youtube', platform: 'youtube', site: 'youtube.com', title: 'Some Channel', url: 'https://www.youtube.com/channel/UCbRP3c757lWg9M-U7TyEkXA', fetch_url: `${web.url}/videos.xml` });
  }

  const realPlayer = youtube.player;
  afterEach(() => {
    youtube.player = realPlayer;
  });

  async function withClaude(answer?: string): Promise<string> {
    const files = path.join(dir, 'bin');
    await restart({ claude: fakeClaude(files, answer) });
    return files;
  }

  const video = async () => feed.api('GET', `/api/items/${(await feed.items())[0].id}`);

  test('a video gets its transcript during a sync', async () => {
    channel();
    await feed.api('POST', '/api/sync');
    const v = await video();
    assert.deepEqual([v.kind, v.title], ['video', 'A video with captions']);
    assert.deepEqual(v.transcript, {
      language: 'en',
      auto: false,
      paragraphs: [[1, 'Hello and welcome. Today: transcripts. They come from the captions.'], [50, 'That is all.']],
    });
    assert.deepEqual([v.summary, v.summary_state], [null, 'waiting'], 'new in Following: summarized once Claude Code is there');
    const asked = JSON.parse(web.posted[0][1]);
    assert.deepEqual([asked.videoId, asked.context.client.clientName], ['abcdefghijk', 'ANDROID']);
    await feed.api('POST', '/api/sync');
    assert.equal(web.posted.length, 1);
    const { summaries } = await feed.api('GET', '/api/state');
    assert.deepEqual([summaries.claude, summaries.waiting], [false, 1]);
  });

  test('captions that are not there yet are tried again for two days', async () => {
    channel(player('', 'OK', false));
    await feed.api('POST', '/api/sync');
    const v = await video();
    assert.deepEqual([v.transcript, v.transcript_error], [null, 'No captions (yet)']);
    await feed.api('POST', '/api/sync');
    assert.equal(web.posted.length, 2);
    const now = clock.now;
    const later = now() + 3 * 86400;
    clock.now = () => later;
    try {
      await feed.api('POST', '/api/sync');
    } finally {
      clock.now = now;
    }
    assert.equal(web.posted.length, 2);
  });

  test('a network YouTube refuses: said plainly, the other videos wait, and the two days do not start', async () => {
    channel();
    const second = '<entry><id>yt:video:bbbbbbbbbbb</id><yt:videoId>bbbbbbbbbbb</yt:videoId><title>An older video</title>\n' +
      '  <link rel="alternate" href="https://www.youtube.com/watch?v=bbbbbbbbbbb"/><published>2026-11-12T17:00:00+00:00</published></entry>\n</feed>';
    web.pages.set('/videos.xml', [200, 'application/atom+xml', VIDEO_FEED.replace('</feed>', second)]);
    const captions = '/api/timedtext?v=abcdefghijk&lang=en&fmt=json3';
    web.pages.set(captions, [429, 'text/html', '<html><title>Sorry...</title>Your network may be sending automated queries.</html>']);
    const asked = () => web.requests.filter((url) => url === captions).length;
    await feed.api('POST', '/api/sync');
    assert.equal(asked(), 1, 'after a refusal, the other video waits for the next sync');
    const [newer, older] = await Promise.all((await feed.items()).map((i: { id: number }) => feed.api('GET', `/api/items/${i.id}`)));
    assert.equal(newer.title, 'A video with captions');
    assert.deepEqual([newer.transcript, newer.transcript_error, newer.first_failed],
      [null, 'YouTube is refusing requests from this network for now (HTTP 429, too many requests)', null]);
    assert.deepEqual([older.transcript, older.transcript_error, older.first_failed], [null, null, null]);
    const now = clock.now;
    const later = now() + 3 * 86400;
    clock.now = () => later;
    try {
      await feed.api('POST', '/api/sync');
      assert.equal(asked(), 2, 'tried again after two days: they had not started');
      web.pages.set(captions, [200, 'application/json', CAPTIONS]);
      await feed.api('POST', '/api/sync');
    } finally {
      clock.now = now;
    }
    assert.equal(asked(), 4);
    for (const { id } of await feed.items()) {
      const v = await feed.api('GET', `/api/items/${id}`);
      assert.deepEqual([v.transcript?.paragraphs.length, v.transcript_error], [2, null]);
    }
  });

  test('why a video has no transcript', async () => {
    channel();
    const { YouTubeBlocked, fetchTranscript } = await import('../src/transcripts.ts');
    const url = 'https://www.youtube.com/watch?v=abcdefghijk';
    const answers: [string | null, string, string][] = [
      [player('', 'LOGIN_REQUIRED'), CAPTIONS, 'YouTube says: This video is private'],
      ['<html>Not JSON</html>', CAPTIONS, "YouTube's answer about the video could not be read"],
      [null, json3(), 'The captions are empty'],
      [null, 'Not JSON', 'The captions could not be read'],
    ];
    for (const [answer, captions, error] of answers) {
      web.pages.set('/youtubei/v1/player?prettyPrint=false', [200, 'application/json', answer ?? player('{web}/api/timedtext?v=abcdefghijk')]);
      web.pages.set('/api/timedtext?v=abcdefghijk&lang=en&fmt=json3', [200, 'application/json', captions]);
      await assert.rejects(fetchTranscript(url), { message: error });
    }
    await assert.rejects(fetchTranscript('https://example.com/watch?v=abcdefghijk'), { message: 'Not a YouTube video' });
    // YouTube refusing this network, for its player or for the captions.
    const refused = (error: Error) => error instanceof YouTubeBlocked && error.message === 'YouTube is refusing requests from this network for now (HTTP 429, too many requests)';
    web.pages.set('/api/timedtext?v=abcdefghijk&lang=en&fmt=json3', [429, 'text/html', 'Sorry...']);
    await assert.rejects(fetchTranscript(url), refused);
    web.pages.set('/youtubei/v1/player?prettyPrint=false', [429, 'text/html', 'Sorry...']);
    await assert.rejects(fetchTranscript(url), refused);
  });

  test('summaries of new videos by themselves, by an isolated Claude Code with the server\'s account', async () => {
    process.env.CLAUDE_CONFIG_DIR = '/home/someone/.claude_personal';
    try {
      const files = await withClaude();
      channel();
      await feed.api('POST', '/api/sync');
      const state = await feed.summarized();
      assert.deepEqual([state.summaries.claude, state.summaries.error, state.summaries.waiting], [true, '', 0]);
      const v = await video();
      assert.deepEqual([v.summary, v.summary_template, v.summary_state], ['A summary, from [0:12] on.', 'Briefing', 'ready']);
      const prompt = fs.readFileSync(path.join(files, 'prompt'), 'utf8');
      assert.match(prompt, /"A video with captions" by Some Channel, published 2026-11-13, from its captions \(by the creator, language en\)/);
      assert.ok(prompt.includes('[0:01] Hello and welcome. Today: transcripts. They come from the captions.\n[0:50] That is all.'));
      assert.ok(prompt.includes(`<instructions>\n${TEMPLATES[0][1]}\n</instructions>`));
      const args = fs.readFileSync(path.join(files, 'args'), 'utf8').split('\n').slice(0, -1);
      assert.equal(args[args.indexOf('--tools') + 1], '');
      assert.equal(args[args.indexOf('--setting-sources') + 1], '');
      assert.equal(args[args.indexOf('--model') + 1], SUMMARY_MODEL);
      assert.equal(SUMMARY_MODEL, 'claude-opus-5-5');
      for (const flag of ['-p', '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence']) assert.ok(args.includes(flag), flag);
      assert.ok(!fs.existsSync(fs.readFileSync(path.join(files, 'cwd'), 'utf8').trim()), 'an empty directory, removed after');
      assert.equal(fs.readFileSync(path.join(files, 'config'), 'utf8'), '/home/someone/.claude_personal');
      fs.unlinkSync(path.join(files, 'args'));
      await feed.api('POST', '/api/sync');
      await feed.summarized();
      assert.ok(!fs.existsSync(path.join(files, 'args')), 'not again');
    } finally {
      delete process.env.CLAUDE_CONFIG_DIR;
    }
  });

  test('the reader asks for a summary with any template', async () => {
    const files = await withClaude('Worth it.');
    channel();
    await feed.api('POST', '/api/sync');
    const [v] = await feed.items();
    await feed.api('POST', `/api/items/${v.id}/read`, { read: true });
    const templates = Object.fromEntries((await feed.api('GET', '/api/state')).templates.map((t: { name: string; id: number }) => [t.name, t.id]));
    await feed.api('POST', `/api/items/${v.id}/summarize`, { template: templates['Worth watching?'] });
    await feed.summarized();
    const done = await video();
    assert.deepEqual([done.summary, done.summary_template, done.summary_state], ['Worth it.', 'Worth watching?', 'ready']);
    assert.ok(fs.readFileSync(path.join(files, 'prompt'), 'utf8').includes(Object.fromEntries(TEMPLATES)['Worth watching?']));
    await feed.api('POST', `/api/items/${v.id}/summarize`, { template: 999 }, 400);
    substack();
    await feed.api('POST', '/api/sources', { url: `${web.url}/blog/` });
    const article = (await feed.items()).find((i) => i.kind === 'article');
    await feed.api('POST', `/api/items/${article.id}/summarize`, {}, 404);
    await restart({ claude: null });
    const { error } = await feed.api('POST', `/api/items/${v.id}/summarize`, {}, 409);
    assert.match(error, /Claude Code/);
  });

  test('a failed summary says why and ends after three tries', async () => {
    const files = await withClaude();
    fs.writeFileSync(path.join(files, 'fail'), '');
    channel();
    await feed.api('POST', '/api/sync');
    let state = await feed.summarized();
    assert.equal(state.summaries.error, 'Claude Code: Not logged in · Please run /login');
    const v = await video();
    assert.deepEqual([v.summary_state, v.summary_error], ['waiting', 'Claude Code: Not logged in · Please run /login']);
    for (let i = 0; i < MAX_ATTEMPTS - 1; i++) {
      await feed.api('POST', '/api/sync');
      await feed.summarized();
    }
    assert.equal((await video()).summary_state, 'failed');
    assert.equal((await feed.summarized()).summaries.waiting, 0);
    fs.unlinkSync(path.join(files, 'fail'));
    await feed.api('POST', `/api/items/${v.id}/summarize`, {});
    state = await feed.summarized();
    assert.deepEqual([(await video()).summary_state, state.summaries.error], ['ready', '']);
    // Asked for again and failing as often: the failure shows, above the summary before.
    fs.writeFileSync(path.join(files, 'fail'), '');
    await feed.api('POST', `/api/items/${v.id}/summarize`, {});
    await feed.summarized();
    for (let i = 0; i < MAX_ATTEMPTS - 1; i++) {
      await feed.api('POST', '/api/sync');
      await feed.summarized();
    }
    const last = await video();
    assert.deepEqual([last.summary_state, last.summary], ['failed', 'A summary, from [0:12] on.']);
  });

  test('stopping the server stops a summary without counting it', async () => {
    const files = await withClaude();
    fs.writeFileSync(path.join(files, 'slow'), '');
    channel();
    await feed.api('POST', '/api/sync');
    const pidFile = path.join(files, 'pid');
    for (let i = 0; i < 200 && !(fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim()); i++) await new Promise((r) => setTimeout(r, 25));
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    assert.equal((await feed.api('GET', '/api/state')).summaries.working, (await feed.items())[0].id);
    await feed.stop();
    let alive = true;
    for (let i = 0; i < 100 && alive; i++) {
      try {
        process.kill(pid, 0);
        await new Promise((r) => setTimeout(r, 25));
      } catch {
        alive = false;
      }
    }
    assert.ok(!alive, 'Claude Code still runs');
    feed = await new TestFeed(dir).start();
    const v = await video();
    assert.deepEqual([v.summary_state, v.summary_error], ['waiting', null]);
  });

  test('templates can be added, changed and removed', async () => {
    let state = await feed.api('GET', '/api/state');
    const names = Object.fromEntries(state.templates.map((t: { name: string; id: number }) => [t.name, t.id]));
    assert.deepEqual(Object.keys(names), ['Briefing', 'Key points', 'Worth watching?']);
    assert.equal(state.summaries.template, names.Briefing);
    const { template: short } = await feed.api('POST', '/api/templates', { name: ' Short ', prompt: 'One sentence.' });
    assert.deepEqual([short.name, short.prompt], ['Short', 'One sentence.']);
    await feed.api('POST', `/api/templates/${short.id}`, { name: 'Brief', prompt: 'Two sentences.' });
    await feed.api('POST', '/api/settings', { summaryTemplate: short.id });
    state = await feed.api('GET', '/api/state');
    assert.deepEqual(state.templates.map((t: { name: string }) => t.name), ['Brief', 'Briefing', 'Key points', 'Worth watching?']);
    assert.equal(state.summaries.template, short.id);
    await feed.api('DELETE', `/api/templates/${short.id}`);
    const { template: again } = await feed.api('POST', '/api/templates', { name: 'Short', prompt: 'One sentence.' });
    assert.notEqual(again.id, short.id); // so it does not become the default removed
    assert.equal((await feed.api('GET', '/api/state')).summaries.template, names.Briefing);
    await feed.api('DELETE', `/api/templates/${again.id}`);
    await feed.api('DELETE', `/api/templates/${names.Briefing}`);
    assert.equal((await feed.api('GET', '/api/state')).summaries.template, names['Key points']); // the first left
    delete names.Briefing;
    for (const body of [{ name: '', prompt: 'x' }, { name: 'x' }, { name: 'x'.repeat(101), prompt: 'x' }, { name: 'x', prompt: 3 }]) {
      await feed.api('POST', '/api/templates', body, 400);
    }
    await feed.api('POST', '/api/templates/999', { name: 'x', prompt: 'y' }, 404);
    await feed.api('DELETE', '/api/templates/999', undefined, 404);
    for (const body of [{}, { summaryTemplate: 999 }, { summaryTemplate: true }, { summaries: true }]) {
      await feed.api('POST', '/api/settings', body, 400);
    }
    for (const id of Object.values(names)) await feed.api('DELETE', `/api/templates/${id}`);
    await restart();
    state = await feed.api('GET', '/api/state');
    assert.deepEqual([state.templates, state.summaries.template], [[], null]);
  });

  test('old read videos are deleted with their transcript; removing a source removes its videos', async () => {
    channel();
    await feed.api('POST', '/api/sync');
    const [v] = await feed.items();
    assert.equal(feed.feed.store.query('SELECT * FROM videos').length, 1);
    await feed.api('POST', `/api/items/${v.id}/read`, { read: true });
    const now = clock.now;
    const later = now() + 31 * 86400;
    clock.now = () => later;
    try {
      await feed.api('POST', '/api/sync');
    } finally {
      clock.now = now;
    }
    assert.deepEqual([await feed.items(), feed.feed.store.query('SELECT * FROM videos')], [[], []]);
    feed.feed.store.run("UPDATE items SET state = 'video', read_at = NULL");
    await feed.api('POST', '/api/sync');
    assert.equal(feed.feed.store.query('SELECT * FROM videos').length, 1);
    await feed.api('DELETE', `/api/sources/${feed.feed.store.sources()[0].id}`);
    assert.deepEqual(feed.feed.store.query('SELECT * FROM videos'), []);
  });
});

describe('import from omarchy-feed', () => {
  test('adds new sources, templates by name and known settings; again it changes nothing', async () => {
    substack();
    web.pages.set('/', [200, 'text/html', '<html><body>Just a page</body></html>']);
    web.pages.set('/other/feed', [200, 'application/xml', rss([])]);
    const body = {
      sources: [
        { url: `${web.url}/blog/`, title: 'Example Letter' },
        { url: `${web.url}/`, title: 'Gone' },
        { url: `${web.url}/moved/`, fetchUrl: `${web.url}/other/feed`, title: 'Moved' },
      ],
      templates: [{ name: 'Briefing', prompt: 'Changed elsewhere.' }, { name: 'Three bullets', prompt: 'Three bullets, in German.' }],
      settings: { readerStyle: 'book', summaries: true, summaryTemplate: 'Three bullets', channel: 'preview' },
    };
    const first = await feed.api('POST', '/api/import', body);
    assert.deepEqual(first.sources, { added: 2, skipped: 0, failed: [{ url: `${web.url}/`, error: `No feed found at ${web.url}/` }] });
    assert.deepEqual(first.templates, { added: 1, replaced: 1, skipped: 0 });
    assert.deepEqual(first.settings, { changed: ['readerStyle', 'summaryTemplate'], ignored: ['summaries', 'channel'] }, 'summaries are always on now');
    const state = await feed.api('GET', '/api/state');
    assert.deepEqual(state.items.map((i: { title: string }) => i.title), ['Fifth', 'Fourth', 'Third'], 'as a source added in Settings');
    assert.equal(state.readerStyle, 'book');
    assert.equal(state.templates.find((t: { id: number }) => t.id === state.summaries.template).name, 'Three bullets');
    assert.equal(state.templates.find((t: { name: string }) => t.name === 'Briefing').prompt, 'Changed elsewhere.', 'an unchanged built-in template takes the imported prompt');

    const requests = web.requests.length;
    const second = await feed.api('POST', '/api/import', { sources: body.sources.slice(0, 1), templates: body.templates });
    assert.deepEqual(second.sources, { added: 0, skipped: 1, failed: [] });
    assert.deepEqual(second.templates, { added: 0, replaced: 0, skipped: 2 });
    assert.equal(web.requests.length, requests, 'a source already there is not looked up again');
    assert.equal((await feed.api('GET', '/api/state')).sources.length, 3, 'two and the built-in Added');
    const briefing = feed.feed.store.templates().find((t) => t.name === 'Briefing')!;
    feed.feed.store.changeTemplate(briefing.id, 'Briefing', 'Edited in Feed.');
    const third = await feed.api('POST', '/api/import', { templates: [{ name: 'Briefing', prompt: TEMPLATES[0][1] }] });
    assert.deepEqual(third.templates, { added: 0, replaced: 0, skipped: 1 });
    assert.equal(feed.feed.store.templates().find((t) => t.name === 'Briefing')!.prompt, 'Edited in Feed.', 'a template changed in Feed stays');
    await feed.api('POST', '/api/import', { sources: [{ title: 'no url' }] }, 400);
    await feed.api('POST', '/api/import', { templates: [{ name: '', prompt: 'x' }] }, 400);
  });

  test('import needs the same origin as any change', async () => {
    assert.equal((await request(feed.port, 'POST', '/api/import', {}, { Origin: undefined })).status, 403);
  });
});

test('gzip responses are limited by their unpacked size', async () => {
  const { fetchUrl } = await import('../src/fetch.ts');
  const { network } = await import('../src/fetch.ts');
  network.allowPrivate = true;
  web.pages.set('/small.gz', [200, 'text/html', gzip('<p>hello</p>')]);
  web.pages.set('/bomb.gz', [200, 'text/html', gzip(Buffer.alloc(5_000_000, 48))]);
  assert.equal((await fetchUrl(`${web.url}/small.gz`, 1000)).body.toString(), '<p>hello</p>');
  await assert.rejects(fetchUrl(`${web.url}/bomb.gz`, 1_000_000), /Too large/);
});
