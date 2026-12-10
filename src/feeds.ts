// Sources: works out what to fetch for an address typed in Settings, and
// reads RSS, Atom and site maps. XML and page heads are parsed with jsdom,
// which never runs scripts or loads anything.

import { JSDOM, VirtualConsole } from 'jsdom';
import { FetchError, YOUTUBE_HOSTS, decodeHtml, fetchUrl } from './fetch.ts';

export const MAX_FEED = 10 * 1024 * 1024;
export const MAX_PAGE = 8 * 1024 * 1024;
export const MAX_ENTRIES = 30; // newest entries looked at per source and sync
const FEED_PATHS = ['/feed', '/rss', '/feed.xml', '/rss.xml', '/atom.xml', '/index.xml'];
const FEED_ACCEPT = 'application/rss+xml,application/atom+xml,application/xml,text/xml';

export interface Entry {
  key: string;
  title: string;
  url: string;
  published: number | null;
  kind: 'article' | 'video' | 'podcast';
  content: string | null;
  description?: string | null; // a video's description (YouTube's media:description)
  audio?: Audio | null; // an episode's audio (an RSS enclosure), in any feed
}

/** A podcast episode's audio, and its transcript when its feed names one. */
export interface Audio {
  url: string;
  type: string | null;
  duration: number | null; // seconds (itunes:duration)
  transcript_url: string | null; // podcast:transcript, in a format with times
  transcript_type: string | null;
}

export interface NewSource {
  kind: 'feed' | 'youtube' | 'sitemap' | 'podcast';
  platform: string | null;
  site: string;
  title: string;
  url: string; // the page the source stands for
  fetch_url: string;
}

const quiet = () => new VirtualConsole();

// --- text --------------------------------------------------------------------

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

export function unescapeHtml(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
    if (name[0] === '#') {
      const code = name[1] === 'x' || name[1] === 'X' ? Number.parseInt(name.slice(2), 16) : Number.parseInt(name.slice(1), 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[name.toLowerCase()] ?? whole;
  });
}

/** Plain text from a title that may hold tags or escaped entities. */
export function cleanText(value: string | null | undefined): string {
  return unescapeHtml((value ?? '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

export function siteOf(url: string): string {
  let host = '';
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
  return host.startsWith('www.') ? host.slice(4) : host;
}

/** Seconds since 1970 from an RFC 822 or ISO 8601 date; a date without a zone is UTC. */
export function parseDate(value: string | null | undefined): number | null {
  let text = (value ?? '').trim();
  if (!text) return null;
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(text)) text = `${text.replace(' ', 'T')}Z`;
  const ms = Date.parse(text);
  return Number.isNaN(ms) ? null : Math.floor(ms / 1000);
}

// --- XML -----------------------------------------------------------------------

function parseXml(data: Buffer | string, what: string): Document {
  try {
    return new JSDOM(data, { contentType: 'application/xml', virtualConsole: quiet() }).window.document;
  } catch (error) {
    throw new FetchError(`Not a valid ${what} (${(error as Error).message.replace(/^about:blank:/, 'line ')})`);
  }
}

const localName = (el: Element) => el.localName.toLowerCase();

function child(el: Element, name: string): Element | null {
  for (const c of el.children) if (localName(c) === name) return c;
  return null;
}

function childText(el: Element, ...names: string[]): string {
  for (const name of names) {
    const c = child(el, name);
    if (c && (c.textContent ?? '').trim()) return (c.textContent ?? '').trim();
  }
  return '';
}

function joinUrl(base: string, link: string): string {
  try {
    return new URL(link, base).href;
  } catch {
    return link;
  }
}

// Atom content: xhtml as plain HTML tags, html as it is, text escaped.
function atomContent(entry: Element, html: Document): string | null {
  for (const name of ['content', 'summary']) {
    const c = child(entry, name);
    if (!c) continue;
    if (c.getAttribute('type') === 'xhtml') {
      return [...c.children].map((node) => {
        const copy = html.importNode(node, true) as Element;
        for (const el of [copy, ...copy.querySelectorAll('*')]) {
          for (const attr of [...el.attributes]) if (attr.name === 'xmlns' || attr.name.startsWith('xmlns:')) el.removeAttribute(attr.name);
        }
        return copy.outerHTML;
      }).join('');
    }
    const text = c.textContent ?? '';
    if (text.trim()) {
      const type = c.getAttribute('type') ?? 'text';
      return type === 'text' ? text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') : text;
    }
  }
  return null;
}

// --- podcasts ------------------------------------------------------------------

const AUDIO_EXTENSIONS = /\.(mp3|m4a|aac|ogg|oga|opus|wav|flac|mp4)$/i;

/** Seconds from itunes:duration: 3725, 62:05 or 1:02:05. */
export function parseDuration(value: string): number | null {
  const text = value.trim();
  if (!/^\d+(:\d{1,2}){0,2}(\.\d+)?$/.test(text)) return null;
  const seconds = text.split(':').reduce((total, part) => total * 60 + Number.parseFloat(part), 0);
  return seconds > 0 ? Math.round(seconds) : null;
}

// Transcript formats Feed reads, the best first: all have times.
export const TRANSCRIPT_TYPES = ['application/json', 'text/vtt', 'application/x-subrip', 'application/srt', 'text/srt'];

function transcriptOf(item: Element, baseUrl: string): { url: string; type: string } | null {
  let best: { url: string; type: string; rank: number } | null = null;
  for (const c of item.children) {
    if (localName(c) !== 'transcript' || !c.getAttribute('url')) continue;
    const type = (c.getAttribute('type') ?? '').toLowerCase().split(';')[0].trim();
    const rank = TRANSCRIPT_TYPES.indexOf(type);
    if (rank >= 0 && (!best || rank < best.rank)) best = { url: joinUrl(baseUrl, c.getAttribute('url')!), type, rank };
  }
  return best && { url: best.url, type: best.type };
}

/** The audio of an RSS item: its enclosure of an audio type (or, without a
 * type, of an audio file's name). null for an item without one. */
function rssAudio(item: Element, baseUrl: string): Audio | null {
  for (const c of item.children) {
    if (localName(c) !== 'enclosure') continue;
    const url = (c.getAttribute('url') ?? '').trim();
    const type = (c.getAttribute('type') ?? '').toLowerCase().trim() || null;
    if (!url) continue;
    let name = '';
    try {
      name = new URL(url, baseUrl).pathname;
    } catch {
      continue;
    }
    if (type ? !type.startsWith('audio/') : !AUDIO_EXTENSIONS.test(name)) continue;
    const transcript = transcriptOf(item, baseUrl);
    return {
      url: joinUrl(baseUrl, url),
      type,
      duration: parseDuration(childText(item, 'duration')),
      transcript_url: transcript?.url ?? null,
      transcript_type: transcript?.type ?? null,
    };
  }
  return null;
}

/** Whether a feed is a podcast: most of its items carry audio. */
export function isPodcast(entries: Entry[]): boolean {
  const withAudio = entries.filter((e) => e.audio).length;
  return withAudio > 0 && withAudio * 2 >= entries.length;
}

/** A podcast's entries: those with audio are episodes. */
export function episodes(entries: Entry[]): Entry[] {
  return entries.map((e) => (e.audio && /^https?:\/\//.test(e.audio.url) ? { ...e, kind: 'podcast' as const } : e));
}

/** [title, entries] from RSS 2.0, RSS 1.0 or Atom. */
export function parseFeed(data: Buffer | string, baseUrl: string): [string, Entry[]] {
  const doc = parseXml(data, 'feed');
  const root = doc.documentElement;
  const kind = localName(root);
  const entries: Entry[] = [];
  let title = '';
  if (kind === 'rss' || kind === 'rdf') {
    const channel = child(root, 'channel');
    title = channel ? childText(channel, 'title') : '';
    const holder = kind === 'rss' && channel ? channel : root;
    for (const item of holder.children) {
      if (localName(item) !== 'item') continue;
      const guid = childText(item, 'guid');
      const link = childText(item, 'link') || (guid.startsWith('http') ? guid : '');
      let content: string | null = null;
      for (const c of item.children) {
        if (localName(c) === 'encoded' && (c.textContent ?? '').trim()) content = c.textContent;
      }
      const audio = rssAudio(item, baseUrl);
      entries.push({
        key: guid || link || audio?.url || '',
        title: cleanText(childText(item, 'title')),
        // An episode without a page of its own is found at its audio.
        url: joinUrl(baseUrl, link || audio?.url || ''),
        published: parseDate(childText(item, 'pubdate', 'date')),
        kind: 'article',
        content: content || childText(item, 'description', 'summary') || null,
        audio,
      });
    }
  } else if (kind === 'feed') {
    const html = new JSDOM('', { virtualConsole: quiet() }).window.document;
    title = childText(root, 'title');
    for (const entry of root.children) {
      if (localName(entry) !== 'entry') continue;
      let link = '';
      for (const c of entry.children) {
        if (localName(c) === 'link' && (c.getAttribute('rel') ?? 'alternate') === 'alternate') {
          link = c.getAttribute('href') ?? '';
          break;
        }
      }
      const videoId = childText(entry, 'videoid');
      const url = joinUrl(baseUrl, link);
      if (url.includes('/shorts/')) continue; // YouTube Shorts
      entries.push({
        key: childText(entry, 'id') || link,
        title: cleanText(childText(entry, 'title')),
        url,
        published: parseDate(childText(entry, 'published', 'updated')),
        kind: videoId ? 'video' : 'article',
        content: videoId ? null : atomContent(entry, html),
        description: videoId ? childText(child(entry, 'group') ?? entry, 'description') || null : null,
      });
    }
    if (!title || title === 'Videos' || title === 'Uploads') {
      const author = child(root, 'author');
      if (author) title = childText(author, 'name') || title;
    }
  } else {
    throw new FetchError('Not a feed');
  }
  return [cleanText(title), entries.filter((e) => e.key && /^https?:\/\//.test(e.url))];
}

/** Posts (paths starting with /p/, as beehiiv has them) from a site map. */
export function parseSitemap(data: Buffer | string): Entry[] {
  const root = parseXml(data, 'sitemap').documentElement;
  const entries: Entry[] = [];
  for (const url of root.children) {
    if (localName(url) !== 'url') continue;
    const loc = childText(url, 'loc');
    let path = '';
    try {
      path = new URL(loc).pathname;
    } catch {
      continue;
    }
    if (!path.startsWith('/p/')) continue;
    const slug = path.replace(/\/+$/, '').split('/').pop() ?? '';
    const words = slug.replace(/-/g, ' ').trim();
    const title = words ? words[0].toUpperCase() + words.slice(1).toLowerCase() : loc;
    entries.push({ key: loc, title, url: loc, published: parseDate(childText(url, 'lastmod')), kind: 'article', content: null });
  }
  return entries;
}

export function newest(entries: Entry[]): Entry[] {
  return [...entries].sort((a, b) => (b.published ?? 0) - (a.published ?? 0)).slice(0, MAX_ENTRIES);
}

function looksLikeFeed(contentType: string, data: Buffer): boolean {
  if (/(rss|atom|xml)/i.test(contentType)) return true;
  const start = data.subarray(0, 500).toString('latin1').trimStart().toLowerCase();
  return start.startsWith('<?xml') || start.startsWith('<rss') || start.startsWith('<feed');
}

/** The newsletter platform a page or feed is on, by its traces in it. */
export function platformOf(text: string): string | null {
  if (text.includes('substackcdn.com') || text.includes('substack.com')) return 'substack';
  if (text.includes('beehiiv')) return 'beehiiv';
  return null;
}

// --- page heads ----------------------------------------------------------------

export interface HeadInfo {
  title: string;
  meta: Record<string, string>;
  links: Record<string, string>[];
}

/** Title, meta tags and links from the head of a page. */
export function headInfo(page: string): HeadInfo {
  const end = page.toLowerCase().indexOf('</head>');
  const doc = new JSDOM(page.slice(0, end > 0 ? end : 300_000), { virtualConsole: quiet() }).window.document;
  const meta: Record<string, string> = {};
  for (const el of doc.querySelectorAll('meta')) {
    const key = (el.getAttribute('property') || el.getAttribute('name') || el.getAttribute('itemprop') || '').toLowerCase();
    if (key && !(key in meta)) meta[key] = el.getAttribute('content') ?? '';
  }
  const links = [...doc.querySelectorAll('link')].map((el) => Object.fromEntries([...el.attributes].map((a) => [a.name.toLowerCase(), a.value])));
  return { title: doc.querySelector('title')?.textContent ?? '', meta, links };
}

export function pageTitle(info: HeadInfo): string {
  return cleanText(info.meta['og:title'] || info.title);
}

// --- adding a source -------------------------------------------------------------

/** Works out what to fetch for an address typed in Settings. Throws FetchError. */
export async function resolveSource(address: string): Promise<NewSource> {
  let url = address.trim();
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) url = `https://${url}`;
  let parts: URL;
  try {
    parts = new URL(url);
  } catch {
    throw new FetchError('Enter a web address, such as https://example.com');
  }
  if ((parts.protocol !== 'http:' && parts.protocol !== 'https:') || !parts.hostname) {
    throw new FetchError('Enter a web address, such as https://example.com');
  }
  const host = parts.hostname.toLowerCase();
  if (YOUTUBE_HOSTS.has(host)) return resolveYoutube(url);
  if (SPOTIFY_HOSTS.has(host)) {
    throw new FetchError("Spotify doesn't share podcast feeds. Paste the podcast's RSS address, or its page on Apple Podcasts or its website");
  }
  const appleId = applePodcastId(parts);
  if (appleId) return resolveApplePodcast(appleId, url);

  const page = await fetchUrl(url, MAX_PAGE, { accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' });
  const final = page.url;
  if (looksLikeFeed(page.contentType, page.body)) {
    try {
      const [title, entries] = parseFeed(page.body, final);
      const kind = isPodcast(entries) ? 'podcast' : 'feed';
      return { kind, platform: platformOf(page.body.toString('utf8')), site: siteOf(final), title: title || siteOf(final), url: final, fetch_url: final };
    } catch {
      // an XHTML page, for example
    }
  }

  const text = decodeHtml(page.body, page.contentType);
  const info = headInfo(text);
  const platform = platformOf(text);
  const name = cleanText(info.meta['og:site_name'] || info.title) || siteOf(final);
  const candidates: string[] = [];
  for (const link of info.links) {
    const rel = (link.rel ?? '').toLowerCase().split(/\s+/);
    const type = (link.type ?? '').toLowerCase();
    if (rel.includes('alternate') && (type === 'application/rss+xml' || type === 'application/atom+xml')) candidates.push(joinUrl(final, link.href ?? ''));
  }
  const origin = new URL(final).origin;
  candidates.push(...FEED_PATHS.map((path) => origin + path));
  for (const candidate of new Set(candidates)) {
    let title: string;
    let entries: Entry[];
    let feedUrl: string;
    try {
      const feed = await fetchUrl(candidate, MAX_FEED, { accept: FEED_ACCEPT });
      feedUrl = feed.url;
      [title, entries] = parseFeed(feed.body, feed.url);
    } catch (error) {
      if (error instanceof FetchError) continue;
      throw error;
    }
    if (entries.length) return { kind: isPodcast(entries) ? 'podcast' : 'feed', platform, site: siteOf(final), title: title || name, url: final, fetch_url: feedUrl };
  }

  if (platform === 'beehiiv') {
    try {
      const sitemap = await fetchUrl(`${origin}/sitemap.xml`, MAX_FEED, { accept: 'application/xml,text/xml' });
      if (parseSitemap(sitemap.body).length) return { kind: 'sitemap', platform, site: siteOf(final), title: name, url: final, fetch_url: sitemap.url };
    } catch (error) {
      if (!(error instanceof FetchError)) throw error;
    }
  }
  throw new FetchError(`No feed found at ${final}`);
}

const CHANNEL_ID = 'UC[\\w-]{22}';

export function youtubeChannelId(page: string): string | null {
  for (const link of headInfo(page).links) {
    if ((link.rel ?? '').toLowerCase().split(/\s+/).includes('canonical')) {
      const match = new RegExp(`/channel/(${CHANNEL_ID})`).exec(link.href ?? '');
      if (match) return match[1];
    }
  }
  const match = new RegExp(`"externalId":"(${CHANNEL_ID})`).exec(page);
  return match ? match[1] : null;
}

async function resolveYoutube(url: string): Promise<NewSource> {
  let channelId = new RegExp(`/channel/(${CHANNEL_ID})`).exec(url)?.[1] ?? null;
  if (!channelId) {
    const page = await fetchUrl(url, MAX_PAGE, { accept: 'text/html' });
    channelId = youtubeChannelId(decodeHtml(page.body, page.contentType));
    if (!channelId) throw new FetchError('No YouTube channel found at this address');
  }
  // The channel's uploads without Shorts and live streams; the full feed
  // as a fallback for channels without that list.
  const feeds = [
    `https://www.youtube.com/feeds/videos.xml?playlist_id=UULF${channelId.slice(2)}`,
    `https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`,
  ];
  let lastError: unknown = null;
  for (const feedUrl of feeds) {
    try {
      const feed = await fetchUrl(feedUrl, MAX_FEED, { accept: 'application/atom+xml,application/xml' });
      const [title] = parseFeed(feed.body, feedUrl);
      return { kind: 'youtube', platform: 'youtube', site: 'youtube.com', title: title || 'YouTube channel', url: `https://www.youtube.com/channel/${channelId}`, fetch_url: feedUrl };
    } catch (error) {
      if (!(error instanceof FetchError)) throw error;
      lastError = error;
    }
  }
  throw lastError;
}

// --- podcast directories --------------------------------------------------------

const SPOTIFY_HOSTS = new Set(['open.spotify.com', 'spotify.com', 'www.spotify.com', 'podcasters.spotify.com', 'spotify.link']);

// Tests point this at a stand-in.
export const apple = { lookup: 'https://itunes.apple.com/lookup' };

/** The id of a podcast on Apple Podcasts (podcasts.apple.com/…/id123) or
 * Overcast (overcast.fm/itunes123), which looks podcasts up there; null for
 * any other address. */
export function applePodcastId(url: URL): string | null {
  const host = url.hostname.toLowerCase();
  if (host === 'podcasts.apple.com' || host === 'itunes.apple.com') return /\/id(\d+)(?:\/|$)/.exec(url.pathname)?.[1] ?? null;
  if (host === 'overcast.fm' || host === 'www.overcast.fm') return /^\/itunes(\d+)(?:\/|$)/.exec(url.pathname)?.[1] ?? null;
  return null;
}

/** A podcast on Apple Podcasts, by the feed Apple names for it. */
async function resolveApplePodcast(id: string, page: string): Promise<NewSource> {
  const lookup = new URL(apple.lookup);
  lookup.searchParams.set('id', id);
  lookup.searchParams.set('entity', 'podcast');
  const answer = await fetchUrl(lookup.href, MAX_PAGE, { accept: 'application/json' });
  let feedUrl = '';
  try {
    const results = JSON.parse(answer.body.toString('utf8')).results;
    const found = Array.isArray(results) ? results.find((r: Record<string, unknown>) => typeof r?.feedUrl === 'string') : null;
    feedUrl = found ? String(found.feedUrl) : '';
  } catch {
    throw new FetchError("Apple Podcasts' answer could not be read");
  }
  if (!/^https?:\/\//.test(feedUrl)) throw new FetchError("Apple Podcasts names no feed for this podcast; it may be one only Apple's app plays");
  const feed = await fetchUrl(feedUrl, MAX_FEED, { accept: FEED_ACCEPT });
  const [title, entries] = parseFeed(feed.body, feed.url);
  if (!isPodcast(entries)) throw new FetchError('The feed Apple Podcasts names has no episodes with audio');
  const pageUrl = new URL(page);
  pageUrl.search = '';
  pageUrl.hash = '';
  return { kind: 'podcast', platform: null, site: siteOf(feed.url), title: title || 'Podcast', url: pageUrl.href, fetch_url: feed.url };
}

export async function fetchEntries(source: { kind: string; fetch_url: string }): Promise<Entry[]> {
  const feed = await fetchUrl(source.fetch_url, MAX_FEED, { accept: FEED_ACCEPT });
  if (source.kind === 'sitemap') return newest(parseSitemap(feed.body));
  const entries = newest(parseFeed(feed.body, feed.url)[1]);
  return source.kind === 'podcast' ? episodes(entries) : entries;
}
