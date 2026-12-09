// The way of an article and a video through the store, without HTTP.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, test } from 'node:test';
import { imageType } from '../src/articles.ts';
import { DatabaseSync } from 'node:sqlite';
import { MAX_ATTEMPTS, MIGRATIONS, Store } from '../src/store.ts';
import { clockTime } from '../src/summarizer.ts';
import { captionTrack, paragraphs, videoId } from '../src/transcripts.ts';
import { LONG, PNG, json3, tempDir } from './helpers.ts';

let store: Store;
let sourceId: number;

beforeEach((t) => {
  const context = t as unknown as { after: (fn: () => void) => void };
  const dir = tempDir(context);
  store = new Store(path.join(dir, 'data'));
  context.after(() => store.close());
  sourceId = store.addSource({ kind: 'feed', platform: null, site: 'example.com', title: 'Example', url: 'https://example.com/', fetch_url: 'https://example.com/feed' });
});

function article(content: string | null = null): number {
  store.addEntries(sourceId, [{ key: 'one', title: 'One', url: 'https://example.com/one', published: null, kind: 'article', content }]);
  return store.items()[0].id as number;
}

test('the data directory is only for its owner, and the schema has a version', () => {
  assert.equal(fs.statSync(store.dir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(store.images).mode & 0o777, 0o700);
  assert.equal(store.query<{ user_version: number }>('PRAGMA user_version')[0].user_version, 4);
});

test('an article is downloaded, cleaned and saved with its images', () => {
  const id = article();
  assert.deepEqual(store.pagesToFetch(), [{ id, url: 'https://example.com/one', source_kind: 'feed' }]);
  store.pageFetched(id, 'https://example.com/one/', '<p>Page</p>');
  assert.deepEqual(store.pagesToFetch(), []);
  assert.deepEqual(store.pending().map((i) => [i.url, i.page]), [['https://example.com/one/', true]]);
  assert.equal(store.raw(id), '<p>Page</p>');
  assert.ok(store.saveArticle(id, '<p>Clean</p>', { ad: 1 }, new Map([['0.png', PNG]])));
  const item = store.item(id)!;
  assert.deepEqual([item.state, item.content, item.removed], ['ready', '<p>Clean</p>', { ad: 1 }]);
  assert.deepEqual(fs.readFileSync(path.join(store.images, String(id), '0.png')), PNG);
  assert.deepEqual([store.raw(id), store.pending()], [null, []]);
});

test('full text in the feed goes straight to cleanup', () => {
  const id = article(LONG);
  assert.deepEqual(store.pagesToFetch(), []);
  assert.deepEqual(store.pending().map((i) => [i.id, i.page]), [[id, false]]);
});

test('a page that cannot be downloaded three times fails', () => {
  const id = article();
  for (let i = 0; i < MAX_ATTEMPTS; i++) {
    assert.equal(store.pagesToFetch().length, 1);
    store.pageFailed(id, 'HTTP 500');
  }
  assert.deepEqual(store.pagesToFetch(), []);
  assert.deepEqual([store.item(id)!.state, store.item(id)!.error], ['failed', 'HTTP 500']);
});

test('nothing is saved for a removed source', () => {
  const id = article(LONG);
  store.deleteSource(sourceId);
  assert.equal(store.saveArticle(id, '<p>Clean</p>', {}, new Map([['0.png', PNG]])), false);
  assert.equal(store.cleanupFailed(id, 'No article text found'), false);
  assert.deepEqual([store.items(), fs.readdirSync(store.images)], [[], []]);
});

test('a new source shows its three newest entries; the others never show up', () => {
  const entries = [1, 2, 3, 4, 5].map((n) => ({ key: `k${n}`, title: `T${n}`, url: `https://example.com/${n}`, published: 100 - n, kind: 'video' as const, content: null }));
  assert.equal(store.addEntries(sourceId, entries), 3);
  assert.deepEqual(store.items().map((i) => i.title), ['T1', 'T2', 'T3']);
  assert.equal(store.addEntries(sourceId, entries), 0);
});

test('the captions and paragraphs of a transcript', () => {
  const en = { languageCode: 'en' };
  const de = { languageCode: 'de' };
  const asr = { languageCode: 'en', kind: 'asr' };
  const answer = (tracks: object[], audio?: number) => {
    const captions: Record<string, unknown> = { captionTracks: tracks };
    if (audio !== undefined) Object.assign(captions, { audioTracks: [{ defaultCaptionTrackIndex: audio }], defaultAudioTrackIndex: 0 });
    return { captions: { playerCaptionsTracklistRenderer: captions } };
  };
  assert.equal(captionTrack(answer([de, en, asr], 1)), en);
  assert.equal(captionTrack(answer([de, asr])), asr);
  assert.equal(captionTrack(answer([de, en], 7)), de);
  // A video YouTube dubbed: each dub has its own auto-generated captions, and
  // the default audio track, its own, says its language (as in December 2026).
  const dubbed = (tracks: object[]) => ({
    captions: {
      playerCaptionsTracklistRenderer: {
        captionTracks: tracks,
        audioTracks: ['ar.10', 'de-DE.10', 'en-US.4', 'es-US.10'].map((audioTrackId) => ({ audioTrackId, captionTrackIndices: [1, 0, 2] })),
        defaultAudioTrackIndex: 2,
      },
    },
  });
  const arAsr = { languageCode: 'ar', kind: 'asr' };
  const deAsr = { languageCode: 'de', kind: 'asr' };
  assert.equal(captionTrack(dubbed([arAsr, deAsr, asr])), asr);
  const enGb = { languageCode: 'en-GB' }; // written captions win over auto-generated ones
  assert.equal(captionTrack(dubbed([arAsr, asr, enGb])), enGb);
  // The audio's own language wins over the caption track the player names.
  const ar = { languageCode: 'ar' };
  const english = (tracks: object[], audioTrackId = 'en.4') => ({
    captions: { playerCaptionsTracklistRenderer: { captionTracks: tracks, audioTracks: [{ audioTrackId, defaultCaptionTrackIndex: 0 }], defaultAudioTrackIndex: 0 } },
  });
  assert.equal(captionTrack(english([ar, asr, en])), en);
  assert.equal(captionTrack(english([ar, de])), ar, 'none in its language: the one the player names');
  const enUs = { languageCode: 'en-US' };
  assert.equal(captionTrack(english([en, enUs], 'en-US.4')), enUs, 'the same tag first');
  assert.equal(captionTrack(english([{ languageCode: 'en-US', kind: 'asr' }, en], 'en-US.4')), en, 'written first');
  assert.equal(captionTrack({ playabilityStatus: { status: 'OK' } }), null);
  assert.equal(captionTrack(answer([])), null);
  // Without full stops, a paragraph ends after twice PARAGRAPH_SECONDS.
  const events = JSON.parse(json3(...Array.from({ length: 15 }, (_, i) => [i * 10, 'and so on'] as [number, string]))).events;
  assert.deepEqual(paragraphs(events).map(([start]) => start), [0, 70, 140]);
  assert.equal(videoId('https://www.youtube.com/watch?v=abcdefghijk&t=10s'), 'abcdefghijk');
  assert.equal(videoId('https://youtu.be/abcdefghijk'), 'abcdefghijk');
  assert.equal(videoId('https://www.youtube.com/@channel'), null);
  assert.deepEqual([clockTime(245), clockTime(3750), clockTime(7)], ['4:05', '1:02:30', '0:07']);
});

test('an added article has its summary asked for with it, made once it is cleaned up, also after a restart', () => {
  const id = store.addLink({ key: 'example.com/added', kind: 'article', title: 'Added', url: 'https://example.com/added', published: null,
    source_name: 'Example', site: 'example.com', platform: null, raw: '<p>Page</p>' });
  assert.equal(store.item(id)!.summary_state, 'waiting');
  assert.equal(store.nextSummary(), null, 'not before it is cleaned up');
  assert.equal(store.waitingSummaries(), 0);
  const dir = store.dir;
  store.close();
  store = new Store(dir); // a restart while its images were downloaded; the next sync cleans it up
  const [pending] = store.pending(id);
  assert.equal(pending.id, id);
  assert.ok(store.saveArticle(id, '<p>Clean</p>', {}, new Map()));
  assert.deepEqual([store.nextSummary()?.id, store.nextSummary()?.kind], [id, 'article']);
});

test('a link added again: an article still downloading, a video in the automatic queue, captions that came meanwhile', () => {
  // An article still downloading gets its summary once it is saved.
  const page = article();
  assert.equal(store.item(page)!.state, 'fetch');
  assert.ok(store.askArticleSummary(page, null));
  assert.equal(store.nextSummary(), null);
  store.pageFetched(page, 'https://example.com/one', '<p>Page</p>');
  assert.ok(store.saveArticle(page, '<p>Clean</p>', {}, new Map()));
  assert.deepEqual([store.nextSummary()?.id, store.nextSummary()?.kind], [page, 'article']);
  store.articleSummaryAnswered(page, store.nextSummary()!.asked_at as number, 'Summary.', 'Briefing');
  // A video waiting only because summaries are on is asked for, and stays
  // waiting when they are switched off; an ask already there keeps its template.
  const video = store.addEntries(sourceId, [{ key: 'v', title: 'V', url: 'https://www.youtube.com/watch?v=abcdefghijk', published: null, kind: 'video', content: null }]);
  assert.equal(video, 1);
  const id = store.items().find((i) => i.kind === 'video')!.id as number;
  const transcript = { language: 'en', auto: false, paragraphs: [[0, 'Hello.']] as [number, string][] };
  store.transcriptFetched(id, transcript);
  store.setSummaries(true);
  assert.equal(store.item(id)!.summary_state, 'waiting');
  assert.ok(store.askSummaryUnlessAsked(id));
  store.setSummaries(false);
  assert.equal(store.item(id)!.summary_state, 'waiting', 'asked for');
  const asked = store.query<{ asked_at: number; template_id: number | null }>('SELECT asked_at, template_id FROM videos WHERE item_id = ?', [id])[0];
  assert.ok(store.askSummary(id, 7));
  assert.equal(store.askSummaryUnlessAsked(id), false);
  assert.equal(store.query<{ template_id: number }>('SELECT template_id FROM videos WHERE item_id = ?', [id])[0].template_id, 7);
  assert.ok(asked.asked_at > 0 && asked.template_id === null);
  // Added again while its automatic summary is made: that summary answers the
  // ask; when it fails, the ask stays.
  store.summaryMade(id, store.nextSummary()!.asked_at as number, 'Explicit.', store.defaultTemplate()!); // the ask with template 7
  const auto = store.addEntries(sourceId, [{ key: 'w', title: 'W', url: 'https://www.youtube.com/watch?v=bbbbbbbbbbb', published: null, kind: 'video', content: null }]);
  assert.equal(auto, 1);
  const other = store.items().find((i) => i.title === 'W')!.id as number;
  store.transcriptFetched(other, transcript);
  store.setSummaries(true);
  const job = store.nextSummary()!;
  assert.deepEqual([job.id, job.asked_at], [other, null]);
  assert.ok(store.askSummaryUnlessAsked(other));
  store.summaryFailed(other, null, 'limit');
  assert.equal(store.item(other)!.summary_state, 'waiting');
  store.setSummaries(false);
  assert.equal(store.nextSummary()?.id, other, 'still asked for');
  store.setSummaries(true);
  store.run('UPDATE videos SET asked_at = NULL WHERE item_id = ?', [other]); // as before the ask
  const again = store.nextSummary()!;
  assert.equal(again.asked_at, null);
  assert.ok(store.askSummaryUnlessAsked(other));
  store.summaryMade(other, null, 'Automatic.', store.defaultTemplate()!);
  store.setSummaries(false);
  assert.deepEqual([store.item(other)!.summary_state, store.nextSummary()], ['ready', null]);
  // Not when the default template changed meanwhile: the ask is for the new one.
  const third = store.addEntries(sourceId, [{ key: 'x', title: 'X', url: 'https://www.youtube.com/watch?v=ccccccccccc', published: null, kind: 'video', content: null }]);
  assert.equal(third, 1);
  const late = store.items().find((i) => i.title === 'X')!.id as number;
  store.transcriptFetched(late, transcript);
  store.setSummaries(true);
  const started = store.nextSummary()!;
  const used = store.defaultTemplate()!;
  assert.deepEqual([started.id, started.asked_at], [late, null]);
  // Another template, even one with the same name.
  store.setDefaultTemplate(store.addTemplate(used.name, `${used.prompt}\nShorter.`));
  assert.ok(store.askSummaryUnlessAsked(late));
  store.summaryMade(late, null, 'With the old default.', used);
  assert.equal(store.nextSummary()?.id, late, 'made again with the new default');
  // A caption failure that ends after the transcript came changes nothing.
  store.transcriptFailed(id, 'No captions (yet)');
  const row = store.query<{ transcript: string | null; transcript_error: string | null }>('SELECT transcript, transcript_error FROM videos WHERE item_id = ?', [id])[0];
  assert.deepEqual([JSON.parse(row.transcript!), row.transcript_error], [transcript, null]);
});

test('images are checked to be pictures', () => {
  assert.equal(imageType(PNG), 'png');
  assert.equal(imageType(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'jpg');
  assert.equal(imageType(Buffer.from('GIF89a....')), 'gif');
  assert.equal(imageType(Buffer.from('RIFF....WEBPVP8 ')), 'webp');
  assert.equal(imageType(Buffer.from('....ftypavif....')), 'avif');
  assert.equal(imageType(Buffer.from('<svg onload=alert(1)>')), null);
  assert.equal(imageType(Buffer.from('<html>')), null);
});

test('a database of the first version is upgraded and keeps its items', (t) => {
  const dir = tempDir(t as unknown as { after: (fn: () => void) => void });
  fs.mkdirSync(path.join(dir, 'old'));
  const db = new DatabaseSync(path.join(dir, 'old', 'feed.db'));
  db.exec(MIGRATIONS[0]);
  db.exec('PRAGMA user_version = 1');
  db.exec("INSERT INTO sources (kind, site, title, url, fetch_url, added_at) VALUES ('feed', 'example.com', 'Old', 'https://example.com/', 'https://example.com/feed', 1)");
  db.exec("INSERT INTO items (source_id, key, kind, state, title, url, added_at, content) VALUES (1, 'k', 'article', 'ready', 'Kept', 'https://example.com/k', 1, '<p>Text</p>')");
  db.close();
  const upgraded = new Store(path.join(dir, 'old'));
  t.after(() => upgraded.close());
  assert.equal(upgraded.query<{ user_version: number }>('PRAGMA user_version')[0].user_version, MIGRATIONS.length);
  assert.equal(upgraded.sources()[0].auto_save, 0);
  const [item] = upgraded.items();
  assert.deepEqual([item.title, item.reaction, item.save_state], ['Kept', null, null]);
  assert.ok(upgraded.setReaction(item.id as number, 'like'));
  assert.equal(upgraded.query<{ snapshot: string }>('SELECT snapshot FROM reactions')[0].snapshot, 'Text');
});
