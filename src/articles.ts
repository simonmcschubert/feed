// Saving articles: the downloaded page or feed entry is cleaned up with
// app/clean.mjs (the same rules the tests check) in a jsdom window, then its
// images are downloaded, so the reader shows only local copies.

import { JSDOM, VirtualConsole } from 'jsdom';
import { cleanArticle } from '../app/clean.mjs';
import { FetchError, fetchUrl } from './fetch.ts';
import { unescapeHtml } from './feeds.ts';
import { mapLimit } from './limit.ts';

export const MAX_IMAGE = 8 * 1024 * 1024;
export const MAX_IMAGES = 60;
const WORKERS = 6;

export const IMAGE_TYPES: Record<string, string> = {
  jpg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
};

/** File extension from an image's first bytes; null for anything else (SVG
 * included, as it can hold scripts). */
export function imageType(data: Buffer): string | null {
  if (data.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'jpg';
  if (data.subarray(0, 8).equals(Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'))) return 'png';
  const start = data.subarray(0, 6).toString('latin1');
  if (start === 'GIF87a' || start === 'GIF89a') return 'gif';
  if (data.subarray(0, 4).toString('latin1') === 'RIFF' && data.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  if (data.subarray(4, 8).toString('latin1') === 'ftyp' && ['avif', 'avis'].includes(data.subarray(8, 12).toString('latin1'))) return 'avif';
  return null;
}

const SCRIPTS_AND_STYLES = /<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>|\sstyle=("[^"]*"|'[^']*')/gi;

/** Takes out scripts, style sheets and style attributes before the page is
 * parsed: the cleanup drops them anyway, and jsdom need not read them. */
export function stripPage(page: string): string {
  return page.replace(SCRIPTS_AND_STYLES, '');
}

export interface Pending {
  id: number;
  title: string;
  url: string;
  site: string;
  platform: string | null;
  page: boolean;
}

/** The reader's HTML and what was removed, from a page or a feed entry. */
export function clean(raw: string, item: Pending): { html: string; removed: Record<string, number> } {
  const dom = new JSDOM(stripPage(raw), { virtualConsole: new VirtualConsole() });
  try {
    return cleanArticle(dom.window.document, {
      url: item.url,
      site: item.site,
      platform: item.platform ?? '',
      page: item.page,
      title: item.title,
    });
  } finally {
    dom.window.close();
  }
}

const IMG_TAG = /<img\b[^>]*>/gi;
const ATTR = /\b(src|alt)="([^"]*)"/gi;

function attributes(tag: string): Record<string, string> {
  const found: Record<string, string> = {};
  for (const [, name, value] of tag.matchAll(ATTR)) found[name.toLowerCase()] = value;
  return found;
}

/** Downloads the images an article shows and points it at the copies:
 * returns the article and the images to save. Images that cannot be
 * downloaded are left out, so nothing loads from outside. */
export async function downloadImages(itemId: number, content: string): Promise<{ html: string; images: Map<string, Buffer> }> {
  const tags = [...content.matchAll(IMG_TAG)].map((m) => m[0]).slice(0, MAX_IMAGES);
  const downloaded = await mapLimit(tags, WORKERS, async (tag, number) => {
    const src = unescapeHtml(attributes(tag).src ?? '');
    try {
      const { body } = await fetchUrl(src, MAX_IMAGE, { accept: 'image/avif,image/webp,image/png,image/jpeg,image/gif;q=0.9' });
      const extension = imageType(body);
      return extension ? { name: `${number}.${extension}`, body } : null;
    } catch (error) {
      if (error instanceof FetchError) return null;
      throw error;
    }
  });
  const saved = new Map<string, { name: string; body: Buffer }>();
  tags.forEach((tag, index) => {
    const image = downloaded[index];
    if (image && !saved.has(tag)) saved.set(tag, image);
  });
  const id = Math.trunc(itemId);
  const html = content.replace(IMG_TAG, (tag) => {
    const image = saved.get(tag);
    if (!image) return '';
    return `<img src="/img/${id}/${image.name}" alt="${attributes(tag).alt ?? ''}" loading="lazy">`;
  });
  return { html, images: new Map([...saved.values()].map((image) => [image.name, image.body])) };
}
