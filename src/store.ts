// The SQLite file and the images of saved articles. Node runs one thing at
// a time, so the synchronous DatabaseSync needs no lock; a sync and a source
// being removed are kept apart by the sync lock (sync.ts).

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';
import { FetchError } from './fetch.ts';
import { cleanText, type Entry, type NewSource } from './feeds.ts';
import type { Transcript } from './transcripts.ts';

export const FIRST_SYNC_ITEMS = 3; // a new source starts with this many unread items
export const KEEP_READ_DAYS = 30; // read items are deleted this long after being marked read
export const MAX_ATTEMPTS = 3; // downloads of a page, or summaries of a video, before giving up
export const FULL_TEXT_CHARS = 1000; // feed content at least this long is used as the article
export const MAX_TRANSCRIPTS = 30; // transcripts fetched per sync, newest videos first
export const TRANSCRIPT_DAYS = 2; // captions can come hours after the upload: tried this long
export const SUMMARY_DAYS = 7; // unread videos and episodes in Following added this recently get one by themselves

// Discover (discover.ts): sources are Following (every item shown) or
// Discover (a pool, of which the best of each day are shown).
export const TIERS = ['following', 'discover'] as const;
export type Tier = (typeof TIERS)[number];
export const DISCOVER_DAYS = 7; // Discover items not touched are deleted this long after they came
export const DAY_PICKS = 9; // the day's list: this many by score, then a wildcard
export const WILDCARD_MIN = 30; // the wildcard scored at least this
export const DESCRIPTION_CHARS = 1500; // kept of a feed's description, to score an item before its text is there

// How the reader sets articles (Settings > Reader); style.css has the rules.
export const READER_STYLES = ['editorial', 'modern', 'book', 'system'] as const;
export const DEFAULT_READER_STYLE = 'editorial';

// Tests move time forward.
export const clock = { now: (): number => Math.floor(Date.now() / 1000) };

// Each entry upgrades the schema by one version (PRAGMA user_version); later
// versions add to the end, so a database of any age catches up.
export const MIGRATIONS = [
  `
CREATE TABLE sources (
  id INTEGER PRIMARY KEY AUTOINCREMENT,  -- never reused: a stale page must not remove a newer source
  kind TEXT NOT NULL,          -- feed | youtube | sitemap
  platform TEXT,               -- substack | beehiiv | youtube | NULL
  site TEXT NOT NULL,          -- host without www., picks the cleanup rules
  title TEXT NOT NULL,
  url TEXT NOT NULL,           -- the page the source stands for
  fetch_url TEXT NOT NULL UNIQUE,
  added_at INTEGER NOT NULL,
  synced_at INTEGER,
  error TEXT
);
CREATE TABLE items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,  -- never reused: image addresses contain it
  source_id INTEGER NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  kind TEXT NOT NULL,          -- article | video
  state TEXT NOT NULL,         -- seen | video | fetch | clean | ready | failed
  title TEXT NOT NULL,
  url TEXT NOT NULL,
  published INTEGER,
  added_at INTEGER NOT NULL,
  read_at INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  raw TEXT,                    -- downloaded HTML waiting for cleanup
  raw_is_page INTEGER,         -- 1 web page, 0 feed content
  content TEXT,                -- cleaned HTML with local images
  removed TEXT,                -- JSON: what the cleanup took out
  error TEXT,
  UNIQUE (source_id, key)
);
CREATE INDEX items_state ON items(state);
CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE videos (
  item_id INTEGER PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
  transcript TEXT,             -- JSON: {language, auto, paragraphs: [[seconds, text]]}
  transcript_error TEXT,       -- why there is none (yet)
  first_failed INTEGER,        -- the first try without one; given up TRANSCRIPT_DAYS later
  summary TEXT,                -- Markdown, from Claude Code
  summary_template TEXT,       -- the name of the template it followed
  summary_error TEXT,
  tries INTEGER NOT NULL DEFAULT 0,  -- failed summaries since the last one made or asked for
  asked_at INTEGER,            -- asked for in the reader (ns): made first, with template_id
  template_id INTEGER          -- the template asked for; NULL: the default one
);
CREATE TABLE templates (
  id INTEGER PRIMARY KEY AUTOINCREMENT, -- never the id of one removed, as the default may be
  name TEXT NOT NULL,
  prompt TEXT NOT NULL         -- what the summary is to say
);
`,
  `
ALTER TABLE sources ADD COLUMN auto_save INTEGER NOT NULL DEFAULT 0;  -- Settings > Sources: its new items are saved
CREATE TABLE reactions (
  item_id INTEGER PRIMARY KEY, -- no reference: kept when the item and its source are deleted
  item_key TEXT NOT NULL,
  source_id INTEGER NOT NULL,
  source_title TEXT NOT NULL,
  title TEXT NOT NULL,
  url TEXT NOT NULL,
  kind TEXT NOT NULL,          -- article | video
  reaction TEXT,               -- like | dislike | NULL
  saved INTEGER NOT NULL DEFAULT 0,  -- Save pressed
  note TEXT,                   -- written when saving
  knowledge_path TEXT,         -- the file in the knowledge repo, once saved
  reacted_at INTEGER NOT NULL,
  snapshot TEXT NOT NULL       -- the start of the summary or the text, for when the item is gone
);
CREATE TABLE saves (
  item_id INTEGER PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
  state TEXT NOT NULL,         -- waiting | saving | saved | failed
  auto INTEGER NOT NULL,       -- 1: by the source's Auto-save
  note TEXT,
  error TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,  -- failed tries since Save was pressed
  asked_at INTEGER NOT NULL,
  saved_on TEXT,               -- YYYY-MM-DD, fixed at the first try
  topic TEXT,                  -- picked by Claude at the first try
  tags TEXT,                   -- JSON list
  path TEXT                    -- in the knowledge repo, fixed at the first try
);
CREATE TABLE article_summaries (
  item_id INTEGER PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
  summary TEXT NOT NULL,       -- Markdown, from Claude Code
  template TEXT NOT NULL
);
`,
  `
-- Links added by hand (links.ts) go to the built-in source Added (kind
-- added), which is never synced and cannot be removed.
INSERT INTO sources (kind, platform, site, title, url, fetch_url, added_at)
  VALUES ('added', NULL, '', 'Added', '', 'feed:added', CAST(strftime('%s', 'now') AS INTEGER));
ALTER TABLE items ADD COLUMN source_name TEXT;  -- an added link's channel or site, shown as its source
ALTER TABLE items ADD COLUMN site TEXT;         -- an added article's host without www., picks the cleanup rules
ALTER TABLE items ADD COLUMN platform TEXT;     -- an added article's platform: substack | beehiiv | NULL
CREATE TABLE article_asks (
  item_id INTEGER PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
  asked_at INTEGER NOT NULL,   -- as videos.asked_at: summaries asked for are made first, the last asked first
  template_id INTEGER,         -- NULL: the default template
  tries INTEGER NOT NULL DEFAULT 0,  -- failed summaries since it was asked for
  error TEXT
);
`,
  `
-- Discover (discover.ts): sources in two tiers, Discover items scored by
-- Claude against the interest profile, the profile and Claude's suggestions
-- for it, and the day's list of picks.
ALTER TABLE sources ADD COLUMN tier TEXT NOT NULL DEFAULT 'following';  -- following | discover
ALTER TABLE items ADD COLUMN description TEXT;  -- the feed's description, cut: scored on before the text is there
ALTER TABLE items ADD COLUMN opened_at INTEGER; -- first opened in the reader
ALTER TABLE items ADD COLUMN score INTEGER;     -- Discover: 0-100, how much the profile wants it (Claude)
ALTER TABLE items ADD COLUMN reason TEXT;       -- Discover: why, in one line
ALTER TABLE items ADD COLUMN fits_profile INTEGER;  -- Discover: 1 within the profile's interests, 0 outside them
ALTER TABLE items ADD COLUMN scored_at INTEGER;
ALTER TABLE items ADD COLUMN score_tries INTEGER NOT NULL DEFAULT 0;  -- answers that left it out
CREATE TABLE profile (
  id INTEGER PRIMARY KEY CHECK (id = 1),  -- there is one; its revision is the setting profile_revision
  text TEXT NOT NULL,          -- Markdown, plain words: what more of, what less
  updated_at INTEGER NOT NULL
);
CREATE TABLE profile_suggestions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,          -- draft (asked for) | update (from reactions)
  text TEXT NOT NULL,          -- the whole profile suggested
  reason TEXT NOT NULL,        -- one line
  base TEXT,                   -- the profile Claude was given; NULL: none
  base_revision INTEGER NOT NULL,  -- profile_revision then, also with none (0 before any profile)
  created_at INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending',  -- pending | accepted | dismissed | replaced (by a newer one)
  decided_at INTEGER
);
CREATE TABLE discover_picks (
  item_id INTEGER PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,  -- in one day's list at most
  day TEXT NOT NULL,           -- YYYY-MM-DD, in the server's time zone
  rank INTEGER NOT NULL,       -- 1 to 9 by score, the wildcard after them
  wildcard INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX discover_picks_day ON discover_picks(day);
-- The days whose list was made: kept when the items in it are gone (a
-- source removed), so a day never gets a second list.
CREATE TABLE discover_days (
  day TEXT PRIMARY KEY,        -- YYYY-MM-DD
  made_at INTEGER NOT NULL
);
-- Each change of a reaction takes the next number of the setting
-- reaction_revision, so a suggestion knows which reactions it was given,
-- also of those in the same second. The ones before count in the order
-- they came.
ALTER TABLE reactions ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;
UPDATE reactions SET revision = r.n FROM (SELECT item_id, ROW_NUMBER() OVER (ORDER BY reacted_at, item_id) AS n FROM reactions) AS r
  WHERE r.item_id = reactions.item_id;
INSERT INTO settings (key, value) SELECT 'reaction_revision', CAST(COUNT(*) AS TEXT) FROM reactions;
`,
  `
-- Podcasts: a source of kind podcast is a feed whose items carry audio. Its
-- episodes are items of kind podcast in the state video, as videos are: no
-- article; the transcript and summary in videos. The transcript comes from
-- the podcast's own (podcast:transcript) or from Whisper on this server
-- (transcriber.ts).
CREATE TABLE episodes (
  item_id INTEGER PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
  audio_url TEXT NOT NULL,     -- the enclosure, played in the reader and transcribed
  audio_type TEXT,
  duration INTEGER,            -- seconds, as the feed says (itunes:duration)
  transcript_url TEXT,         -- the podcast's own transcript, tried once before Whisper
  transcript_type TEXT,
  notes TEXT,                  -- the show notes, whole, as plain text
  transcribe_tries INTEGER NOT NULL DEFAULT 0,  -- failed transcriptions since it was last asked for
  transcribe_error TEXT
);
-- Summaries are no longer switched on: new videos and episodes in Following
-- always get one.
DELETE FROM settings WHERE key = 'summaries';
`,
];

export const ADDED = 'added'; // the kind of the built-in source of links added by hand

export const SNAPSHOT_CHARS = 500; // kept of an item's summary or text with a reaction

// The templates Feed starts with, the first the default; Settings > Summaries
// changes them.
export const TEMPLATES: [string, string][] = [
  [
    'Briefing',
    'Summarize the video so it can be understood without watching it: its distinctive perspectives, ' +
      'how the speakers reason, and their examples. Keep it short and easy to scan.\n\n' +
      'Write these sections, each a heading over a list of two to five points:\n\n' +
      '- Executive summary: the key points.\n' +
      '- Key consequences: what follows from what the video says.\n' +
      '- Key assumptions: what its conclusions rest on.\n' +
      '- Outside perspective: the video set in relation to the wider picture: what it leaves out, ' +
      'where its evidence is thin, other views, and commercial interests behind it.\n' +
      '- Relevance to Germany: the points of the executive summary, updated with what is relevant to ' +
      'or different for a private person living in Germany, born between 1985 and 1995.\n\n' +
      'Start each point with its gist in bold, then explain it in one or two short sentences. Where a ' +
      'point comes from one part of the video, end it with the time that part begins, as in [4:05].\n\n' +
      'Show how the speakers arrive at their conclusions: their assumptions, disagreements and ' +
      'qualifications, and claims they revise later. Promotional introductions and teaser clips repeat ' +
      'the video; they are not further evidence. Leave out advertisements unless a commercial interest ' +
      'affects the discussion. Say so where a passage seems to be missing, where it is unclear who is ' +
      'speaking, or where a transcription error could change the meaning.\n\n' +
      'Write in the language of the video.',
  ],
  [
    'Key points',
    'Start with two or three sentences on what the video is about and what it concludes.\n\n' +
      'Then list the key points in the order they come up: the claims, arguments, numbers and ' +
      'recommendations that matter. Start each with the time it begins, as in "- [4:05] …".\n\n' +
      'Leave out sponsor segments, requests to like and subscribe, and channel news.\n\n' +
      'Write in English.',
  ],
  [
    'Worth watching?',
    'Say in a short paragraph who the video is for and whether it is worth watching in full, ' +
      'or whether reading about it is enough.\n\n' +
      'Then list what only watching gives: demonstrations, visuals, or parts that depend on how ' +
      'they are told. Start each with the time it begins. If there is nothing like that, say so ' +
      'in one sentence.\n\n' +
      'Write in English.',
  ],
];

export interface Source {
  id: number;
  kind: string;
  platform: string | null;
  site: string;
  title: string;
  url: string;
  fetch_url: string;
  added_at: number;
  synced_at: number | null;
  error: string | null;
  auto_save: number;
  tier: Tier;
}

/** A Discover item to score, with what Claude is given about it. */
export interface ScoreItem {
  id: number;
  kind: string;
  title: string;
  source: string;
  published: number | null;
  content: string | null; // a cleaned article
  transcript: Transcript | null;
  description: string | null;
}

export interface Profile {
  text: string;
  updated_at: number;
  revision: number; // one more with each change, also a removal
}

export interface Suggestion {
  id: number;
  kind: 'draft' | 'update';
  text: string;
  reason: string;
  base: string | null;
  base_revision: number; // the profile's revision when Claude was given it
  created_at: number;
}

/** A reaction as the profile learns from it. */
export interface KeptReaction {
  title: string;
  source_title: string;
  kind: string;
  reaction: Reaction | null;
  saved: number;
  snapshot: string;
  reacted_at: number;
  revision: number; // of its last change
}

// Counters in settings (Store.bump).
const PROFILE_REVISION = 'profile_revision';
const REACTION_REVISION = 'reaction_revision';

export type Reaction = 'like' | 'dislike';
export const REACTIONS: readonly Reaction[] = ['like', 'dislike'];

/** What saving an item needs (saver.ts). */
export interface SaveJob {
  id: number;
  kind: string;
  state: string; // the item's
  title: string;
  url: string;
  published: number | null;
  added_at: number;
  source: string;
  content: string | null; // a cleaned article
  transcript: Transcript | null;
  transcript_error: string | null;
  first_failed: number | null;
  transcribe_tries: number | null; // an episode's (null: not an episode)
  transcribe_error: string | null;
  summary: string | null;
  summary_template: string | null;
  summary_state: string | null; // a video's: waiting | ready | failed | NULL
  summary_error: string | null;
  save_state: string;
  auto: number;
  note: string | null;
  attempts: number;
  asked_at: number;
  saved_on: string | null;
  topic: string | null;
  tags: string[] | null;
  path: string | null;
}

/** The start of a text without its markup, for a reaction's snapshot. */
export function snapshotOf(text: string | null | undefined): string {
  return Array.from(cleanText(text)).slice(0, SNAPSHOT_CHARS).join('');
}

export interface Template {
  id: number;
  name: string;
  prompt: string;
}

export interface VideoToSummarize {
  id: number;
  item_kind?: string; // video | podcast
  title: string;
  published: number | null;
  channel: string;
  transcript: Transcript;
  asked_at: number | null;
  template_id: number | null;
}

/** An article whose summary was asked for (a link added by hand). */
export interface AskedArticle {
  id: number;
  title: string;
  published: number | null;
  source: string;
  content: string; // the cleaned article
  asked_at: number;
  template_id: number | null;
}

export type SummaryJob = (VideoToSummarize & { kind: 'video' }) | (AskedArticle & { kind: 'article' });

/** A link added by hand, as the Added source keeps it. */
export interface NewLink {
  key: string; // the same for every form of its address (links.ts)
  kind: 'article' | 'video';
  title: string;
  url: string;
  published: number | null;
  source_name: string; // the channel, or the site's name
  site: string | null;
  platform: string | null;
  raw: string | null; // an article's page, waiting for cleanup
}

type Row = Record<string, unknown>;
type Params = Record<string, SQLInputValue> | SQLInputValue[];

export class Store {
  readonly dir: string;
  readonly images: string;
  private db: DatabaseSync;

  constructor(dataDir: string) {
    this.dir = path.resolve(dataDir);
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(this.dir, 0o700);
    this.images = path.join(this.dir, 'images');
    fs.mkdirSync(this.images, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path.join(this.dir, 'feed.db'));
    this.db.exec('PRAGMA journal_mode=WAL');
    this.db.exec('PRAGMA foreign_keys=ON');
    this.db.exec('PRAGMA busy_timeout=5000');
    this.migrate();
    // A save stopped with the server is tried again, not counted.
    this.run("UPDATE saves SET state = 'waiting' WHERE state = 'saving'");
    // Once: the templates removed later do not come back.
    if (this.setting('templates') === null) {
      const added = TEMPLATES.map(([name, prompt]) => this.addTemplate(name, prompt));
      this.setDefaultTemplate(added[0]);
      this.setSetting('templates', 'added');
    }
  }

  private migrate(): void {
    const version = Number((this.db.prepare('PRAGMA user_version').get() as Row).user_version);
    for (let next = version; next < MIGRATIONS.length; next++) {
      this.transaction(() => {
        this.db.exec(MIGRATIONS[next]);
        this.db.exec(`PRAGMA user_version = ${next + 1}`);
      });
    }
  }

  close(): void {
    if (this.db.isOpen) this.db.close();
  }

  transaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  query<T = Row>(sql: string, params: Params = []): T[] {
    const statement = this.db.prepare(sql);
    const rows = Array.isArray(params) ? statement.all(...params) : statement.all(params);
    // Plain objects: SQLite's rows have no prototype.
    return rows.map((row) => ({ ...row }) as T);
  }

  run(sql: string, params: Params = []): { changes: number; lastInsertRowid: number } {
    const statement = this.db.prepare(sql);
    const result = Array.isArray(params) ? statement.run(...params) : statement.run(params);
    return { changes: Number(result.changes), lastInsertRowid: Number(result.lastInsertRowid) };
  }

  // --- settings

  setting(key: string): string | null {
    const rows = this.query<{ value: string }>('SELECT value FROM settings WHERE key = ?', [key]);
    return rows.length ? rows[0].value : null;
  }

  setSetting(key: string, value: string): void {
    this.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', [key, value]);
  }

  /** The next number of a counter kept in settings: 1, 2, 3, never one
   * twice, also across restarts. */
  private bump(key: string): number {
    return Number(this.query<{ value: string }>(
      "INSERT INTO settings (key, value) VALUES (?, '1') ON CONFLICT (key) DO UPDATE SET value = CAST(value AS INTEGER) + 1 RETURNING value",
      [key],
    )[0].value);
  }

  readerStyle(): string {
    const style = this.setting('reader_style');
    return style && (READER_STYLES as readonly string[]).includes(style) ? style : DEFAULT_READER_STYLE;
  }

  setReaderStyle(style: string): void {
    this.setSetting('reader_style', style);
  }

  // --- templates: what a summary is to say. Summaries made by themselves
  // follow the default one; the reader can ask for any.

  templates(): Template[] {
    return this.query<Template>('SELECT id, name, prompt FROM templates ORDER BY name COLLATE NOCASE, id');
  }

  template(id: number): Template | null {
    return this.query<Template>('SELECT id, name, prompt FROM templates WHERE id = ?', [id])[0] ?? null;
  }

  /** The one chosen in Settings, or the first when that was removed; null
   * without templates. */
  defaultTemplate(): Template | null {
    const chosen = this.setting('summary_template');
    const found = chosen && /^\d+$/.test(chosen) ? this.template(Number(chosen)) : null;
    return found ?? this.templates()[0] ?? null;
  }

  setDefaultTemplate(id: number): void {
    this.setSetting('summary_template', String(id));
  }

  addTemplate(name: string, prompt: string): number {
    return this.run('INSERT INTO templates (name, prompt) VALUES (?, ?)', [name, prompt]).lastInsertRowid;
  }

  changeTemplate(id: number, name: string, prompt: string): boolean {
    return this.run('UPDATE templates SET name = ?, prompt = ? WHERE id = ?', [name, prompt, id]).changes > 0;
  }

  removeTemplate(id: number): boolean {
    return this.run('DELETE FROM templates WHERE id = ?', [id]).changes > 0;
  }

  // --- sources

  source(id: number): Source | null {
    return this.query<Source>('SELECT * FROM sources WHERE id = ?', [id])[0] ?? null;
  }

  /** The sources by name, the built-in Added last. */
  sources(): Source[] {
    return this.query<Source>(`SELECT * FROM sources ORDER BY kind = '${ADDED}', title COLLATE NOCASE`);
  }

  /** The built-in source of links added by hand. */
  addedSource(): Source {
    const found = this.query<Source>(`SELECT * FROM sources WHERE kind = '${ADDED}' ORDER BY id LIMIT 1`)[0];
    if (!found) throw new Error('The built-in source Added is missing');
    return found;
  }

  /** The source with this page or feed address, if there is one. */
  sourceAt(url: string): Source | null {
    return this.query<Source>('SELECT * FROM sources WHERE url = ? OR fetch_url = ? LIMIT 1', [url, url])[0] ?? null;
  }

  addSource(source: NewSource, tier: Tier = 'following'): number {
    if (this.query('SELECT id FROM sources WHERE fetch_url = ?', [source.fetch_url]).length) {
      throw new FetchError(`${source.title} is already a source`);
    }
    return this.run(
      'INSERT INTO sources (kind, platform, site, title, url, fetch_url, added_at, tier) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [source.kind, source.platform, source.site, source.title, source.url, source.fetch_url, clock.now(), tier],
    ).lastInsertRowid;
  }

  /** Moves a source to Following or Discover; the built-in Added stays in
   * Following. False for no such source. */
  setTier(id: number, tier: Tier): boolean {
    return this.run(`UPDATE sources SET tier = ? WHERE id = ? AND kind != '${ADDED}'`, [tier, id]).changes > 0;
  }

  deleteSource(id: number): void {
    const ids = this.query<{ id: number }>('SELECT id FROM items WHERE source_id = ?', [id]).map((r) => r.id);
    this.run('DELETE FROM sources WHERE id = ?', [id]);
    for (const itemId of ids) this.removeImages(itemId);
  }

  syncFailed(id: number, error: string): void {
    this.run('UPDATE sources SET error = ? WHERE id = ?', [error, id]);
  }

  /** Stores the entries of a source's sync not seen before and marks the
   * source synced; returns how many show up as new. A source's first sync
   * shows only its newest FIRST_SYNC_ITEMS; the others are kept as seen, so
   * they never show up later. */
  addEntries(sourceId: number, entries: Entry[]): number {
    if (!this.source(sourceId)) return 0; // removed meanwhile
    return this.transaction(() => {
      let added = 0;
      const first = !this.query('SELECT 1 FROM items WHERE source_id = ? LIMIT 1', [sourceId]).length;
      const autoSave = this.source(sourceId)!.auto_save === 1;
      entries.forEach((entry, index) => {
        if (this.query('SELECT 1 FROM items WHERE source_id = ? AND key = ?', [sourceId, entry.key]).length) return;
        let state: string;
        let raw: string | null = null;
        let rawIsPage: number | null = null;
        if (first && index >= FIRST_SYNC_ITEMS) state = 'seen';
        else if (entry.kind === 'video' || entry.kind === 'podcast') state = 'video';
        else if (entry.content && cleanText(entry.content).length >= FULL_TEXT_CHARS) [state, raw, rawIsPage] = ['clean', entry.content, 0];
        else state = 'fetch';
        // What the feed says about an item whose text comes later (a
        // video's description, an article's teaser): Discover scores on it
        // when the text does not come.
        const described = state === 'video' || state === 'fetch' ? cleanText(entry.description ?? entry.content) : '';
        const description = described ? Array.from(described).slice(0, DESCRIPTION_CHARS).join('') : null;
        const { lastInsertRowid: id } = this.run(
          'INSERT INTO items (source_id, key, kind, state, title, url, published, added_at, raw, raw_is_page, description) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          [sourceId, entry.key, entry.kind, state, entry.title || entry.url, entry.url, entry.published, clock.now(), raw, rawIsPage, description],
        );
        if (entry.kind === 'podcast' && entry.audio) {
          const a = entry.audio;
          this.run(
            'INSERT INTO episodes (item_id, audio_url, audio_type, duration, transcript_url, transcript_type, notes) VALUES (?, ?, ?, ?, ?, ?, ?)',
            [id, a.url, a.type, a.duration, a.transcript_url, a.transcript_type, described || null],
          );
        }
        if (state === 'seen') return;
        added++;
        // Auto-save: each new item, once it has its summary (saver.ts).
        if (autoSave) this.run("INSERT INTO saves (item_id, state, auto, asked_at) VALUES (?, 'waiting', 1, ?)", [id, clock.now()]);
      });
      this.run('UPDATE sources SET synced_at = ?, error = NULL WHERE id = ?', [clock.now(), sourceId]);
      return added;
    });
  }

  // --- items: an entry is stored as seen (never shown), video (a video or
  // a podcast episode), or as an article that goes fetch -> clean -> ready;
  // fetch and clean may end in failed. Read items go back to seen after
  // KEEP_READ_DAYS, so they never return.

  // New in Following: unread, added in the last SUMMARY_DAYS, not from a
  // Discover source (those are summarized when opened or saved). Such videos
  // and episodes get a summary by themselves. Over items i, with waiting().
  static NEW_IN_FOLLOWING =
    "(i.read_at IS NULL AND i.added_at > :since AND i.source_id NOT IN (SELECT id FROM sources WHERE tier = 'discover'))";
  // A video or an episode waits for a summary when it has a transcript and
  // has not failed MAX_ATTEMPTS times since: when the reader asked for one,
  // or when it is new in Following and has none. Over items i and videos v.
  static WAITING =
    '(v.transcript IS NOT NULL AND v.tries < :tries AND (v.asked_at IS NOT NULL' +
    ` OR (v.summary IS NULL AND ${Store.NEW_IN_FOLLOWING})))`;
  // A podcast episode without a transcript needs one when a summary is
  // asked for, or it is new in Following. Over items i and videos v.
  static WANTS_TRANSCRIPT =
    `(i.kind = 'podcast' AND v.transcript IS NULL AND (v.asked_at IS NOT NULL OR ${Store.NEW_IN_FOLLOWING}))`;
  // An episode Whisper is to transcribe (transcriber.ts): one that needs a
  // transcript, has not failed MAX_ATTEMPTS times since it was last asked
  // for, and has no transcript of its own, or that one failed. Over items i,
  // videos v and episodes e.
  static TO_TRANSCRIBE =
    `(i.state = 'video' AND e.item_id IS NOT NULL AND ${Store.WANTS_TRANSCRIPT} AND e.transcribe_tries < :tries` +
    ' AND (e.transcript_url IS NULL OR v.first_failed IS NOT NULL))';
  // Where an item's summary is: waiting, ready, failed, or NULL (none). An
  // episode without a transcript: waiting while it needs one, failed when
  // Whisper failed. A video's or an episode's, over videos v; an article's
  // (asked for when it was added, or made to save it), over article_asks k
  // and article_summaries a.
  static SUMMARY_STATE =
    "CASE WHEN i.kind = 'podcast' AND e.item_id IS NOT NULL AND v.transcript IS NULL THEN" +
    ` CASE WHEN e.transcribe_tries >= :tries THEN 'failed' WHEN ${Store.WANTS_TRANSCRIPT} THEN 'waiting' END` +
    ` WHEN v.item_id IS NOT NULL THEN CASE WHEN ${Store.WAITING} THEN 'waiting'` +
    " WHEN v.tries >= :tries THEN 'failed' WHEN v.summary IS NOT NULL THEN 'ready' END" +
    " WHEN k.item_id IS NOT NULL THEN CASE WHEN k.tries < :tries THEN 'waiting' ELSE 'failed' END" +
    " WHEN a.item_id IS NOT NULL THEN 'ready' END AS summary_state";
  static SUMMARY_JOINS =
    ' LEFT JOIN videos v ON v.item_id = i.id LEFT JOIN article_summaries a ON a.item_id = i.id LEFT JOIN article_asks k ON k.item_id = i.id' +
    ' LEFT JOIN episodes e ON e.item_id = i.id';

  private waiting(): Record<string, SQLInputValue> {
    return { tries: MAX_ATTEMPTS, since: clock.now() - SUMMARY_DAYS * 86400 };
  }

  // An item's reaction and save, over reactions r and saves s.
  static REACTION_FIELDS =
    'r.reaction, s.state AS save_state, s.error AS save_error, s.attempts AS save_attempts,' +
    ' s.auto AS save_auto, s.topic AS save_topic, s.path AS save_path';
  static REACTION_JOINS = ' LEFT JOIN saves s ON s.item_id = i.id LEFT JOIN reactions r ON r.item_id = i.id';

  // An item as a list shows it, over items i and sources so.
  static LIST_FIELDS =
    'i.id, i.source_id, i.kind, i.state, i.title, i.url, i.published, i.added_at, i.read_at, i.error, i.source_name, i.opened_at, e.duration,' +
    ' v.transcript IS NOT NULL AS transcribed,' +
    ` ${Store.SUMMARY_STATE}, ${Store.REACTION_FIELDS}`;

  /** The items of Following (the Following sources and Added), newest
   * first: by the date they were published, links added by hand by when
   * they were added. Discover items are in the day's lists (picks()). */
  items(): Row[] {
    return this.query(
      `SELECT ${Store.LIST_FIELDS} FROM items i JOIN sources so ON so.id = i.source_id` +
        `${Store.SUMMARY_JOINS}${Store.REACTION_JOINS} WHERE i.state != 'seen' AND so.tier = 'following'` +
        ` ORDER BY CASE WHEN so.kind = '${ADDED}' THEN i.added_at ELSE COALESCE(i.published, i.added_at) END DESC, i.id DESC`,
      this.waiting(),
    );
  }

  /** An item with its article, or a video with its transcript and summary;
   * an article added by hand or saved to knowledge has a summary too. */
  item(id: number): Row | null {
    const rows = this.query(
      'SELECT i.id, i.source_id, i.kind, i.state, i.title, i.url, i.published, i.added_at, i.read_at, i.source_name,' +
        ' i.error, i.content, i.removed, i.opened_at, i.score, i.reason, (SELECT tier FROM sources WHERE id = i.source_id) AS tier,' +
        ' v.transcript, v.transcript_error, v.first_failed, e.audio_url, e.audio_type, e.duration, e.transcribe_error, e.notes,' +
        ' COALESCE(v.summary, a.summary) AS summary, COALESCE(v.summary_template, a.template) AS summary_template,' +
        ` COALESCE(v.summary_error, k.error) AS summary_error, ${Store.SUMMARY_STATE}, ${Store.REACTION_FIELDS}, s.note AS save_note` +
        ` FROM items i${Store.SUMMARY_JOINS}${Store.REACTION_JOINS} WHERE i.id = :id AND i.state != 'seen'`,
      { ...this.waiting(), id },
    );
    if (!rows.length) return null;
    const item = rows[0];
    item.transcript = item.transcript ? JSON.parse(item.transcript as string) : null;
    item.removed = item.removed ? JSON.parse(item.removed as string) : null;
    return item;
  }

  /** Articles whose page is to be downloaded, with their source's kind. */
  pagesToFetch(): { id: number; url: string; source_kind: string }[] {
    return this.query(
      "SELECT i.id, i.url, s.kind AS source_kind FROM items i JOIN sources s ON s.id = i.source_id WHERE i.state = 'fetch' AND i.attempts < ?",
      [MAX_ATTEMPTS],
    );
  }

  /** Keeps a downloaded page for cleanup. `url` is the address after
   * redirects: the cleanup resolves relative links and images against it. */
  pageFetched(id: number, url: string, page: string, title: string | null = null): void {
    this.run(
      "UPDATE items SET state = 'clean', raw = ?, raw_is_page = 1, error = NULL, url = ?," +
        " title = COALESCE(NULLIF(?, ''), title) WHERE id = ? AND state = 'fetch'",
      [page, url, title, id],
    );
  }

  /** Counts a failed download; after MAX_ATTEMPTS the article failed. */
  pageFailed(id: number, error: string): void {
    this.run(
      'UPDATE items SET attempts = attempts + 1, error = ?,' +
        " state = CASE WHEN attempts + 1 >= ? THEN 'failed' ELSE state END WHERE id = ? AND state = 'fetch'",
      [error, MAX_ATTEMPTS, id],
    );
  }

  /** Articles waiting for cleanup (or the one with this id), with what the
   * cleanup needs to know: the site and platform pick its rules. */
  pending(id: number | null = null): { id: number; title: string; url: string; site: string; platform: string | null; page: boolean }[] {
    const rows = this.query<{ id: number; title: string; url: string; site: string; platform: string | null; raw_is_page: number }>(
      'SELECT i.id, i.title, i.url, i.raw_is_page, COALESCE(i.site, s.site) AS site, COALESCE(i.platform, s.platform) AS platform' +
        " FROM items i JOIN sources s ON s.id = i.source_id WHERE i.state = 'clean' AND (? IS NULL OR i.id = ?) ORDER BY i.id",
      [id, id],
    );
    return rows.map(({ raw_is_page, ...rest }) => ({ ...rest, page: Boolean(raw_is_page) }));
  }

  /** The HTML of an article waiting for cleanup; null for any other. */
  raw(id: number): string | null {
    const rows = this.query<{ raw: string }>("SELECT raw FROM items WHERE id = ? AND state = 'clean'", [id]);
    return rows.length ? rows[0].raw : null;
  }

  /** Saves a cleaned article with its images (name -> bytes). False when it
   * is no longer waiting for cleanup, as when its source was removed
   * meanwhile; then nothing is saved. */
  saveArticle(id: number, content: string, removed: Record<string, number>, images: Map<string, Buffer>): boolean {
    if (this.raw(id) === null) return false;
    this.removeImages(id);
    if (images.size) {
      const folder = path.join(this.images, String(Math.trunc(id)));
      fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
      for (const [name, data] of images) fs.writeFileSync(path.join(folder, name), data, { mode: 0o600 });
    }
    this.run("UPDATE items SET state = 'ready', raw = NULL, content = ?, removed = ?, error = NULL WHERE id = ?", [content, JSON.stringify(removed), id]);
    return true;
  }

  /** Marks an article waiting for cleanup failed; false for any other. */
  cleanupFailed(id: number, error: string): boolean {
    return this.run("UPDATE items SET state = 'failed', raw = NULL, error = ? WHERE id = ? AND state = 'clean'", [error, id]).changes > 0;
  }

  /** Marks items read now, or unread. Items already read keep their time. */
  markRead(ids: number[], read: boolean): void {
    const stamp = clock.now();
    this.transaction(() => {
      for (const id of ids) {
        if (read) this.run("UPDATE items SET read_at = ? WHERE id = ? AND read_at IS NULL AND state != 'seen'", [stamp, id]);
        else this.run("UPDATE items SET read_at = NULL WHERE id = ? AND state != 'seen'", [id]);
      }
    });
  }

  // --- videos: the transcript comes during a sync, the summary afterwards
  // from Claude Code (summarizer.ts).

  /** Videos without a transcript, and episodes whose podcast has its own,
   * newest first. Each sync tries a video again for TRANSCRIPT_DAYS, as
   * YouTube adds captions after the upload; an episode's own transcript is
   * tried once, then Whisper makes one (transcriber.ts). */
  transcriptsToFetch(): { id: number; kind: string; url: string; transcript_url: string | null; transcript_type: string | null }[] {
    return this.query(
      'SELECT i.id, i.kind, i.url, e.transcript_url, e.transcript_type FROM items i LEFT JOIN videos v ON v.item_id = i.id' +
        ' LEFT JOIN episodes e ON e.item_id = i.id' +
        " WHERE i.state = 'video' AND v.transcript IS NULL" +
        " AND ((i.kind = 'video' AND (v.first_failed IS NULL OR v.first_failed > ?))" +
        "   OR (i.kind = 'podcast' AND e.transcript_url IS NOT NULL AND v.first_failed IS NULL))" +
        ' ORDER BY COALESCE(i.published, i.added_at) DESC, i.id DESC LIMIT ?',
      [clock.now() - TRANSCRIPT_DAYS * 86400, MAX_TRANSCRIPTS],
    );
  }

  /** Keeps a video's transcript. A video added by hand then gets its
   * summary as one asked for in the reader: right away, also with summaries
   * off. */
  transcriptFetched(id: number, transcript: Transcript): void {
    this.transaction(() => {
      this.run(
        "INSERT INTO videos (item_id, transcript) SELECT id, ? FROM items WHERE id = ? AND state = 'video'" +
          ' ON CONFLICT (item_id) DO UPDATE SET transcript = excluded.transcript, transcript_error = NULL',
        [JSON.stringify(transcript), id],
      );
      this.run(
        'UPDATE videos SET asked_at = ?, template_id = NULL, tries = 0, summary_error = NULL' +
          ' WHERE item_id = ? AND summary IS NULL AND asked_at IS NULL' +
          ` AND item_id IN (SELECT i.id FROM items i JOIN sources s ON s.id = i.source_id WHERE s.kind = '${ADDED}')`,
        [askStamp(), id],
      );
    });
  }

  /** Keeps why a video has no transcript. A try that does not count (YouTube
   * refusing this network) does not start its TRANSCRIPT_DAYS. */
  transcriptFailed(id: number, error: string, counts = true): void {
    this.run(
      "INSERT INTO videos (item_id, transcript_error, first_failed) SELECT id, ?, ? FROM items WHERE id = ? AND state = 'video'" +
        ' ON CONFLICT (item_id) DO UPDATE SET transcript_error = excluded.transcript_error,' +
        ' first_failed = COALESCE(videos.first_failed, excluded.first_failed) WHERE videos.transcript IS NULL',
      [error, counts ? clock.now() : null, id],
    );
  }

  // --- episodes: Whisper transcribes those without a transcript of their
  // own, one at a time (transcriber.ts); the summary follows as a video's.

  /** The episode to transcribe next, but those in `skip` (failed in this
   * round): asked for first, the last asked first, then the newest. */
  nextTranscription(skip: number[] = []): { id: number; title: string; audio_url: string; duration: number | null; asked_at: number | null } | null {
    const ids = skip.filter((id) => Number.isInteger(id));
    return this.query<{ id: number; title: string; audio_url: string; duration: number | null; asked_at: number | null }>(
      'SELECT i.id, i.title, e.audio_url, e.duration, v.asked_at FROM items i JOIN episodes e ON e.item_id = i.id' +
        ` LEFT JOIN videos v ON v.item_id = i.id WHERE ${Store.TO_TRANSCRIBE}${ids.length ? ` AND i.id NOT IN (${ids.join(', ')})` : ''}` +
        ' ORDER BY v.asked_at IS NULL, v.asked_at DESC, COALESCE(i.published, i.added_at) DESC, i.id DESC LIMIT 1',
      this.waiting(),
    )[0] ?? null;
  }

  waitingTranscriptions(): number {
    return Number(this.query<{ n: number }>(
      'SELECT COUNT(*) AS n FROM items i JOIN episodes e ON e.item_id = i.id LEFT JOIN videos v ON v.item_id = i.id' +
        ` WHERE ${Store.TO_TRANSCRIBE}`,
      this.waiting(),
    )[0].n);
  }

  /** Keeps the transcript Whisper made, unless the episode has one by now. */
  transcribed(id: number, transcript: Transcript): void {
    this.transaction(() => {
      this.run(
        "INSERT INTO videos (item_id, transcript) SELECT id, ? FROM items WHERE id = ? AND state = 'video'" +
          ' ON CONFLICT (item_id) DO UPDATE SET transcript = excluded.transcript, transcript_error = NULL WHERE videos.transcript IS NULL',
        [JSON.stringify(transcript), id],
      );
      this.run('UPDATE episodes SET transcribe_error = NULL WHERE item_id = ?', [id]);
    });
  }

  /** Counts a failed transcription; after MAX_ATTEMPTS the episode waits
   * no more, until it is asked for again. `final`: no use trying again. */
  transcriptionFailed(id: number, error: string, final = false): void {
    this.run(
      'UPDATE episodes SET transcribe_error = ?, transcribe_tries = CASE WHEN ? THEN MAX(transcribe_tries, ?) ELSE transcribe_tries + 1 END WHERE item_id = ?',
      [error, final ? 1 : 0, MAX_ATTEMPTS, id],
    );
  }

  /** Asks for an episode's summary (template null: the default) when it has
   * no transcript yet: Whisper transcribes it first, also after it failed.
   * False for anything else. */
  askTranscript(id: number, templateId: number | null): boolean {
    return this.transaction(() => {
      const asked = this.run(
        'INSERT INTO videos (item_id, asked_at, template_id) SELECT i.id, ?, ? FROM items i JOIN episodes e ON e.item_id = i.id' +
          " WHERE i.id = ? AND i.state = 'video' AND i.kind = 'podcast'" +
          ' ON CONFLICT (item_id) DO UPDATE SET asked_at = excluded.asked_at, template_id = excluded.template_id, tries = 0, summary_error = NULL' +
          ' WHERE videos.transcript IS NULL',
        [askStamp(), templateId, id],
      ).changes > 0;
      if (asked) this.run('UPDATE episodes SET transcribe_tries = 0, transcribe_error = NULL WHERE item_id = ?', [id]);
      return asked;
    });
  }

  /** The item to summarize next, with what the summary needs: those asked
   * for (in the reader, or by adding a link) first, the last asked first,
   * then the newest videos. */
  nextSummary(): SummaryJob | null {
    const videos = this.query<Omit<VideoToSummarize, 'transcript'> & { transcript: string }>(
      'SELECT i.id, i.kind AS item_kind, i.title, i.published, COALESCE(i.source_name, s.title) AS channel, v.transcript, v.asked_at, v.template_id' +
        ' FROM items i JOIN videos v ON v.item_id = i.id JOIN sources s ON s.id = i.source_id' +
        ` WHERE i.state = 'video' AND ${Store.WAITING}` +
        ' ORDER BY v.asked_at IS NULL, v.asked_at DESC, COALESCE(i.published, i.added_at) DESC, i.id DESC LIMIT 1',
      this.waiting(),
    );
    const articles = this.query<AskedArticle>(
      'SELECT i.id, i.title, i.published, COALESCE(i.source_name, s.title) AS source, i.content, k.asked_at, k.template_id' +
        ' FROM article_asks k JOIN items i ON i.id = k.item_id JOIN sources s ON s.id = i.source_id' +
        " WHERE i.state = 'ready' AND i.content IS NOT NULL AND k.tries < ? AND i.id NOT IN (SELECT item_id FROM saves WHERE state = 'saving')" +
        ' ORDER BY k.asked_at DESC, i.id DESC LIMIT 1',
      [MAX_ATTEMPTS],
    );
    const [video] = videos;
    const [article] = articles;
    if (article && (!video || video.asked_at === null || article.asked_at > video.asked_at)) return { ...article, kind: 'article' };
    return video ? { ...video, transcript: JSON.parse(video.transcript), kind: 'video' } : null;
  }

  waitingSummaries(): number {
    const videos = `SELECT COUNT(*) AS n FROM items i JOIN videos v ON v.item_id = i.id WHERE i.state = 'video' AND ${Store.WAITING}`;
    const articles = "SELECT COUNT(*) AS n FROM article_asks k JOIN items i ON i.id = k.item_id WHERE i.state = 'ready' AND k.tries < ?" +
      " AND i.id NOT IN (SELECT item_id FROM saves WHERE state = 'saving')";
    return Number(this.query<{ n: number }>(videos, this.waiting())[0].n) + Number(this.query<{ n: number }>(articles, [MAX_ATTEMPTS])[0].n);
  }

  /** Asks for a summary that follows a template (null: the default). False
   * for a video without a transcript, or anything else. */
  askSummary(id: number, templateId: number | null): boolean {
    return this.run(
      'UPDATE videos SET asked_at = ?, template_id = ?, tries = 0, summary_error = NULL' +
        " WHERE item_id = ? AND transcript IS NOT NULL AND item_id IN (SELECT id FROM items WHERE state = 'video')",
      [askStamp(), templateId, id],
    ).changes > 0;
  }

  /** Asks for a video's summary (the default template), unless one is
   * asked for already: that ask and its template stay. Without a transcript,
   * it is made once the transcript comes. A link added again. */
  askSummaryUnlessAsked(id: number): boolean {
    return this.run(
      "INSERT INTO videos (item_id, asked_at) SELECT id, ? FROM items WHERE id = ? AND state = 'video'" +
        ' ON CONFLICT (item_id) DO UPDATE SET asked_at = excluded.asked_at, template_id = NULL, tries = 0, summary_error = NULL' +
        ' WHERE videos.asked_at IS NULL AND videos.summary IS NULL',
      [askStamp(), id],
    ).changes > 0;
  }

  /** Saves a summary made for an ask from the reader at `askedAt` (or by
   * itself, null). An ask that came while it was made stays, but one for the
   * default template while one was made by itself with the template that is
   * still the default. */
  summaryMade(id: number, askedAt: number | null, summary: string, template: Template): void {
    const templateName = template.name;
    const isDefault = this.isDefault(template) ? 1 : 0;
    const answered = '(asked_at IS :asked OR (:asked IS NULL AND template_id IS NULL AND :isDefault))';
    this.run(
      'UPDATE videos SET summary = :summary, summary_template = :template, summary_error = NULL, tries = 0,' +
        ` template_id = CASE WHEN ${answered} THEN NULL ELSE template_id END,` +
        ` asked_at = CASE WHEN ${answered} THEN NULL ELSE asked_at END WHERE item_id = :id`,
      { summary, template: templateName, asked: askedAt, isDefault, id },
    );
  }

  /** Counts a failed summary; after MAX_ATTEMPTS the video waits no more,
   * and the ask from the reader is over. Not counted when it was asked for
   * again in the meantime. */
  summaryFailed(id: number, askedAt: number | null, error: string): void {
    this.run(
      'UPDATE videos SET summary_error = ?, tries = tries + 1,' +
        ' asked_at = CASE WHEN tries + 1 >= ? THEN NULL ELSE asked_at END WHERE item_id = ? AND asked_at IS ?',
      [error, MAX_ATTEMPTS, id, askedAt],
    );
  }

  // --- articles' summaries: asked for when a link is added (links.ts), made
  // by the summarizer as videos' are; Save makes one when there is none
  // (saver.ts).

  /** Asks for an article's summary (template null: the default), made once
   * it is saved here: also for one still being downloaded or cleaned up.
   * False for anything else. */
  askArticleSummary(id: number, templateId: number | null): boolean {
    return this.run(
      "INSERT INTO article_asks (item_id, asked_at, template_id) SELECT id, ?, ? FROM items WHERE id = ? AND kind = 'article' AND state IN ('fetch', 'clean', 'ready')" +
        ' ON CONFLICT (item_id) DO UPDATE SET asked_at = excluded.asked_at, template_id = excluded.template_id, tries = 0, error = NULL',
      [askStamp(), templateId, id],
    ).changes > 0;
  }

  /** Saves the summary made for the ask at `askedAt`; an ask that came
   * while it was made stays. */
  articleSummaryAnswered(id: number, askedAt: number, summary: string, template: string): void {
    this.transaction(() => {
      this.articleSummaryMade(id, summary, template);
      this.run('DELETE FROM article_asks WHERE item_id = ? AND asked_at = ?', [id, askedAt]);
    });
  }

  /** Counts a failed summary of an article; after MAX_ATTEMPTS it waits no
   * more. Not counted when it was asked for again in the meantime. */
  articleSummaryFailed(id: number, askedAt: number, error: string): void {
    this.run('UPDATE article_asks SET error = ?, tries = tries + 1 WHERE item_id = ? AND asked_at = ?', [error, id, askedAt]);
  }

  // --- reactions and saves: 👍 and 👎 are kept in reactions, with what is
  // needed to learn from them after the item is deleted. Save keeps the item
  // in the knowledge repo (saver.ts) and counts as 👍.

  setAutoSave(sourceId: number, on: boolean): boolean {
    return this.run('UPDATE sources SET auto_save = ? WHERE id = ?', [on ? 1 : 0, sourceId]).changes > 0;
  }

  /** An item as a reaction keeps it; null when there is no such item. */
  private reactionItem(id: number) {
    const rows = this.query<{
      id: number; key: string; source_id: number; source_title: string; title: string; url: string; kind: string;
      content: string | null; summary: string | null; transcript: string | null;
    }>(
      'SELECT i.id, i.key, i.source_id, COALESCE(i.source_name, so.title) AS source_title, i.title, i.url, i.kind, i.content,' +
        ' COALESCE(v.summary, a.summary) AS summary, v.transcript FROM items i JOIN sources so ON so.id = i.source_id' +
        ' LEFT JOIN videos v ON v.item_id = i.id LEFT JOIN article_summaries a ON a.item_id = i.id' +
        " WHERE i.id = ? AND i.state != 'seen'",
      [id],
    );
    if (!rows.length) return null;
    const item = rows[0];
    const spoken = item.transcript ? (JSON.parse(item.transcript) as Transcript).paragraphs.map(([, text]) => text).join(' ') : null;
    return { ...item, snapshot: snapshotOf(item.summary ?? item.content ?? spoken ?? '') };
  }

  private keepReaction(item: NonNullable<ReturnType<Store['reactionItem']>>, reaction: Reaction | null, saved: boolean, note: string | null): void {
    this.run(
      'INSERT INTO reactions (item_id, item_key, source_id, source_title, title, url, kind, reaction, saved, note, reacted_at, snapshot, revision)' +
        ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (item_id) DO UPDATE SET reaction = excluded.reaction,' +
        ' saved = MAX(saved, excluded.saved), note = COALESCE(excluded.note, note), reacted_at = excluded.reacted_at,' +
        ' snapshot = excluded.snapshot, title = excluded.title, url = excluded.url, source_title = excluded.source_title, revision = excluded.revision',
      [item.id, item.key, item.source_id, item.source_title, item.title, item.url, item.kind, reaction, saved ? 1 : 0, note, clock.now(), item.snapshot,
        this.bump(REACTION_REVISION)],
    );
  }

  /** 👍, 👎, or neither (null). False for no such item. */
  setReaction(id: number, reaction: Reaction | null): boolean {
    return this.transaction(() => {
      const item = this.reactionItem(id);
      if (!item) return false;
      if (reaction) {
        this.keepReaction(item, reaction, false, null);
      } else if (this.query('SELECT 1 FROM reactions WHERE item_id = ?', [id]).length) {
        this.run('UPDATE reactions SET reaction = NULL, reacted_at = ?, revision = ? WHERE item_id = ?', [clock.now(), this.bump(REACTION_REVISION), id]);
        this.run('DELETE FROM reactions WHERE item_id = ? AND reaction IS NULL AND saved = 0', [id]);
      }
      return true;
    });
  }

  /** Save pressed: the item is saved to knowledge with the note, and gets 👍.
   * Returns the save's state: waiting when asked now (again after a failure),
   * saving or saved when it already is; null for no such item. */
  askSave(id: number, note: string | null): string | null {
    return this.transaction(() => {
      const item = this.reactionItem(id);
      if (!item) return null;
      const before = this.query<{ state: string }>('SELECT state FROM saves WHERE item_id = ?', [id])[0]?.state;
      const asked = before !== 'saved' && before !== 'saving';
      if (asked) {
        this.run(
          "INSERT INTO saves (item_id, state, auto, note, asked_at) VALUES (?, 'waiting', 0, ?, ?) ON CONFLICT (item_id) DO UPDATE" +
            " SET state = 'waiting', auto = 0, note = excluded.note, error = NULL, attempts = 0, asked_at = excluded.asked_at",
          [id, note, clock.now()],
        );
      }
      this.keepReaction(item, 'like', true, asked ? note : null);
      return asked ? 'waiting' : before;
    });
  }

  /** The saves to try now, the first asked first: those waiting, and (after
   * a sync) those failed fewer than MAX_ATTEMPTS times. */
  savesToDo(retryFailed = true): number[] {
    return this.query<{ item_id: number }>(
      "SELECT item_id FROM saves WHERE state = 'waiting' OR (? AND state = 'failed' AND attempts < ?) ORDER BY asked_at, item_id",
      [retryFailed ? 1 : 0, MAX_ATTEMPTS],
    ).map((r) => r.item_id);
  }

  waitingSaves(): number {
    return this.savesToDo(true).length;
  }

  /** Everything saving an item needs; null when it is no longer to be saved. */
  saveJob(id: number): SaveJob | null {
    const rows = this.query<Record<string, unknown>>(
      'SELECT i.id, i.kind, i.state, i.title, i.url, i.published, i.added_at, COALESCE(i.source_name, so.title) AS source, i.content,' +
        ' v.transcript, v.transcript_error, v.first_failed, e.transcribe_tries, e.transcribe_error, COALESCE(v.summary, a.summary) AS summary,' +
        ` COALESCE(v.summary_template, a.template) AS summary_template, ${Store.SUMMARY_STATE}, COALESCE(v.summary_error, k.error) AS summary_error,` +
        ' s.state AS save_state, s.auto, s.note, s.attempts, s.asked_at, s.saved_on, s.topic, s.tags, s.path' +
        ` FROM saves s JOIN items i ON i.id = s.item_id JOIN sources so ON so.id = i.source_id${Store.SUMMARY_JOINS}` +
        " WHERE s.item_id = :id AND i.state != 'seen'",
      { ...this.waiting(), id },
    );
    if (!rows.length) return null;
    const row = rows[0];
    return {
      ...row,
      transcript: row.transcript ? JSON.parse(row.transcript as string) : null,
      tags: row.tags ? JSON.parse(row.tags as string) : null,
    } as SaveJob;
  }

  saveStarted(id: number): void {
    this.run("UPDATE saves SET state = 'saving' WHERE item_id = ?", [id]);
  }

  /** Keeps what a save fixed at its first try, so a later try writes the
   * same file. */
  saveFixed(id: number, fields: { saved_on?: string; topic?: string; tags?: string[]; path?: string }): void {
    for (const [key, value] of Object.entries(fields)) {
      if (!['saved_on', 'topic', 'tags', 'path'].includes(key)) throw new Error(`not a save field: ${key}`);
      this.run(`UPDATE saves SET ${key} = ? WHERE item_id = ?`, [Array.isArray(value) ? JSON.stringify(value) : value, id]);
    }
  }

  /** A failed save: tried again after the next sync, MAX_ATTEMPTS times in
   * all, then when Save is pressed again. `final`: no use trying again. */
  saveFailed(id: number, error: string, final = false): void {
    this.run(
      "UPDATE saves SET state = 'failed', error = ?, attempts = CASE WHEN ? THEN MAX(attempts, ?) ELSE attempts + 1 END WHERE item_id = ?",
      [error, final ? 1 : 0, MAX_ATTEMPTS, id],
    );
  }

  saveDone(id: number, filePath: string, summary: string): void {
    this.transaction(() => {
      this.run("UPDATE saves SET state = 'saved', error = NULL, path = ? WHERE item_id = ?", [filePath, id]);
      this.run('UPDATE reactions SET knowledge_path = ?, snapshot = ? WHERE item_id = ?', [filePath, snapshotOf(summary), id]);
    });
  }

  /** Keeps an article's summary; an ask for one that failed is over. */
  articleSummaryMade(id: number, summary: string, template: string): void {
    this.run(
      "INSERT INTO article_summaries (item_id, summary, template) SELECT id, ?, ? FROM items WHERE id = ? AND state != 'seen'" +
        ' ON CONFLICT (item_id) DO UPDATE SET summary = excluded.summary, template = excluded.template',
      [summary, template, id],
    );
    this.run('DELETE FROM article_asks WHERE item_id = ? AND tries >= ?', [id, MAX_ATTEMPTS]);
  }

  /** Keeps the summary Save made for an article: an ask for the default
   * template that came while Save made it is answered, when Save used the
   * template that is still the default. (An ask waits while its article is
   * being saved, and runs when the save fails before it has a summary.) */
  articleSummarySaved(id: number, summary: string, template: Template): void {
    this.transaction(() => {
      this.articleSummaryMade(id, summary, template.name);
      if (this.isDefault(template)) this.run('DELETE FROM article_asks WHERE item_id = ? AND template_id IS NULL', [id]);
    });
  }

  /** Whether a template a summary was made with is still the default, as it
   * was then (the same one, with the same prompt). */
  isDefault(template: Template): boolean {
    const preset = this.defaultTemplate();
    return preset !== null && preset.id === template.id && preset.prompt === template.prompt;
  }


  // --- links added by hand (links.ts), in the built-in source Added

  /** The items shown of a kind whose address contains `part` (any case):
   * links.ts picks those with the same address. */
  itemsAt(kind: string, part: string): { id: number; url: string }[] {
    return this.query("SELECT id, url FROM items WHERE kind = ? AND state != 'seen' AND instr(lower(url), ?) > 0 ORDER BY id", [kind, part.toLowerCase()]);
  }

  /** Adds a link to Added, a video waiting for its transcript or an
   * article waiting for cleanup, its summary asked for (made once it is
   * cleaned up); returns its id. With Auto-save on for Added, it is saved
   * once it has its summary. */
  addLink(link: NewLink): number {
    return this.transaction(() => {
      const source = this.addedSource();
      // Deleted after it was read (prune): its marker gives way.
      this.run("DELETE FROM items WHERE source_id = ? AND key = ? AND state = 'seen'", [source.id, link.key]);
      const { lastInsertRowid: id } = this.run(
        'INSERT INTO items (source_id, key, kind, state, title, url, published, added_at, raw, raw_is_page, source_name, site, platform)' +
          ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [source.id, link.key, link.kind, link.kind === 'video' ? 'video' : 'clean', link.title || link.url, link.url, link.published,
          clock.now(), link.kind === 'video' ? null : link.raw, link.kind === 'video' ? null : 1, link.source_name, link.site, link.platform],
      );
      if (link.kind === 'article') this.run('INSERT INTO article_asks (item_id, asked_at) VALUES (?, ?)', [id, askStamp()]);
      if (source.auto_save === 1) this.run("INSERT INTO saves (item_id, state, auto, asked_at) VALUES (?, 'waiting', 1, ?)", [id, clock.now()]);
      return id;
    });
  }

  /** Deletes an item outright (a link that could not be added). */
  removeItem(id: number): void {
    this.run('DELETE FROM items WHERE id = ?', [id]);
    this.removeImages(id);
  }

  removeImages(id: number): void {
    fs.rmSync(path.join(this.images, String(Math.trunc(id))), { recursive: true, force: true });
  }

  /** Deletes items read before `before`; keeps the seen markers. An item
   * waiting to be saved, being saved, or failed but tried again after the
   * next sync stays until it is saved; reactions stay (they are not items'). */
  prune(before: number): number {
    const ids = this.query<{ id: number }>(
      "SELECT id FROM items WHERE read_at IS NOT NULL AND read_at < ? AND state != 'seen'" +
        " AND id NOT IN (SELECT item_id FROM saves WHERE state IN ('waiting', 'saving') OR (state = 'failed' AND attempts < ?))",
      [before, MAX_ATTEMPTS],
    ).map((r) => r.id);
    return this.forget(ids);
  }

  /** Deletes the Discover items nobody touched (not opened, no 👍 or 👎,
   * not saved), DISCOVER_DAYS after they came, unless they are in the list
   * of `today`; read or not. Their seen markers stay, as with prune(). */
  expire(now: number, today: string): number {
    const ids = this.query<{ id: number }>(
      "SELECT i.id FROM items i JOIN sources so ON so.id = i.source_id WHERE so.tier = 'discover' AND i.state != 'seen'" +
        ' AND i.added_at < ? AND i.opened_at IS NULL AND i.id NOT IN (SELECT item_id FROM reactions)' +
        ' AND i.id NOT IN (SELECT item_id FROM saves) AND i.id NOT IN (SELECT item_id FROM discover_picks WHERE day = ?)',
      [now - DISCOVER_DAYS * 86400, today],
    ).map((r) => r.id);
    return this.forget(ids);
  }

  /** Deletes items, keeping a small marker of each, so the entry is not
   * added again; reactions stay (they are not items'). */
  private forget(ids: number[]): number {
    this.transaction(() => {
      for (const id of ids) {
        this.run("UPDATE items SET state = 'seen', raw = NULL, content = NULL, removed = NULL, description = NULL WHERE id = ?", [id]);
        for (const table of ['videos', 'episodes', 'saves', 'article_summaries', 'article_asks', 'discover_picks']) this.run(`DELETE FROM ${table} WHERE item_id = ?`, [id]);
      }
    });
    for (const id of ids) this.removeImages(id);
    return ids.length;
  }

  // --- Discover (discover.ts): Claude scores the new items of Discover
  // sources against the profile; each day gets a list of the best, made
  // once; opening a Discover item asks for its summary.

  /** The reader opened an item: the first time is kept (opened_at, which
   * keeps a Discover item from expiring). A Discover item without a summary
   * then gets one (it gets none by itself), as a link added again does
   * (links.ts): at each open while no ask waits, so also one opened before
   * while its source was in Following. A video's is asked for also before
   * its transcript is there, and then kept whatever happens to its source;
   * an ask waiting stays, and tries used up before start again. null for no
   * such item; else whether a summary was asked for. */
  opened(id: number): { asked: boolean } | null {
    return this.transaction(() => {
      const rows = this.query<{ kind: string; tier: string; summary: string | null; summary_state: string | null }>(
        `SELECT i.kind, so.tier, COALESCE(v.summary, a.summary) AS summary, ${Store.SUMMARY_STATE}` +
          ` FROM items i JOIN sources so ON so.id = i.source_id${Store.SUMMARY_JOINS} WHERE i.id = :id AND i.state != 'seen'`,
        { ...this.waiting(), id },
      );
      if (!rows.length) return null;
      this.run('UPDATE items SET opened_at = ? WHERE id = ? AND opened_at IS NULL', [clock.now(), id]);
      const [item] = rows;
      if (item.tier !== 'discover' || item.summary) return { asked: false };
      if (item.kind === 'video' || item.kind === 'podcast') return { asked: this.askSummaryUnlessAsked(id) };
      return { asked: item.summary_state !== 'waiting' && this.askArticleSummary(id, null) };
    });
  }

  // Discover items to score: new (added in the last DISCOVER_DAYS), unread,
  // not scored, and left out of fewer than MAX_ATTEMPTS answers.
  private static TO_SCORE =
    "FROM items i JOIN sources so ON so.id = i.source_id WHERE so.tier = 'discover' AND i.state != 'seen'" +
    ' AND i.score IS NULL AND i.score_tries < ? AND i.read_at IS NULL AND i.added_at > ?';

  /** The newest Discover items to score, with what Claude is given; those
   * an answer left out before only when `retry` (after a sync); of the
   * sources `sources` only, unless null (all). */
  itemsToScore(limit: number, retry = true, sources: number[] | null = null): ScoreItem[] {
    if (sources && !sources.length) return [];
    const only = sources ? ` AND i.source_id IN (${sources.map(() => '?').join(', ')})` : '';
    const rows = this.query<Omit<ScoreItem, 'transcript'> & { transcript: string | null }>(
      'SELECT i.id, i.kind, i.title, i.published, COALESCE(i.source_name, so.title) AS source,' +
        ' i.content, i.description, (SELECT transcript FROM videos WHERE item_id = i.id) AS transcript' +
        ` ${Store.TO_SCORE} AND (? OR i.score_tries = 0)${only} ORDER BY i.added_at DESC, COALESCE(i.published, 0) DESC, i.id DESC LIMIT ?`,
      [MAX_ATTEMPTS, clock.now() - DISCOVER_DAYS * 86400, retry ? 1 : 0, ...(sources ?? []), limit],
    );
    return rows.map((row) => ({ ...row, transcript: row.transcript ? JSON.parse(row.transcript) : null }));
  }

  waitingScores(): number {
    return Number(this.query<{ n: number }>(`SELECT COUNT(*) AS n ${Store.TO_SCORE}`, [MAX_ATTEMPTS, clock.now() - DISCOVER_DAYS * 86400])[0].n);
  }

  scored(id: number, score: number, reason: string, fits: boolean): void {
    this.run(
      "UPDATE items SET score = ?, reason = ?, fits_profile = ?, scored_at = ? WHERE id = ? AND state != 'seen'",
      [score, reason, fits ? 1 : 0, clock.now(), id],
    );
  }

  /** Counts an answer that left these items out; after MAX_ATTEMPTS they
   * are not scored. */
  notScored(ids: number[]): void {
    this.transaction(() => {
      for (const id of ids) this.run('UPDATE items SET score_tries = score_tries + 1 WHERE id = ?', [id]);
    });
  }

  /** Makes the list of `day` when it has none: the DAY_PICKS best scored
   * Discover items of the last DISCOVER_DAYS that are not read, reacted to,
   * saved or in an earlier list, then a wildcard (wildcard()). Readable
   * items only: videos, and articles saved here. Returns how many it
   * picked; 0 when the day had its list (also one whose items are gone
   * since), or nothing is there to pick (then a later call tries again). */
  makePicks(day: string, random: () => number = Math.random): number {
    return this.transaction(() => {
      if (this.dayMade(day)) return 0;
      const candidates = this.query<Candidate>(
        'SELECT i.id, i.source_id, i.score, i.fits_profile FROM items i JOIN sources so ON so.id = i.source_id' +
          " WHERE so.tier = 'discover' AND i.state != 'seen' AND i.score IS NOT NULL AND i.added_at > ? AND i.read_at IS NULL" +
          " AND (i.state = 'video' OR i.state = 'ready') AND i.id NOT IN (SELECT item_id FROM reactions)" +
          ' AND i.id NOT IN (SELECT item_id FROM saves) AND i.id NOT IN (SELECT item_id FROM discover_picks)' +
          ' ORDER BY i.score DESC, COALESCE(i.published, i.added_at) DESC, i.id DESC',
        [clock.now() - DISCOVER_DAYS * 86400],
      );
      const top = candidates.slice(0, DAY_PICKS);
      const wild = wildcard(candidates.slice(DAY_PICKS), new Set(top.map((c) => c.source_id)), random);
      const picks = wild ? [...top, wild] : top;
      picks.forEach((pick, index) => {
        this.run('INSERT INTO discover_picks (item_id, day, rank, wildcard) VALUES (?, ?, ?, ?)', [pick.id, day, index + 1, pick === wild ? 1 : 0]);
      });
      if (picks.length) this.run('INSERT INTO discover_days (day, made_at) VALUES (?, ?)', [day, clock.now()]);
      return picks.length;
    });
  }

  /** Whether the list of `day` was made. */
  dayMade(day: string): boolean {
    return this.query('SELECT 1 FROM discover_days WHERE day = ?', [day]).length > 0;
  }

  /** The list of `day`, in its order, with each item's score and reason. */
  picks(day: string): Row[] {
    return this.query(
      `SELECT ${Store.LIST_FIELDS}, p.rank, p.wildcard, i.score, i.reason, i.fits_profile FROM discover_picks p` +
        ` JOIN items i ON i.id = p.item_id JOIN sources so ON so.id = i.source_id${Store.SUMMARY_JOINS}${Store.REACTION_JOINS}` +
        " WHERE p.day = :day AND i.state != 'seen' ORDER BY p.rank",
      { ...this.waiting(), day },
    );
  }

  // --- the interest profile, which Discover scores against: written by
  // hand in Settings, or a suggestion of Claude's that was accepted.

  profile(): Profile | null {
    const [row] = this.query<Omit<Profile, 'revision'>>('SELECT text, updated_at FROM profile WHERE id = 1');
    return row ? { ...row, revision: this.profileRevision() } : null;
  }

  /** One more with each change of the profile, also its removal: what
   * Claude was given is still the profile while the revision is the same. */
  profileRevision(): number {
    return Number(this.setting(PROFILE_REVISION) ?? 0);
  }

  /** Keeps the profile; empty text removes it (Discover then scores
   * nothing). Only a change counts: the same text again moves no revision,
   * so what Claude is scoring with it is kept. Returns whether it changed. */
  setProfile(text: string): boolean {
    const next = text.trim() ? text : null;
    if (next === (this.profile()?.text ?? null)) return false;
    this.bump(PROFILE_REVISION);
    if (next === null) this.run('DELETE FROM profile');
    else this.run('INSERT INTO profile (id, text, updated_at) VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET text = excluded.text, updated_at = excluded.updated_at', [next, clock.now()]);
    return true;
  }

  pendingSuggestion(): Suggestion | null {
    return this.query<Suggestion>("SELECT id, kind, text, reason, base, base_revision, created_at FROM profile_suggestions WHERE state = 'pending' ORDER BY id DESC LIMIT 1")[0] ?? null;
  }

  /** Keeps a suggestion for the profile, pending until accepted or
   * dismissed; one pending before it is replaced. `base`: the profile
   * Claude was given (null: none), and `baseRevision` its revision then,
   * also with none, so the page can tell when the profile changed since.
   * Returns its id. */
  suggest(kind: Suggestion['kind'], text: string, reason: string, base: string | null, baseRevision: number): number {
    return this.transaction(() => {
      this.run("UPDATE profile_suggestions SET state = 'replaced', decided_at = ? WHERE state = 'pending'", [clock.now()]);
      return this.run(
        'INSERT INTO profile_suggestions (kind, text, reason, base, base_revision, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        [kind, text, reason, base, baseRevision, clock.now()],
      ).lastInsertRowid;
    });
  }

  /** Accepts a pending suggestion (it becomes the profile) or dismisses it.
   * False when it is not pending. */
  decideSuggestion(id: number, accept: boolean): boolean {
    return this.transaction(() => {
      const [found] = this.query<{ text: string }>("SELECT text FROM profile_suggestions WHERE id = ? AND state = 'pending'", [id]);
      if (!found) return false;
      this.run('UPDATE profile_suggestions SET state = ?, decided_at = ? WHERE id = ?', [accept ? 'accepted' : 'dismissed', clock.now(), id]);
      if (accept) this.setProfile(found.text);
      return true;
    });
  }

  /** The newest `limit` reactions (👍, 👎, saved) changed after the
   * revision `since`, the newest first. */
  reactionsSince(since: number, limit: number): KeptReaction[] {
    return this.query<KeptReaction>(
      'SELECT title, source_title, kind, reaction, saved, snapshot, reacted_at, revision FROM reactions WHERE revision > ? ORDER BY revision DESC LIMIT ?',
      [since, limit],
    );
  }

  /** The first `limit` reactions changed after the revision `since`, the
   * oldest first: the next ones to give Claude, none left out. */
  firstReactionsSince(since: number, limit: number): KeptReaction[] {
    return this.query<KeptReaction>(
      'SELECT title, source_title, kind, reaction, saved, snapshot, reacted_at, revision FROM reactions WHERE revision > ? ORDER BY revision LIMIT ?',
      [since, limit],
    );
  }

  countReactionsSince(since: number): number {
    return Number(this.query<{ n: number }>('SELECT COUNT(*) AS n FROM reactions WHERE revision > ?', [since])[0].n);
  }

  /** The revision of the last change of a reaction; 0 before any. */
  reactionRevision(): number {
    return Number(this.setting(REACTION_REVISION) ?? 0);
  }
}

interface Candidate {
  id: number;
  source_id: number;
  score: number;
  fits_profile: number;
}

/** The wildcard of a day's list, so Discover does not narrow down to the
 * profile: at random, one scored at least WILDCARD_MIN from a source not in
 * the list yet, outside the profile (fits_profile 0); when none is, one of
 * the lowest band of scores (30 to 49, 50 to 69, 70 to 89, 90 and up).
 * null when no other source has one that scored enough: the day then has
 * no wildcard. */
export function wildcard(rest: Candidate[], taken: Set<number>, random: () => number): Candidate | null {
  const pool = rest.filter((c) => c.score >= WILDCARD_MIN && !taken.has(c.source_id));
  if (!pool.length) return null;
  const outside = pool.filter((c) => c.fits_profile === 0);
  const band = (c: Candidate) => Math.min(3, Math.floor((c.score - WILDCARD_MIN) / 20));
  const lowest = Math.min(...pool.map(band));
  const options = outside.length ? outside : pool.filter((c) => band(c) === lowest);
  return options[Math.min(options.length - 1, Math.floor(random() * options.length))];
}

// Asks are ordered by when they came, in microseconds (two asks in the same
// millisecond keep their order), always rising.
let lastAsk = 0;
function askStamp(): number {
  const now = Math.floor(performance.timeOrigin * 1000 + performance.now() * 1000);
  lastAsk = Math.max(now, lastAsk + 1);
  return lastAsk;
}
