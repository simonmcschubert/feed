// Import from omarchy-feed (laptop/export-omarchy-feed posts it): sources
// not there yet, templates by name, and the settings that still exist.
// Running it again changes nothing.

import { FetchError } from './fetch.ts';
import { resolveSource, type NewSource } from './feeds.ts';
import { mapLimit } from './limit.ts';
import { READER_STYLES, TEMPLATES, type Store } from './store.ts';
import { sync, type Syncer } from './sync.ts';

export class ValidationError extends Error {}

export interface ImportResult {
  sources: { added: number; skipped: number; failed: { url: string; error: string }[] };
  templates: { added: number; replaced: number; skipped: number };
  settings: { changed: string[]; ignored: string[] };
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** A template's name and prompt as given, trimmed; throws ValidationError. */
export function templateFields(body: Record<string, unknown>): { name: string; prompt: string } {
  const { name, prompt } = body;
  if (typeof name !== 'string' || !name.trim() || name.length > 100) throw new ValidationError('Give the template a name, up to 100 characters');
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 20_000) throw new ValidationError('Write what the summary is to say, up to 20,000 characters');
  return { name: name.trim(), prompt: prompt.trim() };
}

export async function importData(store: Store, syncer: Syncer, body: Record<string, unknown>, resolve = resolveSource): Promise<ImportResult> {
  const sources = body.sources ?? [];
  const templates = body.templates ?? [];
  const settings = body.settings ?? {};
  if (!Array.isArray(sources) || !sources.every((s) => isObject(s) && typeof s.url === 'string' && s.url.trim() && (s.fetchUrl === undefined || typeof s.fetchUrl === 'string'))) {
    throw new ValidationError('sources is a list of {url, fetchUrl, title}');
  }
  if (!Array.isArray(templates) || !templates.every(isObject)) throw new ValidationError('templates is a list of {name, prompt}');
  if (!isObject(settings)) throw new ValidationError('settings is an object');
  const fields = templates.map((t) => templateFields(t));

  const result: ImportResult = {
    sources: { added: 0, skipped: 0, failed: [] },
    templates: { added: 0, replaced: 0, skipped: 0 },
    settings: { changed: [], ignored: [] },
  };

  // A template of the same name stays, unless it is a built-in one nobody
  // changed in Feed: then it takes the prompt from omarchy-feed.
  const stock = new Map(TEMPLATES);
  for (const { name, prompt } of fields) {
    const there = store.templates().find((t) => t.name === name);
    if (!there) {
      store.addTemplate(name, prompt);
      result.templates.added++;
    } else if (there.prompt !== prompt && stock.get(name) === there.prompt) {
      store.changeTemplate(there.id, name, prompt);
      result.templates.replaced++;
    } else {
      result.templates.skipped++;
    }
  }

  for (const [key, value] of Object.entries(settings)) {
    if (key === 'readerStyle' && typeof value === 'string' && (READER_STYLES as readonly string[]).includes(value)) {
      store.setReaderStyle(value);
    } else if (key === 'summaries' && typeof value === 'boolean') {
      store.setSummaries(value);
    } else if (key === 'summaryTemplate' && typeof value === 'string' && store.templates().some((t) => t.name === value)) {
      store.setDefaultTemplate(store.templates().find((t) => t.name === value)!.id);
    } else {
      result.settings.ignored.push(key);
      continue;
    }
    result.settings.changed.push(key);
  }

  // Sources: those already there by their address are skipped without
  // asking the web; the others are looked up as when added in Settings.
  // A source whose page no longer names its feed is looked up by the feed
  // address omarchy-feed used.
  const wanted = new Map((sources as { url: string; fetchUrl?: string }[]).map((s) => [s.url.trim(), s.fetchUrl?.trim() || null]));
  const fresh = [...wanted].filter(([url, fetchUrl]) => {
    if (store.sourceAt(url) || (fetchUrl && store.sourceAt(fetchUrl))) {
      result.sources.skipped++;
      return false;
    }
    return true;
  });
  const resolved = await mapLimit(fresh, 4, async ([url, fetchUrl]): Promise<NewSource | null> => {
    try {
      return await resolve(url);
    } catch (error) {
      if (!(error instanceof FetchError)) throw error;
      if (fetchUrl && fetchUrl !== url) {
        try {
          return await resolve(fetchUrl);
        } catch (again) {
          if (!(again instanceof FetchError)) throw again;
        }
      }
      result.sources.failed.push({ url, error: error.message });
      return null;
    }
  });
  const added: number[] = [];
  await syncer.lock.run(async () => {
    for (const source of resolved) {
      if (!source) continue;
      if (store.query('SELECT 1 FROM sources WHERE fetch_url = ?', [source.fetch_url]).length) {
        result.sources.skipped++;
        continue;
      }
      added.push(store.addSource(source));
    }
    // Each starts with its newest items, as a source added in Settings.
    if (added.length) await sync(store, added);
  });
  result.sources.added = added.length;
  return result;
}
