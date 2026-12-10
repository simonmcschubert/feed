// Links added by hand: the Add link field (POST /api/links) and the share
// target (GET /share), with stand-ins for the web, YouTube and Claude Code.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { APP_DIR, shareMayAdd } from '../src/app.ts';
import { network } from '../src/fetch.ts';
import { ValidationError } from '../src/importer.ts';
import { canonicalUrl, linkKey, parseLink, sharedUrl, watchPageInfo } from '../src/links.ts';
import { clock } from '../src/store.ts';
import { ARTICLE_SYSTEM, SUMMARY_MODEL } from '../src/summarizer.ts';
import { youtube } from '../src/transcripts.ts';
import { CAPTIONS, FIVE, LONG, PNG, TestFeed, VIDEO_FEED, Web, fakeClaude, player, request, rss, tempDir } from './helpers.ts';

const ID = 'abcdefghijk';
const WATCH = `https://www.youtube.com/watch?v=${ID}`;

describe('addresses', () => {
  test('a YouTube video in each form is one video, with or without a time', () => {
    for (const address of [
      `https://www.youtube.com/watch?v=${ID}`, `https://www.youtube.com/watch?v=${ID}&t=42s`, `https://youtube.com/watch?t=42&v=${ID}`,
      `https://m.youtube.com/watch?v=${ID}&feature=share`, `https://youtu.be/${ID}`, `https://youtu.be/${ID}?si=Xy12&t=10`,
      `https://www.youtube.com/shorts/${ID}`, `https://www.youtube.com/live/${ID}?feature=shared`, `https://www.youtube.com/embed/${ID}`,
      `https://music.youtube.com/watch?v=${ID}&list=RD`, `youtube.com/watch?v=${ID}`, `  youtu.be/${ID}#comments  `,
    ]) {
      assert.deepEqual(parseLink(address), { url: WATCH, video: ID, key: `youtube:${ID}` }, address);
    }
    for (const address of ['https://www.youtube.com/@channel', 'https://www.youtube.com/watch?v=short', `https://example.com/watch?v=${ID}`,
      `https://www.youtube.com/shorts/${ID}/extra`, 'https://youtu.be/']) {
      assert.equal(parseLink(address).video, null, address);
    }
  });

  test('an article: http(s) only, without its #fragment; compared without tracking parameters', () => {
    assert.deepEqual(parseLink('example.com/post#comments'), { url: 'https://example.com/post', video: null, key: 'example.com/post' });
    assert.equal(parseLink('http://example.com:8080/a?b=1').url, 'http://example.com:8080/a?b=1');
    const key = linkKey('https://example.com/p/post?id=2');
    for (const same of ['https://www.example.com/p/post/?id=2&utm_source=substack&utm_medium=email&_bhlid=1',
      'http://EXAMPLE.com/p/post?triedRedirect=true&id=2', 'https://example.com/p/post?fbclid=x&id=2#footnote-1']) {
      assert.equal(parseLink(same).key, key, same);
    }
    assert.notEqual(linkKey('https://example.com/p/post?id=3'), key);
    assert.notEqual(linkKey('https://example.com/p/Post?id=2'), key);
    // Names some sites use for content stay, but for Substack's shares.
    for (const [a, b] of [['source=first', 'source=second'], ['ref=a', 'ref=b'], ['r=1', 'r=2'], ['s=x', 's=y'], ['tag=b&tag=a', 'tag=a&tag=b']]) {
      assert.notEqual(linkKey(`https://example.com/post?${a}`), linkKey(`https://example.com/post?${b}`), `${a} ${b}`);
    }
    assert.equal(linkKey('https://example.com/post?b=1&tag=b&a=2&tag=a'), 'example.com/post?a=2&b=1&tag=b&tag=a');
    assert.equal(parseLink('https://letter.substack.com/p/post?r=2bjtip&s=w&utm_medium=ios').key, 'letter.substack.com/p/post');
    assert.equal(linkKey('https://www.letter.com/p/post?r=2bjtip&s=w'), 'letter.com/p/post?r=2bjtip&s=w', 'elsewhere, the canonical address decides');
    // si is only YouTube's (videos match by their id).
    assert.notEqual(linkKey('https://example.com/lookup?si=1'), linkKey('https://example.com/lookup?si=2'));
    // A page's canonical address counts when it is the same page: same host and path.
    const head = (href: string) => ({ title: '', meta: {}, links: [{ rel: 'canonical', href }] });
    assert.equal(canonicalUrl(head('https://letter.com/p/post'), 'https://www.letter.com/p/post?r=2bjtip&s=w'), 'https://letter.com/p/post');
    assert.equal(canonicalUrl(head('/p/post?id=2#x'), 'https://letter.com/p/post?id=2&ref=x'), 'https://letter.com/p/post?id=2');
    for (const [href, page] of [['https://letter.com/', 'https://letter.com/p/post'], ['https://other.com/p/post', 'https://letter.com/p/post'],
      ['javascript:alert(1)', 'https://letter.com/p/post'], ['http://[bad', 'https://letter.com/p/post'],
      ['http://letter.com:8081/p/post', 'http://letter.com:8080/p/post?r=1'], ['https://letter.com/edition', 'https://letter.com/edition/?r=1'],
      [`https://letter.com/p/post?${'a'.repeat(4000)}`, 'https://letter.com/p/post?r=1']]) {
      assert.equal(canonicalUrl(head(href), page), null, href);
    }
    for (const refused of ['', '   ', 'ftp://example.com/file', 'javascript:alert(1)', 'mailto:someone@example.com', 'file:///etc/passwd',
      'data:text/html,<p>hi</p>', 'https://', 'not a link at all', `https://example.com/${'a'.repeat(5000)}`]) {
      assert.throws(() => parseLink(refused), ValidationError, refused);
    }
  });

  test('what a phone shares: the first web address in url, then in text', () => {
    assert.equal(sharedUrl(undefined, `Watch this talk: https://youtu.be/${ID}?si=Xy12.`), `https://youtu.be/${ID}?si=Xy12`);
    assert.equal(sharedUrl('https://example.com/from-url', 'https://example.com/from-text'), 'https://example.com/from-url');
    assert.equal(sharedUrl('', 'An article: "https://example.com/a?x=1", read it!'), 'https://example.com/a?x=1');
    assert.equal(sharedUrl(null, '(see https://en.wikipedia.org/wiki/Feed_(software)).'), 'https://en.wikipedia.org/wiki/Feed_(software)');
    assert.equal(sharedUrl(null, 'ftp://example.com/x and then HTTPS://Example.com/b'), 'https://example.com/b');
    for (const nothing of [[undefined], [undefined, 'Just a title'], ['example.com/no-scheme', 'title only'], ['', 'https:// broken']] as [string | undefined, string?][]) {
      assert.equal(sharedUrl(...nothing), null, JSON.stringify(nothing));
    }
    // An address shared as url is taken as it is; only text loses the punctuation around it.
    assert.equal(sharedUrl(' https://example.com/Chapter! ', 'Chapter! https://example.com/other'), 'https://example.com/Chapter!');
    assert.equal(sharedUrl('https://example.com/a.', undefined), 'https://example.com/a.');
    assert.equal(sharedUrl('Read https://example.com/b.', undefined), 'https://example.com/b');
  });

  test("a video's watch page: date, title and channel", () => {
    assert.deepEqual(watchPageInfo(WATCH_PAGE), { title: 'A talk with captions', channel: 'Some Speaker', published: Date.UTC(2025, 2, 4, 16) / 1000 });
    const scripted = '<html><head><title>Other - YouTube</title></head><body><script>{"ownerChannelName":"Caf\\u00e9 \\"Talks\\"","publishDate":"2024-01-02"}</script></body></html>';
    assert.deepEqual(watchPageInfo(scripted), { title: 'Other', channel: 'Café "Talks"', published: Date.UTC(2024, 0, 2) / 1000 });
    assert.deepEqual(watchPageInfo('<html><head><title> - YouTube</title></head></html>'), { title: '', channel: '', published: null });
  });

  test('/share adds only from a navigation the browser or Feed itself started', () => {
    const headers = (values: Record<string, string>) => (name: string) => values[name];
    const navigation = { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' };
    assert.ok(shareMayAdd('GET', headers({ ...navigation, 'sec-fetch-site': 'none' })), 'the share sheet');
    assert.ok(shareMayAdd('GET', headers({ ...navigation, 'sec-fetch-site': 'same-origin' })));
    for (const refused of [{} as Record<string, string>, { ...navigation, 'sec-fetch-site': 'cross-site' }, { ...navigation, 'sec-fetch-site': 'same-site' },
      { 'sec-fetch-site': 'none', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'image' },
      { 'sec-fetch-site': 'none' }, { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'navigate' }, { 'sec-fetch-site': 'none', 'sec-fetch-dest': 'document' },
      { ...navigation, 'sec-fetch-site': 'none', 'sec-purpose': 'prefetch;prerender' }]) {
      assert.ok(!shareMayAdd('GET', headers(refused)), JSON.stringify(refused));
    }
    assert.ok(!shareMayAdd('HEAD', headers({ ...navigation, 'sec-fetch-site': 'none' })));
  });

  test('the web app is a share target', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'manifest.webmanifest'), 'utf8'));
    assert.deepEqual(manifest.share_target, { action: '/share', method: 'GET', params: { title: 'title', text: 'text', url: 'url' } });
  });
});

const WATCH_PAGE = '<html><head><title>A talk with captions - YouTube</title><meta property="og:title" content="A talk with captions"></head>' +
  '<body><div itemscope itemtype="http://schema.org/VideoObject"><span itemprop="author" itemscope><link itemprop="name" content="Some Speaker"></span>' +
  '<meta itemprop="datePublished" content="2025-03-04T08:00:00-08:00"></div></body></html>';

const ARTICLE = '<html><head><title>Hello | Example Letter</title><meta property="og:title" content="Hello, links">' +
  '<meta property="og:site_name" content="Example Letter"><meta property="article:published_time" content="2025-06-01T10:00:00Z">' +
  `</head><body><nav>Menu</nav><article><h1>Hello, links</h1>${LONG}<p>Second paragraph.</p><img src="{web}/chart.png" alt="Chart">` +
  '<iframe src="https://elsewhere.example/"></iframe></article><footer>Footer</footer></body></html>';

// A Substack post: the article is in .available-content .body; the
// comments outside it hold more text.
const SUBSTACK = '<html><head><meta property="og:title" content="A Substack post"><script src="https://substackcdn.com/x.js"></script></head><body>' +
  `<div class="available-content"><div class="body markup"><p>The post itself.</p>${LONG}</div></div>` +
  `<div class="comments">${'<p>A long comment that is not part of the post. </p>'.repeat(40)}</div></body></html>`;

describe('adding links', () => {
  let web: Web;
  let feed: TestFeed;
  let dir: string;
  let bin: string;
  const real = { ...youtube };

  beforeEach(async (t) => {
    dir = tempDir(t as never);
    web = await new Web().listen();
    bin = path.join(dir, 'bin');
    feed = await new TestFeed(dir).start({ claude: fakeClaude(bin) });
    youtube.player = `${web.url}/youtubei/v1/player?prettyPrint=false`;
    youtube.oembed = `${web.url}/oembed`;
    youtube.watch = `${web.url}/watch`;
  });

  afterEach(async () => {
    Object.assign(youtube, real);
    network.allowPrivate = true;
    await feed.stop();
    await web.close();
  });

  /** YouTube stand-in for the video ID: oEmbed, watch page, player, captions. */
  function video({ captions = true, oembed = true } = {}) {
    const answer = JSON.stringify({ title: 'A talk with captions', author_name: 'Some Speaker', type: 'video' });
    web.pages.set(`/oembed?${new URLSearchParams({ url: WATCH, format: 'json' })}`, oembed ? [200, 'application/json', answer] : [404, 'text/html', 'Not Found']);
    web.pages.set(`/watch?v=${ID}`, [200, 'text/html; charset=utf-8', WATCH_PAGE]);
    web.pages.set('/youtubei/v1/player?prettyPrint=false', [200, 'application/json', player(`{web}/api/timedtext?v=${ID}`, 'OK', captions)]);
    web.pages.set(`/api/timedtext?v=${ID}&lang=en&fmt=json3`, [200, 'application/json', CAPTIONS]);
  }

  function substack() {
    web.pages.set('/blog/', [200, 'text/html', '<html><head><title>Letter</title><link rel="alternate" type="application/rss+xml" href="/blog/feed"></head><body>substackcdn.com</body></html>']);
    web.pages.set('/blog/feed', [200, 'application/xml', rss(FIVE)]);
  }

  const add = (url: string, status = 200) => feed.api('POST', '/api/links', { url }, status);
  const item = (id: number) => feed.api('GET', `/api/items/${id}`);
  const calls = () => (fs.existsSync(path.join(bin, 'calls')) ? fs.readFileSync(path.join(bin, 'calls'), 'utf8').split('\n').filter(Boolean) : []);
  const share = (query: Record<string, string>, headers: Record<string, string> = { 'Sec-Fetch-Site': 'none', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' }) =>
    request(feed.port, 'GET', `/share?${new URLSearchParams(query)}`, undefined, headers);
  const hash = (location: string | undefined) => Object.fromEntries(new URLSearchParams((location ?? '').replace(/^\/#/, '')));

  test('the built-in source Added: listed, never synced, cannot be removed', async () => {
    let state = await feed.api('GET', '/api/state');
    const added = state.sources.find((s: { kind: string }) => s.kind === 'added');
    assert.deepEqual([added.title, added.synced_at, added.auto_save], ['Added', null, false]);
    substack();
    await feed.api('POST', '/api/sources', { url: `${web.url}/blog/` });
    const requests = web.requests.length;
    const synced = await feed.api('POST', '/api/sync');
    assert.deepEqual([synced.errors, web.requests.length - requests], [{}, 1], 'only the feed is fetched');
    state = await feed.api('GET', '/api/state');
    assert.deepEqual(state.sources.map((s: { title: string }) => s.title), ['Example Letter', 'Added'], 'listed after the others');
    assert.equal(state.sources[1].synced_at, null);
    const { error } = await feed.api('DELETE', `/api/sources/${added.id}`, undefined, 400);
    assert.match(error, /cannot be removed/);
    await feed.stop();
    feed = await new TestFeed(dir).start();
    assert.equal((await feed.api('GET', '/api/state')).sources.filter((s: { kind: string }) => s.kind === 'added').length, 1, 'once');
  });

  test('a video: title, channel, date and transcript at once, and a summary right away', async () => {
    substack();
    await feed.api('POST', '/api/sources', { url: `${web.url}/blog/` });
    video();
    const added = await add(`https://youtu.be/${ID}?si=Xy12&t=42`);
    assert.deepEqual([added.existing, added.kind, added.title], [false, 'video', 'A talk with captions']);
    const state = await feed.summarized();
    assert.equal(state.items[0].id, added.id, 'on top: sorted by when it was added, not published');
    assert.equal(state.items[0].source_name, 'Some Speaker');
    const v = await item(added.id);
    assert.deepEqual([v.url, v.published, v.source_name, v.read_at], [WATCH, Date.UTC(2025, 2, 4, 16) / 1000, 'Some Speaker', null]);
    assert.deepEqual(v.transcript.paragraphs[0], [1, 'Hello and welcome. Today: transcripts. They come from the captions.']);
    assert.deepEqual([v.summary, v.summary_template, v.summary_state], ['A summary, from [0:12] on.', 'Briefing', 'ready']);
    assert.match(fs.readFileSync(path.join(bin, 'prompt'), 'utf8'), /"A talk with captions" by Some Speaker, published 2025-03-04/);
    assert.deepEqual(calls(), [SUMMARY_MODEL]);
    const asked = JSON.parse(web.posted[0][1]);
    assert.equal(asked.videoId, ID);
  });

  test('a video without captions stays, with the reason; its summary comes with the captions', async () => {
    video({ captions: false });
    const added = await add(`https://www.youtube.com/watch?v=${ID}`);
    await feed.summarized();
    let v = await item(added.id);
    assert.deepEqual([v.kind, v.title, v.transcript, v.transcript_error, v.summary_state], ['video', 'A talk with captions', null, 'No captions (yet)', null]);
    assert.deepEqual(calls(), []);
    video();
    await feed.api('POST', '/api/sync');
    await feed.summarized();
    v = await item(added.id);
    assert.deepEqual([v.transcript_error, v.summary_state, v.summary], [null, 'ready', 'A summary, from [0:12] on.']);
  });

  test("a video oEmbed does not know: the watch page's title and channel", async () => {
    video({ oembed: false });
    const added = await add(`https://youtu.be/${ID}`);
    assert.deepEqual([added.title, (await item(added.id)).source_name], ['A talk with captions', 'Some Speaker']);
  });

  test('an article: cleaned up as a sync does it, its images local, its site as source, and summarized', async () => {
    web.pages.set('/posts/hello?utm_source=share', [200, 'text/html; charset=utf-8', ARTICLE]);
    web.pages.set('/chart.png', [200, 'image/png', PNG]);
    const added = await add(`${web.url}/posts/hello?utm_source=share#top`);
    assert.deepEqual([added.existing, added.kind, added.title], [false, 'article', 'Hello, links']);
    const a = await item(added.id);
    assert.deepEqual([a.state, a.source_name, a.published, a.removed], ['ready', 'Example Letter', Date.UTC(2025, 5, 1, 10) / 1000, { embeds: 1 }]);
    assert.ok(a.content.includes('<p>Second paragraph.</p>'), a.content);
    assert.ok(a.content.includes(`<img src="/img/${added.id}/0.png" alt="Chart" loading="lazy">`), a.content);
    assert.doesNotMatch(a.content, /Menu|Footer|iframe|Hello, links/);
    assert.equal(a.summary_state, 'waiting');
    await feed.summarized();
    const done = await item(added.id);
    assert.deepEqual([done.summary, done.summary_template, done.summary_state], ['A summary, from [0:12] on.', 'Briefing', 'ready']);
    assert.ok(fs.readFileSync(path.join(bin, 'args'), 'utf8').includes(ARTICLE_SYSTEM), 'as an article');
    const prompt = fs.readFileSync(path.join(bin, 'prompt'), 'utf8');
    assert.match(prompt, /The article "Hello, links" from Example Letter, published 2025-06-01, as Markdown/);
    assert.match(prompt, /Second paragraph\./);
    assert.equal((await feed.api('GET', '/api/state')).summaries.waiting, 0);
  });

  test("an article on Substack: the platform's rules pick the post; without a site name, the host is the source", async () => {
    web.pages.set('/p/a-substack-post', [200, 'text/html', SUBSTACK]);
    const added = await add(`${web.url}/p/a-substack-post`);
    const a = await item(added.id);
    assert.ok(a.content.startsWith('<p>The post itself.</p>'), a.content);
    assert.doesNotMatch(a.content, /long comment/);
    assert.equal(a.source_name, '127.0.0.1');
  });

  test('the same link again, in any form and from any source, is the item already there', async () => {
    video();
    const first = await add(`https://youtu.be/${ID}`);
    for (const again of [`https://m.youtube.com/watch?v=${ID}&t=5`, `https://www.youtube.com/shorts/${ID}`, `youtube.com/live/${ID}`]) {
      assert.deepEqual(await add(again), { id: first.id, existing: true, kind: 'video', title: 'A talk with captions' }, again);
    }
    web.pages.set('/posts/one', [200, 'text/html', ARTICLE]);
    const article = await add(`${web.url}/posts/one`);
    for (const again of [`${web.url}/posts/one/?utm_campaign=post&fbclid=abc`, `${web.url}/posts/one#comments`]) {
      assert.deepEqual([(await add(again)).id, (await add(again)).existing], [article.id, true], again);
    }
    await feed.summarized();
    assert.equal((await feed.items()).length, 2);
    assert.equal(calls().length, 2, 'one summary each');
  });

  test("a Substack post on its own domain, shared with Substack's share parameters: its canonical address finds it", async () => {
    substack();
    await feed.api('POST', '/api/sources', { url: `${web.url}/blog/` });
    const [post] = await feed.items();
    assert.equal(post.url, `${web.url}/p/five`);
    const page = SUBSTACK.replace('<head>', `<head><link rel="canonical" href="${web.url}/p/five">`);
    web.pages.set('/p/five?r=2bjtip&s=w&utm_medium=ios', [200, 'text/html', page]);
    assert.equal((await add(`${web.url}/p/five?r=2bjtip&s=w&utm_medium=ios`)).id, post.id);
    // One added by hand is kept at its canonical address, and found again from another share.
    web.pages.set('/p/other?r=1', [200, 'text/html', page.replace('/p/five', '/p/other')]);
    web.pages.set('/p/other?r=2', [200, 'text/html', page.replace('/p/five', '/p/other')]);
    const first = await add(`${web.url}/p/other?r=1`);
    assert.equal((await item(first.id)).url, `${web.url}/p/other`);
    assert.deepEqual(await add(`${web.url}/p/other?r=2`), { id: first.id, existing: true, kind: 'article', title: 'A Substack post' });
  });

  test("a canonical address that is not the same page, or too long: the page is kept at its own address", async () => {
    web.pages.set('/edition/', [200, 'text/html', ARTICLE.replace('<head>', '<head><link rel="canonical" href="/edition">')]);
    const slash = await add(`${web.url}/edition/`);
    assert.equal((await item(slash.id)).url, `${web.url}/edition/`);
    web.pages.set('/long', [200, 'text/html', ARTICLE.replace('<head>', `<head><link rel="canonical" href="/long?${'a'.repeat(4100)}">`)]);
    const long = await add(`${web.url}/long`);
    assert.deepEqual([long.existing, (await item(long.id)).url], [false, `${web.url}/long`]);
  });

  test('a feed taken for a Substack because it mentions one: its editions that differ in s stay apart', async () => {
    substack(); // its page mentions substackcdn.com, so it is followed as a Substack
    const feedXml = rss([['Edition 1', 'x', 'Fri, 13 Nov 2026 10:00:00 GMT', LONG], ['Post 1', 'y', 'Thu, 12 Nov 2026 10:00:00 GMT', LONG]])
      .replace(/\{web\}\/p\/x/g, '{web}/edition?s=1').replace(/\{web\}\/p\/y/g, '{web}/p/edition?s=1');
    web.pages.set('/blog/feed', [200, 'application/xml', feedXml]);
    await feed.api('POST', '/api/sources', { url: `${web.url}/blog/` });
    assert.equal((await feed.api('GET', '/api/state')).sources[0].platform, 'substack');
    const followed = (await feed.items()).map((i: { url: string }) => i.url).sort();
    assert.deepEqual(followed, [`${web.url}/edition?s=1`, `${web.url}/p/edition?s=1`]);
    for (const address of ['/edition?s=2', '/p/edition?s=2']) {
      web.pages.set(address, [200, 'text/html', ARTICLE]);
      const added = await add(`${web.url}${address}`);
      assert.equal(added.existing, false, address);
    }
    assert.equal((await feed.items()).length, 4);
  });

  test('an article being saved, added again: its ask waits for the summary Save makes, and runs when Save fails first', async () => {
    substack();
    await feed.api('POST', '/api/sources', { url: `${web.url}/blog/` });
    const [post, other] = await feed.items();
    const store = feed.feed.store;
    for (const id of [post.id, other.id]) store.run("INSERT INTO saves (item_id, state, auto, asked_at) VALUES (?, 'saving', 0, ?)", [id, clock.now()]);
    assert.equal((await add(post.url)).id, post.id);
    assert.equal((await add(other.url)).id, other.id);
    assert.deepEqual([store.nextSummary(), store.waitingSummaries()], [null, 0], 'Save makes them');
    store.articleSummarySaved(post.id, 'Made by Save.', store.defaultTemplate()!);
    assert.deepEqual(store.query('SELECT item_id FROM article_asks ORDER BY item_id').map((r) => r.item_id), [other.id], 'answered');
    store.saveFailed(other.id, 'Claude failed', true); // before it had a summary; the saver then wakes the summarizer
    feed.feed.summarizer.wake();
    await feed.summarized();
    assert.deepEqual([(await item(other.id)).summary, (await item(post.id)).summary], ['A summary, from [0:12] on.', 'Made by Save.']);
  });

  test('two pages that differ in a parameter some sites use for content are two items, also when they mention Substack', async () => {
    const page = ARTICLE.replace('Second paragraph.', 'Second paragraph, see <a href="https://someone.substack.com/p/x">this post</a>.');
    web.pages.set('/post?source=first', [200, 'text/html', page]);
    web.pages.set('/post?source=second', [200, 'text/html', page.replace('Second paragraph', 'Another paragraph')]);
    web.pages.set('/post?s=1', [200, 'text/html', page]);
    web.pages.set('/post?s=2', [200, 'text/html', page]);
    const first = await add(`${web.url}/post?source=first`);
    const second = await add(`${web.url}/post?source=second`);
    assert.deepEqual([first.existing, second.existing], [false, false]);
    assert.notEqual(first.id, second.id);
    assert.match((await item(second.id)).content, /Another paragraph/);
    const [s1, s2] = [await add(`${web.url}/post?s=1`), await add(`${web.url}/post?s=2`)];
    assert.deepEqual([s1.existing, s2.existing, s1.id === s2.id], [false, false, false]);
  });

  test('a video already in a followed channel: that item, now with a summary', async () => {
    video();
    web.pages.set('/videos.xml', [200, 'application/atom+xml', VIDEO_FEED]);
    feed.feed.store.addSource({ kind: 'youtube', platform: 'youtube', site: 'youtube.com', title: 'Some Channel', url: 'https://www.youtube.com/channel/UCbRP3c757lWg9M-U7TyEkXA', fetch_url: `${web.url}/videos.xml` });
    // Synced while Claude Code was not there, and read: no summary by itself.
    const claude = feed.claude;
    feed.claude = null;
    await feed.api('POST', '/api/sync');
    await feed.summarized();
    const [synced] = await feed.items();
    await feed.api('POST', `/api/items/${synced.id}/read`, { read: true });
    feed.claude = claude;
    const [channelVideo] = await feed.items();
    assert.deepEqual([channelVideo.summary_state, calls()], [null, []], 'read');
    const added = await add(`https://youtu.be/${ID}`);
    assert.deepEqual([added.id, added.existing], [channelVideo.id, true]);
    await feed.summarized();
    assert.equal((await item(channelVideo.id)).summary, 'A summary, from [0:12] on.');
    assert.equal((await feed.items()).length, 1);
  });

  test('a video in a followed channel that had no captions: added, its captions are fetched again, and it is summarized', async () => {
    video({ captions: false });
    web.pages.set('/videos.xml', [200, 'application/atom+xml', VIDEO_FEED]);
    feed.feed.store.addSource({ kind: 'youtube', platform: 'youtube', site: 'youtube.com', title: 'Some Channel', url: 'https://www.youtube.com/channel/UCbRP3c757lWg9M-U7TyEkXA', fetch_url: `${web.url}/videos.xml` });
    await feed.api('POST', '/api/sync');
    const [channelVideo] = await feed.items();
    assert.equal((await item(channelVideo.id)).transcript_error, 'No captions (yet)');
    video();
    const added = await add(`https://youtu.be/${ID}`);
    assert.deepEqual([added.id, added.existing], [channelVideo.id, true]);
    await feed.summarized();
    const v = await item(channelVideo.id);
    assert.deepEqual([v.transcript_error, v.summary], [null, 'A summary, from [0:12] on.']);
  });

  test('a video in a followed channel added before it has captions: summarized when a sync finds them', async () => {
    video({ captions: false });
    web.pages.set('/videos.xml', [200, 'application/atom+xml', VIDEO_FEED]);
    feed.feed.store.addSource({ kind: 'youtube', platform: 'youtube', site: 'youtube.com', title: 'Some Channel', url: 'https://www.youtube.com/channel/UCbRP3c757lWg9M-U7TyEkXA', fetch_url: `${web.url}/videos.xml` });
    await feed.api('POST', '/api/sync');
    const [channelVideo] = await feed.items();
    assert.equal((await add(`https://youtu.be/${ID}`)).id, channelVideo.id);
    await feed.summarized();
    assert.deepEqual([(await item(channelVideo.id)).summary_state, calls()], [null, []]);
    video();
    await feed.api('POST', '/api/sync');
    await feed.summarized();
    const v = await item(channelVideo.id);
    assert.deepEqual([v.summary_state, v.summary], ['ready', 'A summary, from [0:12] on.']);
  });

  test('the same link twice at once is added once', async () => {
    web.pages.set('/posts/once', [200, 'text/html', ARTICLE]);
    const [a, b] = await Promise.all([add(`${web.url}/posts/once`), add(`${web.url}/posts/once?utm_source=x`)]);
    assert.equal(a.id, b.id);
    assert.deepEqual([a.existing, b.existing].sort(), [false, true]);
    assert.equal(web.requests.filter((r) => r.startsWith('/posts/once')).length, 1);
  });

  test('a link that cannot be added says why and leaves nothing behind', async () => {
    web.pages.set('/script-only', [200, 'text/html', '<html><body><script>app()</script></body></html>']);
    web.pages.set('/paper.pdf', [200, 'application/pdf', '%PDF-1.7']);
    const cases: [string, number, RegExp][] = [
      [`${web.url}/gone`, 502, /^HTTP 404 from http:\/\/127\.0\.0\.1:\d+\/gone$/],
      [`${web.url}/script-only`, 502, /^No article text found: http/],
      [`${web.url}/paper.pdf`, 502, /^Not a web page \(application\/pdf\)/],
      ['ftp://example.com/file', 400, /^Only web links/],
      ['', 400, /^Enter a link/],
    ];
    for (const [url, status, error] of cases) assert.match((await add(url, status)).error, error, url);
    // A video YouTube does not show: no oEmbed answer, no title on its page.
    web.pages.set(`/watch?v=${ID}`, [200, 'text/html', '<html><head><title> - YouTube</title></head></html>']);
    assert.match((await add(`https://youtu.be/${ID}`, 502)).error, /^YouTube shows no video abcdefghijk: it may be private or removed \(HTTP 404 from /);
    // Outside the tests, the local network and this machine are refused.
    network.allowPrivate = false;
    for (const local of [`${web.url}/posts/hello`, 'http://localhost/', 'http://[::1]/', 'http://192.168.1.1/admin', 'http://100.100.100.100/']) {
      assert.match((await add(local, 502)).error, /is not a public address|Cannot find/, local);
    }
    network.allowPrivate = true;
    assert.deepEqual([await feed.items(), feed.feed.store.query('SELECT id FROM items'), fs.readdirSync(feed.feed.store.images)], [[], [], []]);
    assert.deepEqual(calls(), []);
  });

  test('an added link read and deleted after 30 days can be added again', async () => {
    web.pages.set('/posts/again', [200, 'text/html', ARTICLE]);
    const first = await add(`${web.url}/posts/again`);
    await feed.summarized();
    await feed.api('POST', `/api/items/${first.id}/read`, { read: true });
    const now = clock.now;
    const later = now() + 31 * 86400;
    clock.now = () => later;
    try {
      await feed.api('POST', '/api/sync');
    } finally {
      clock.now = now;
    }
    assert.deepEqual(await feed.items(), []);
    const again = await add(`${web.url}/posts/again`);
    assert.equal(again.existing, false);
    assert.ok(again.id > first.id);
  });

  test('the share target adds the first link shared and opens the page on it', async () => {
    video();
    let response = await share({ title: 'A talk', text: `A talk with captions https://youtu.be/${ID}?si=Xy12` });
    assert.equal(response.status, 303);
    const { item: id } = hash(response.headers.location);
    const v = await item(Number(id));
    assert.deepEqual([v.title, v.source_name], ['A talk with captions', 'Some Speaker']);
    response = await share({ url: WATCH, text: 'https://example.com/ignored' });
    assert.deepEqual(hash(response.headers.location), { item: id }, 'the same video: the item there');
    await feed.summarized();
    assert.equal(calls().length, 1);

    response = await share({ text: 'Nothing to add here' });
    assert.deepEqual([response.status, hash(response.headers.location)], [303, { error: 'No link found in what was shared' }]);
    response = await share({ text: `${web.url}/gone` });
    assert.deepEqual(hash(response.headers.location), { add: `${web.url}/gone`, error: `HTTP 404 from ${web.url}/gone` }, 'the error, in the field');
  });

  test('a share another site starts, or a prefetch, only puts the link in the field', async () => {
    web.pages.set('/posts/shared', [200, 'text/html', ARTICLE]);
    const address = `${web.url}/posts/shared`;
    const refused: Record<string, string>[] = [{}, { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' },
      { 'Sec-Fetch-Site': 'none', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document', 'Sec-Purpose': 'prefetch' },
      { 'Sec-Fetch-Site': 'none', 'Sec-Fetch-Mode': 'no-cors', 'Sec-Fetch-Dest': 'image' }];
    for (const headers of refused) {
      const response = await share({ text: address }, headers);
      assert.deepEqual([response.status, hash(response.headers.location)], [303, { add: address }], JSON.stringify(headers));
    }
    assert.deepEqual([await feed.items(), web.requests], [[], []]);
  });

  test('the new endpoints need Feed\'s own page and the owner, as any change', async () => {
    const body = { url: 'ftp://not-fetched.example/' };
    assert.equal((await request(feed.port, 'POST', '/api/links', body, { Origin: undefined })).status, 403);
    assert.equal((await request(feed.port, 'POST', '/api/links', body, { Origin: 'https://evil.example' })).status, 403);
    assert.equal((await request(feed.port, 'POST', '/api/links', body, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
    assert.equal((await request(feed.port, 'POST', '/api/links', body, { Host: 'evil.example' })).status, 403);
    assert.equal((await request(feed.port, 'POST', '/api/links', body)).status, 400, 'from the page: on to the check of the link');
    assert.equal((await request(feed.port, 'GET', '/share?text=https://example.com/', undefined, { Host: 'evil.example', 'Sec-Fetch-Site': 'none' })).status, 403);
    await feed.stop();
    feed = await new TestFeed(dir).start({ dev: false, publicOrigin: 'https://feed.example.ts.net:8443', owner: 'owner@github' });
    const host = 'feed.example.ts.net:8443';
    const owner = { Host: host, 'Tailscale-User-Login': 'owner@github' };
    const origin = 'https://feed.example.ts.net:8443';
    const navigation = { 'Sec-Fetch-Site': 'none', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' };
    assert.equal((await request(feed.port, 'POST', '/api/links', body, { Host: host, Origin: origin })).status, 403, 'no Tailscale login');
    assert.equal((await request(feed.port, 'POST', '/api/links', body, { ...owner, Origin: origin, 'Tailscale-User-Login': 'someone@github' })).status, 403);
    assert.equal((await request(feed.port, 'POST', '/api/links', body, { ...owner, Origin: origin })).status, 400);
    assert.equal((await request(feed.port, 'GET', '/share?text=nothing', undefined, { Host: host, ...navigation })).status, 403, 'no Tailscale login');
    assert.equal((await request(feed.port, 'GET', '/share?text=nothing', undefined, { ...owner, ...navigation })).status, 303);
  });
});
