// Reading feeds, site maps and page heads.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cleanText, parseDate, parseFeed, parseSitemap, youtubeChannelId } from '../src/feeds.ts';
import { isAppLink } from '../app/links.mjs';
import { YOUTUBE_FEED } from './helpers.ts';

test('YouTube feeds without Shorts, and channel pages', () => {
  const [title, entries] = parseFeed(YOUTUBE_FEED, 'https://www.youtube.com/feeds/videos.xml');
  assert.equal(title, 'Some Channel');
  assert.deepEqual(entries.map((e) => [e.title, e.kind, e.url]), [['A long video', 'video', 'https://www.youtube.com/watch?v=aaa']]);
  const page = '<html><head><link rel="canonical" href="https://www.youtube.com/channel/UCbRP3c757lWg9M-U7TyEkXA"></head><body>"channelId":"UCK_m2976Yvbx-TyDLw7n1WA"</body></html>';
  assert.equal(youtubeChannelId(page), 'UCbRP3c757lWg9M-U7TyEkXA');
  assert.equal(youtubeChannelId('<html><body>"externalId":"UCK_m2976Yvbx-TyDLw7n1WA"</body></html>'), 'UCK_m2976Yvbx-TyDLw7n1WA');
  assert.ok(isAppLink('https://www.youtube.com/watch?v=aaa'));
  assert.ok(!isAppLink('https://www.youtube.com/@theo'));
  assert.ok(!isAppLink('https://example.com/watch'));
});

test('Atom xhtml content keeps plain HTML tags', () => {
  const feed =
    '<feed xmlns="http://www.w3.org/2005/Atom"><title>Blog</title><entry><id>1</id><title>Post</title>' +
    '<link href="https://blog.example/1"/><updated>2026-11-13T10:00:00Z</updated>' +
    '<content type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml"><p>Text with <a href="https://x.example/">a link</a></p>' +
    '<img src="https://blog.example/a.png"/></div></content></entry></feed>';
  const [, entries] = parseFeed(feed, 'https://blog.example/feed');
  assert.equal(entries[0].content, '<div><p>Text with <a href="https://x.example/">a link</a></p><img src="https://blog.example/a.png"></div>');
  assert.equal(entries[0].published, Date.UTC(2026, 10, 13, 10) / 1000);
});

test('RSS 1.0, plain-text Atom content, and feeds that are not feeds', () => {
  const rdf = '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns="http://purl.org/rss/1.0/" xmlns:dc="http://purl.org/dc/elements/1.1/">' +
    '<channel><title>Old &amp; good</title></channel><item><title>One</title><link>https://old.example/1</link><dc:date>2026-11-13T10:00:00</dc:date></item></rdf:RDF>';
  const [title, entries] = parseFeed(rdf, 'https://old.example/');
  assert.equal(title, 'Old & good');
  assert.deepEqual([entries[0].key, entries[0].published], ['https://old.example/1', Date.UTC(2026, 10, 13, 10) / 1000]);
  const atom = '<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>x</id><link href="/a"/><summary>1 &lt; 2</summary></entry></feed>';
  assert.equal(parseFeed(atom, 'https://a.example/feed')[1][0].content, '1 &lt; 2');
  assert.equal(parseFeed(atom, 'https://a.example/feed')[1][0].url, 'https://a.example/a');
  assert.throws(() => parseFeed('<html><body>page</body></html>', 'https://a.example/'), /Not a feed/);
  assert.throws(() => parseFeed('<rss><channel><title>a &nbsp; b</title></channel></rss>', 'https://a.example/'), /Not a valid feed/);
});

test('site maps, dates and titles', () => {
  const sitemap = '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://l.example/about</loc></url>' +
    '<url><loc>https://l.example/p/the-big-news/</loc><lastmod>2026-11-14</lastmod></url></urlset>';
  assert.deepEqual(parseSitemap(sitemap).map((e) => [e.title, e.url, e.published]), [['The big news', 'https://l.example/p/the-big-news/', Date.UTC(2026, 10, 14) / 1000]]);
  assert.equal(parseDate('Fri, 13 Nov 2026 10:00:00 GMT'), Date.UTC(2026, 10, 13, 10) / 1000);
  assert.equal(parseDate('2026-11-13T12:00:00+02:00'), Date.UTC(2026, 10, 13, 10) / 1000);
  assert.equal(parseDate('soon'), null);
  assert.equal(cleanText(' <b>Tom</b> &amp;  Jerry&#39;s &#x41; '), "Tom & Jerry's A");
});
