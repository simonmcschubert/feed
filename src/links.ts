// Links added by hand: the Add link field and pages shared from a phone
// (GET /share). A YouTube video or an article is fetched at once into the
// built-in source Added: a video with its title, channel, date and
// transcript, an article cleaned up as a sync cleans one. Either is then
// summarized right away, with the default template, also with summaries
// off: the link was asked for.

import { FetchError, decodeHtml, fetchUrl } from './fetch.ts';
import { MAX_PAGE, cleanText, headInfo, pageTitle, parseDate, platformOf, siteOf, type HeadInfo } from './feeds.ts';
import { ValidationError } from './importer.ts';
import type { Store } from './store.ts';
import type { Summarizer } from './summarizer.ts';
import { cleanAndSave, steps } from './sync.ts';
import { videoId, youtube } from './transcripts.ts';

export const MAX_LINK = 4000; // characters of an address
const MAX_OEMBED = 1024 * 1024;

export interface Link {
  url: string; // what is fetched: a video's watch page, or the address as given, without its #fragment
  video: string | null; // a YouTube video's id
  key: string; // the same for every form of the address: youtube:<id>, or the address without tracking parameters
}

export interface Added {
  id: number;
  existing: boolean; // the item was there already, in any source
}

// Parameters that say where a link was shared from, not what it shows.
const TRACKING = /^(utm_\w+|fbclid|gclid|dclid|gbraid|wbraid|msclkid|mc_cid|mc_eid|igshid|_hsenc|_hsmi|ref|ref_src|ref_url|source|si|r|s|triedredirect)$/i;
// Schemes that are no web address, typed without //.
const NOT_WEB = /^(mailto|javascript|data|file|tel|sms|about|blob|vbscript):/i;

/** A link typed or pasted: a YouTube video, or any other http(s) address
 * (an article). An address without a scheme gets https://. Throws
 * ValidationError for anything else. */
export function parseLink(input: string): Link {
  let text = input.trim();
  if (!text) throw new ValidationError('Enter a link');
  if (text.length > MAX_LINK) throw new ValidationError('This link is too long');
  if (NOT_WEB.test(text)) throw new ValidationError('Only web links (http and https) can be added');
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = `https://${text}`;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new ValidationError('Not a web address');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new ValidationError('Only web links (http and https) can be added');
  if (!url.hostname) throw new ValidationError('Not a web address');
  url.hash = '';
  const id = videoId(url.href);
  if (id) return { url: `https://www.youtube.com/watch?v=${id}`, video: id, key: `youtube:${id}` };
  return { url: url.href, video: null, key: linkKey(url.href) };
}

/** An article's address as links are compared: without scheme, www.,
 * trailing slash, #fragment and tracking parameters, the rest sorted. */
export function linkKey(address: string): string {
  const url = new URL(address);
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  const params = [...url.searchParams].filter(([name]) => !TRACKING.test(name))
    .sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0));
  const query = new URLSearchParams(params).toString();
  const path = url.pathname.replace(/\/+$/, '');
  return `${host}${url.port ? `:${url.port}` : ''}${path}${query ? `?${query}` : ''}`;
}

const URL_IN_TEXT = /https?:\/\/[^\s<>"'`]+/gi;
const CLOSING: Record<string, string> = { ')': '(', ']': '[', '}': '{' };

/** The first http(s) address in what was shared: in `url`, else in `text`
 * (Android puts it there, often after the title). Punctuation that ends a
 * sentence is not part of it; a closing bracket only when it closes one in
 * the address. null when there is none. */
export function sharedUrl(...values: (string | null | undefined)[]): string | null {
  for (const value of values) {
    for (const [match] of (value ?? '').matchAll(URL_IN_TEXT)) {
      let found = match;
      for (;;) {
        const last = found.at(-1) ?? '';
        if (last && '.,;:!?'.includes(last)) found = found.slice(0, -1);
        else if (CLOSING[last] && found.split(CLOSING[last]).length < found.split(last).length) found = found.slice(0, -1);
        else break;
      }
      try {
        const url = new URL(found);
        if ((url.protocol === 'http:' || url.protocol === 'https:') && url.hostname) return url.href;
      } catch {
        // not an address after all
      }
    }
  }
  return null;
}

/** The item already in Feed, in any source, with the same address. */
export function existingItem(store: Store, link: Link): number | null {
  if (link.video) return store.itemsAt('video', link.video).find((item) => videoId(item.url) === link.video)?.id ?? null;
  const host = new URL(link.url).hostname.toLowerCase().replace(/^www\./, '');
  return store.itemsAt('article', host).find((item) => {
    try {
      return linkKey(item.url) === link.key;
    } catch {
      return false;
    }
  })?.id ?? null;
}

// --- videos ------------------------------------------------------------------

export interface VideoInfo {
  title: string;
  channel: string;
  published: number | null;
}

/** A JSON string's value in a page's script, as "name":"value". */
function jsonValue(page: string, name: string): string {
  const match = new RegExp(`"${name}":"((?:[^"\\\\]|\\\\.)*)"`).exec(page);
  if (!match) return '';
  try {
    return JSON.parse(`"${match[1]}"`);
  } catch {
    return '';
  }
}

/** The content of a <meta itemprop=…> or <link itemprop=…> in a page. */
function itemprop(page: string, tag: string, names: string[]): string {
  for (const name of names) {
    for (const [element] of page.matchAll(new RegExp(`<${tag}\\b[^>]*\\bitemprop=["']${name}["'][^>]*>`, 'gi'))) {
      const content = /\bcontent=["']([^"']*)["']/i.exec(element)?.[1];
      if (content) return content;
    }
  }
  return '';
}

/** What a video's watch page says: its date, and title and channel when
 * YouTube's oEmbed answer has none. */
export function watchPageInfo(page: string): VideoInfo {
  const head = headInfo(page);
  const title = pageTitle(head).replace(/\s*-\s*YouTube$/, '');
  const channel = cleanText(jsonValue(page, 'ownerChannelName') || itemprop(page, 'link', ['name']));
  const date = itemprop(page, 'meta', ['datePublished', 'uploadDate']) || jsonValue(page, 'publishDate') || jsonValue(page, 'uploadDate');
  return { title, channel, published: parseDate(date) };
}

/** A video's title, channel and date, from YouTube's oEmbed answer and its
 * watch page. Throws FetchError for a video YouTube does not show. */
export async function videoInfo(id: string): Promise<VideoInfo> {
  const watch = `https://www.youtube.com/watch?v=${id}`;
  const oembed = new URL(youtube.oembed);
  oembed.searchParams.set('url', watch);
  oembed.searchParams.set('format', 'json');
  const pageUrl = new URL(youtube.watch);
  pageUrl.searchParams.set('v', id);
  const [embed, page] = await Promise.allSettled([
    fetchUrl(oembed.href, MAX_OEMBED, { accept: 'application/json' }),
    fetchUrl(pageUrl.href, MAX_PAGE, { accept: 'text/html' }),
  ]);
  for (const answer of [embed, page]) {
    if (answer.status === 'rejected' && !(answer.reason instanceof FetchError)) throw answer.reason;
  }
  let info: VideoInfo = { title: '', channel: '', published: null };
  if (page.status === 'fulfilled') info = watchPageInfo(decodeHtml(page.value.body, page.value.contentType));
  if (embed.status === 'fulfilled') {
    try {
      const answer = JSON.parse(embed.value.body.toString('utf8'));
      info.title = cleanText(answer.title) || info.title;
      info.channel = cleanText(answer.author_name) || info.channel;
    } catch {
      // the watch page's title and channel, if it has them
    }
  }
  if (!info.title) {
    if (page.status === 'rejected') throw page.reason;
    const why = embed.status === 'rejected' ? ` (${embed.reason.message})` : '';
    throw new FetchError(`YouTube shows no video ${id}: it may be private or removed${why}`);
  }
  return { ...info, channel: info.channel || 'YouTube' };
}

// --- articles ----------------------------------------------------------------

const DATE_META = ['article:published_time', 'og:article:published_time', 'datepublished', 'date', 'dc.date', 'dcterms.date',
  'publish-date', 'parsely-pub-date', 'sailthru.date'];

/** When an article was published, from its page: meta tags, else its
 * JSON-LD. */
export function articleDate(head: HeadInfo, page: string): number | null {
  for (const key of DATE_META) {
    const date = parseDate(head.meta[key]);
    if (date) return date;
  }
  return parseDate(/"datePublished"\s*:\s*"([^"]+)"/.exec(page)?.[1]);
}

const PAGE_TYPES = new Set(['text/html', 'application/xhtml+xml']);

// --- adding ------------------------------------------------------------------

/** Adds links, one per address at a time: the same link added twice at
 * once is added once. */
export class Links {
  private adding = new Map<string, Promise<Added>>();
  readonly store: Store;
  readonly summarizer: Summarizer;
  readonly log: (line: string) => void;

  constructor(store: Store, summarizer: Summarizer, log: (line: string) => void = () => {}) {
    this.store = store;
    this.summarizer = summarizer;
    this.log = log;
  }

  /** Adds a link, or finds the item that has it. Throws ValidationError
   * for anything but a web address, FetchError when it cannot be added
   * (unreachable, not public, no article text, no such video). */
  add(input: string): Promise<Added> {
    const link = parseLink(input);
    const running = this.adding.get(link.key);
    if (running) return running.then(({ id }) => ({ id, existing: true }));
    const work = this.addNew(link).finally(() => this.adding.delete(link.key));
    this.adding.set(link.key, work);
    return work;
  }

  private async addNew(link: Link): Promise<Added> {
    const found = existingItem(this.store, link);
    if (found !== null) return this.existing(found);
    return link.video ? this.addVideo(link) : this.addArticle(link);
  }

  /** An item that was there: asked for again, it gets a summary when it
   * has none. */
  private existing(id: number): Added {
    const item = this.store.item(id);
    if (item && !item.summary && item.summary_state !== 'waiting') {
      const asked = item.kind === 'video' ? this.store.askSummary(id, null) : this.store.askArticleSummary(id, null);
      if (asked) this.summarizer.wake();
    }
    return { id, existing: true };
  }

  private async addVideo(link: Link): Promise<Added> {
    const info = await videoInfo(link.video!);
    const found = existingItem(this.store, link); // added meanwhile, by a sync
    if (found !== null) return this.existing(found);
    const id = this.store.addLink({
      key: link.key, kind: 'video', title: info.title, url: link.url, published: info.published,
      source_name: info.channel, site: 'youtube.com', platform: 'youtube', raw: null,
    });
    // As a sync fetches it; without captions, the syncs of the next two
    // days try again. With its transcript, its summary is asked for.
    try {
      this.store.transcriptFetched(id, await steps.fetchTranscript(link.url));
    } catch (error) {
      if (!(error instanceof FetchError)) throw error;
      this.store.transcriptFailed(id, error.message);
    }
    this.summarizer.wake();
    this.log(`link: added video ${id} (${link.url})`);
    return { id, existing: false };
  }

  private async addArticle(link: Link): Promise<Added> {
    const page = await fetchUrl(link.url, MAX_PAGE, { accept: 'text/html,application/xhtml+xml' });
    const final = parseLink(page.url); // after redirects
    if (final.video) {
      const found = existingItem(this.store, final);
      return found !== null ? this.existing(found) : this.addVideo(final);
    }
    const found = existingItem(this.store, final);
    if (found !== null) return this.existing(found);
    const type = page.contentType.split(';')[0].trim().toLowerCase();
    if (type && !PAGE_TYPES.has(type)) throw new FetchError(`Not a web page (${type}): ${page.url}`);
    const html = decodeHtml(page.body, page.contentType);
    const head = headInfo(html);
    const id = this.store.addLink({
      key: final.key, kind: 'article', title: pageTitle(head) || page.url, url: page.url, published: articleDate(head, html),
      source_name: cleanText(head.meta['og:site_name']) || siteOf(page.url), site: siteOf(page.url), platform: platformOf(html), raw: html,
    });
    // Cleaned up and saved with its images, as a sync does it.
    const [pending] = this.store.pending(id);
    if (pending) await cleanAndSave(this.store, pending);
    const item = this.store.item(id);
    if (item?.state !== 'ready') {
      this.store.removeItem(id);
      throw new FetchError(`${(item?.error as string | null) || 'The article could not be saved'}: ${page.url}`);
    }
    this.store.askArticleSummary(id, null);
    this.summarizer.wake();
    this.log(`link: added article ${id} (${page.url})`);
    return { id, existing: false };
  }
}
