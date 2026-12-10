// Podcasts: feeds with audio, the podcasts' own transcripts, Whisper on the
// server (a stand-in for uv), summaries of episodes, Discover and saving;
// with stand-ins for the web, uv and Claude Code.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { CSP } from '../src/app.ts';
import { apple, applePodcastId, episodes, isPodcast, parseDuration, parseFeed } from '../src/feeds.ts';
import { localDate } from '../src/knowledge.ts';
import { MAX_ATTEMPTS, clock } from '../src/store.ts';
import { PODCAST_SYSTEM, SUMMARY_SYSTEM, summaryPrompt } from '../src/summarizer.ts';
import { TranscribeError, WHISPER_SCRIPT, whisperTranscript } from '../src/transcriber.ts';
import { cueLines, joinLines, jsonLines } from '../src/transcripts.ts';
import { TestFeed, Web, fakeClaude, fakeUv, isolateGit, knowledgeFile, knowledgeRepo, podcastRss, request, rss, tempDir } from './helpers.ts';

const EPISODES: [string, string, string, string?][] = [
  ['Four', 'four', 'Thu, 03 Dec 2026 06:00:00 GMT', 'vtt'],
  ['Three', 'three', 'Wed, 02 Dec 2026 06:00:00 GMT'],
  ['Two', 'two', 'Tue, 01 Dec 2026 06:00:00 GMT'],
  ['One', 'one', 'Mon, 30 Nov 2026 06:00:00 GMT'],
];

const VTT = `WEBVTT

00:00:01.000 --> 00:00:04.000
<v Alice>Hello and welcome.</v>

00:00:12.500 --> 00:00:15.000
Today: podcasts.

00:00:40.000 --> 00:00:42.000 align:start
That is all &amp; more.
`;

describe('podcast feeds and transcripts', () => {
  test('an episode: its audio, duration and the best transcript of its own; a feed is a podcast when most items have audio', () => {
    const feed = podcastRss(EPISODES).replaceAll('{web}', 'https://pod.example')
      .replace('<podcast:transcript url="https://pod.example/transcripts/four.vtt" type="text/vtt"/>',
        '<podcast:transcript url="https://pod.example/four.html" type="text/html"/><podcast:transcript url="https://pod.example/four.vtt" type="text/vtt"/>' +
        '<podcast:transcript url="https://pod.example/four.json" type="application/json"/>');
    const [title, entries] = parseFeed(feed, 'https://pod.example/feed.xml');
    assert.equal(title, 'Some Podcast');
    assert.deepEqual(entries[0], {
      key: 'ep-four', title: 'Four', url: 'https://pod.example/episodes/four', published: Date.UTC(2026, 11, 3, 6) / 1000, kind: 'article',
      content: '<p>Show notes of Four.</p>',
      audio: { url: 'https://pod.example/audio/four.mp3', type: 'audio/mpeg', duration: 3510, transcript_url: 'https://pod.example/four.json', transcript_type: 'application/json' },
    });
    assert.equal(entries[1].audio!.transcript_url, null);
    assert.ok(isPodcast(entries));
    assert.deepEqual(episodes(entries).map((e) => e.kind), ['podcast', 'podcast', 'podcast', 'podcast']);
    // An episode without a page of its own is found at its audio.
    const bare = '<rss><channel><title>P</title><item><title>E</title><enclosure url="https://cdn.example/e.m4a"/></item></channel></rss>';
    const [, [only]] = parseFeed(bare, 'https://pod.example/feed.xml');
    assert.deepEqual([only.key, only.url, only.audio?.type], ['https://cdn.example/e.m4a', 'https://cdn.example/e.m4a', null]);
    // A newsletter with one audio post among many is no podcast; a video enclosure is no audio.
    const letter = rss([['A', 'a', 'Mon, 30 Nov 2026 06:00:00 GMT', 'x'], ['B', 'b', 'Mon, 30 Nov 2026 06:00:00 GMT', 'x'], ['C', 'c', 'Mon, 30 Nov 2026 06:00:00 GMT', 'x']])
      .replace('</item>', '<enclosure url="https://cdn.example/a.mp3" type="audio/mpeg"/></item>').replaceAll('{web}', 'https://letter.example');
    assert.equal(isPodcast(parseFeed(letter, 'https://letter.example/feed')[1]), false);
    const video = bare.replace('<enclosure url="https://cdn.example/e.m4a"/>', '<enclosure url="https://cdn.example/e.mp4" type="video/mp4"/>');
    assert.equal(parseFeed(video, 'https://pod.example/feed.xml')[1].length, 0, 'no link and no audio: nothing to show');
    assert.equal(isPodcast([]), false);
  });

  test('durations, and transcripts in WebVTT, SubRip and JSON', () => {
    for (const [text, seconds] of [['3725', 3725], ['62:05', 3725], ['1:02:05', 3725], ['1:02:05.5', 3726], ['', null], ['abc', null], ['0', null], ['1:2:3:4', null]] as const) {
      assert.equal(parseDuration(text), seconds, text);
    }
    assert.deepEqual(joinLines(cueLines(VTT)), [[1, 'Hello and welcome. Today: podcasts. That is all & more.']]);
    const srt = '1\r\n00:00:01,000 --> 00:00:04,000\r\nHello.\r\n\r\n2\r\n00:01:05,000 --> 00:01:07,000\r\n<i>Later.</i>\r\n';
    assert.deepEqual(cueLines(srt).map(([at, text]) => [at, text.trim()]), [[1, 'Hello.'], [65, 'Later.']]);
    assert.deepEqual(joinLines(cueLines(srt)), [[1, 'Hello. Later.']]);
    const json = { version: '1.0.0', segments: [
      { speaker: 'Alice', startTime: 0.5, endTime: 2, body: 'Hi.' }, { speaker: 'Alice', startTime: 2, body: 'Still me.' },
      { speaker: 'Bob', startTime: 31, body: 'Bob here.' }, { startTime: 33 }, 'nonsense',
    ] };
    assert.deepEqual(jsonLines(json), [[0.5, 'Alice: Hi.'], [2, 'Still me.'], [31, 'Bob: Bob here.']]);
    assert.deepEqual(joinLines(jsonLines(json)), [[0, 'Alice: Hi. Still me. Bob: Bob here.']]);
    assert.deepEqual(jsonLines({ nothing: true }), []);
  });

  test("Whisper's answer as a transcript", () => {
    assert.deepEqual(whisperTranscript('{"language": "de", "duration": 40, "segments": [[0.5, " Hallo."], [31, "Tschüss."], ["x", 1]]}'),
      { language: 'de', auto: true, paragraphs: [[0, 'Hallo. Tschüss.']], from: 'whisper' });
    assert.throws(() => whisperTranscript('Traceback …'), (e: TranscribeError) => /could not be read: Traceback/.test(e.message) && !e.final);
    assert.throws(() => whisperTranscript('{"language": "en", "segments": []}'), (e: TranscribeError) => e.message === 'Whisper heard no speech in the episode' && e.final);
  });

  test('what Claude is told about an episode and its transcript', () => {
    const episode = { title: 'Two', channel: 'Some Podcast', published: Date.UTC(2026, 11, 1, 6) / 1000, item_kind: 'podcast' };
    const heard = summaryPrompt({ ...episode, transcript: { language: 'en', auto: true, paragraphs: [[0, 'Hello.']], from: 'whisper' } }, { prompt: 'Short.' });
    assert.ok(heard.startsWith('The transcript of the podcast episode "Two" of Some Podcast, published 2026-12-01, made by speech recognition (Whisper) from its audio, language en:'), heard);
    assert.ok(heard.includes('<transcript>\n[0:00] Hello.\n</transcript>') && heard.includes('Summarize the episode as these instructions say'));
    const own = summaryPrompt({ ...episode, transcript: { language: '', auto: false, paragraphs: [[0, 'Hello.']], from: 'podcast' } }, { prompt: 'Short.' });
    assert.match(own, /, published 2026-12-01, published by the podcast:/);
    assert.match(summaryPrompt({ ...episode, item_kind: 'video', transcript: { language: 'en', auto: false, paragraphs: [[0, 'Hi.']] } }, { prompt: 'x' }),
      /^The transcript of the YouTube video "Two" by Some Podcast/);
    assert.match(PODCAST_SYSTEM, /read "video" as "episode"/);
    assert.notEqual(PODCAST_SYSTEM, SUMMARY_SYSTEM);
  });

  test('Apple Podcasts and Overcast name a podcast by its id', () => {
    assert.equal(applePodcastId(new URL('https://podcasts.apple.com/de/podcast/some-show/id1234567890?i=1000700000000')), '1234567890');
    assert.equal(applePodcastId(new URL('https://overcast.fm/itunes1234567890/some-show')), '1234567890');
    for (const other of ['https://example.com/id123', 'https://podcasts.apple.com/de/browse', 'https://overcast.fm/+AbCdE']) {
      assert.equal(applePodcastId(new URL(other)), null, other);
    }
  });

  test("the page may play an episode's audio from its host, and load nothing else from outside", () => {
    assert.match(CSP, /(^|; )media-src https:;/);
    assert.match(CSP, /default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self';/);
  });
});

describe('podcasts in Feed', () => {
  let web: Web;
  let feed: TestFeed;
  let dir: string;
  let bin: string; // the stand-ins for Claude Code and uv, and their files
  const realLookup = apple.lookup;

  beforeEach(async (t) => {
    dir = tempDir(t as never);
    web = await new Web().listen();
    bin = path.join(dir, 'bin');
    feed = await new TestFeed(dir).start({ claude: fakeClaude(bin), uv: fakeUv(bin) });
  });

  afterEach(async () => {
    apple.lookup = realLookup;
    await feed.stop();
    await web.close();
  });

  function podcast(items = EPISODES) {
    web.pages.set('/podcast.xml', [200, 'application/rss+xml', podcastRss(items)]);
    for (const [, slug] of items) web.pages.set(`/audio/${slug}.mp3`, [200, 'audio/mpeg', `audio of ${slug}`]);
    web.pages.set('/transcripts/four.vtt', [200, 'text/vtt', VTT]);
  }

  const lines = (name: string) => (fs.existsSync(path.join(bin, name)) ? fs.readFileSync(path.join(bin, name), 'utf8').split('\n').filter(Boolean) : []);
  const item = (id: number) => feed.api('GET', `/api/items/${id}`);
  const byTitle = async (title: string) => (await feed.items()).find((i) => i.title === title);

  test('a podcast by its feed: the newest episodes, with their own transcript or one from Whisper, summarized by themselves', async () => {
    podcast();
    const added = await feed.api('POST', '/api/sources', { url: `${web.url}/podcast.xml` });
    assert.deepEqual([added.source.kind, added.source.title, added.added], ['podcast', 'Some Podcast', 3]);
    const state = await feed.summarized();
    assert.deepEqual(state.items.map((i: { title: string; kind: string; duration: number; transcribed: number }) => [i.title, i.kind, i.duration, i.transcribed]),
      [['Four', 'podcast', 3510, 1], ['Three', 'podcast', 3510, 1], ['Two', 'podcast', 3510, 1]]);
    assert.deepEqual([state.transcripts.whisper, state.transcripts.waiting, state.transcripts.error, state.transcripts.model], [true, 0, '', 'tiny']);
    assert.deepEqual([state.summaries.waiting, lines('roles')], [0, ['summary', 'summary', 'summary']]);

    // Its own transcript: no Whisper.
    const four = await item((await byTitle('Four')).id);
    assert.deepEqual(four.transcript, { language: '', auto: false, paragraphs: [[1, 'Hello and welcome. Today: podcasts. That is all & more.']], from: 'podcast' });
    assert.deepEqual([four.summary, four.summary_state, four.audio_url, four.duration], ['A summary, from [0:12] on.', 'ready', `${web.url}/audio/four.mp3`, 3510]);
    assert.equal(four.notes, 'Show notes of Four.');

    // Whisper for the others, newest first, at a low priority, its audio deleted after.
    assert.deepEqual(lines('uv-calls'), ['audio of three', 'audio of two']);
    const args = lines('uv-args');
    const audio = path.join(feed.feed.store.dir, 'audio', `${(await byTitle('Two')).id}.audio`);
    assert.deepEqual(args, ['run', '--quiet', '--script', WHISPER_SCRIPT, '--model', 'tiny', '--threads', '1', audio]);
    assert.deepEqual(fs.readdirSync(path.join(feed.feed.store.dir, 'audio')), []);
    const two = await item((await byTitle('Two')).id);
    assert.deepEqual(two.transcript, { language: 'en', auto: true, paragraphs: [[0, 'Welcome to the show. Today: podcasts. That is all.']], from: 'whisper' });
    assert.deepEqual([two.summary_state, two.transcribe_error], ['ready', null]);
    assert.ok(fs.readFileSync(path.join(bin, 'args'), 'utf8').includes(PODCAST_SYSTEM), 'summarized as an episode');
    assert.match(fs.readFileSync(path.join(bin, 'prompt'), 'utf8'), /^The transcript of the podcast episode "Two" of Some Podcast, published 2026-12-01, made by speech recognition \(Whisper\)/);
    assert.ok(feed.logs.some((l) => /^transcribed item \d+ \(en, /.test(l)), feed.logs.join('\n'));

    // Nothing again at the next sync; the oldest episode stays unseen.
    await feed.api('POST', '/api/sync');
    await feed.summarized();
    assert.deepEqual([lines('uv-calls').length, lines('roles').length], [2, 3]);
    assert.equal(web.requests.filter((r) => r === '/audio/one.mp3').length, 0);
  });

  test('keeps the show notes whole for the reader', async () => {
    const more = ' More.'.repeat(400);
    web.pages.set('/podcast.xml', [200, 'application/rss+xml', podcastRss([EPISODES[2]]).replace('Show notes of Two.', `Show notes of Two.${more}`)]);
    await feed.api('POST', '/api/sources', { url: `${web.url}/podcast.xml`, tier: 'discover' });
    const [{ id }] = feed.feed.store.query<{ id: number }>("SELECT id FROM items WHERE title = 'Two'");
    assert.equal((await item(id)).notes, `Show notes of Two.${more}`);
  });

  test('a failed transcription says why, is tried after the next syncs, three times, and again when asked for', async () => {
    podcast([EPISODES[2]]);
    fs.writeFileSync(path.join(bin, 'uv-fail'), '');
    await feed.api('POST', '/api/sources', { url: `${web.url}/podcast.xml` });
    let state = await feed.summarized();
    const id = state.items[0].id;
    const reason = 'Whisper failed: RuntimeError: Whisper broke';
    assert.deepEqual([state.items[0].summary_state, state.transcripts.error, state.transcripts.waiting], ['waiting', reason, 1]);
    assert.equal((await item(id)).transcribe_error, reason);
    for (let i = 0; i < MAX_ATTEMPTS - 1; i++) {
      await feed.api('POST', '/api/sync');
      await feed.summarized();
    }
    state = await feed.api('GET', '/api/state');
    assert.deepEqual([state.items[0].summary_state, state.transcripts.waiting, lines('uv-calls').length], ['failed', 0, MAX_ATTEMPTS]);
    await feed.api('POST', '/api/sync');
    await feed.summarized();
    assert.equal(lines('uv-calls').length, MAX_ATTEMPTS, 'not after the third');

    // Asked for in the reader, with a template: transcribed and summarized.
    fs.unlinkSync(path.join(bin, 'uv-fail'));
    const template = (await feed.api('GET', '/api/state')).templates.find((t: { name: string }) => t.name === 'Key points').id;
    assert.deepEqual(await feed.api('POST', `/api/items/${id}/summarize`, { template }), { ok: true, transcribing: true });
    await feed.summarized();
    const done = await item(id);
    assert.deepEqual([done.summary_state, done.summary_template, done.transcribe_error, done.transcript.from], ['ready', 'Key points', null, 'whisper']);
    assert.equal((await feed.api('GET', '/api/state')).transcripts.error, '');
  });

  test("an episode whose audio can't be downloaded fails alone; one whose own transcript fails gets Whisper's", async () => {
    podcast(EPISODES.slice(0, 2));
    web.pages.delete('/audio/three.mp3');
    web.pages.set('/transcripts/four.vtt', [404, 'text/plain', 'gone']);
    await feed.api('POST', '/api/sources', { url: `${web.url}/podcast.xml` });
    await feed.summarized();
    const three = await item((await byTitle('Three')).id);
    assert.match(three.transcribe_error, /^The audio could not be downloaded: HTTP 404 from http:\/\/127\.0\.0\.1:\d+\/audio\/three\.mp3$/);
    assert.equal(three.summary_state, 'waiting', 'tried again after the next sync');
    const four = await item((await byTitle('Four')).id);
    assert.deepEqual([four.transcript.from, four.summary_state, four.transcript_error], ['whisper', 'ready', null]);
    assert.equal(web.requests.filter((r) => r === '/transcripts/four.vtt').length, 1, 'its own transcript tried once');
    assert.deepEqual(lines('uv-calls'), ['audio of four']);
  });

  test('without uv, episodes wait, and asking says what is missing', async () => {
    await feed.stop();
    feed = await new TestFeed(dir).start({ claude: fakeClaude(bin), uv: null });
    podcast([EPISODES[2]]);
    await feed.api('POST', '/api/sources', { url: `${web.url}/podcast.xml` });
    const state = await feed.summarized();
    assert.deepEqual([state.transcripts.whisper, state.transcripts.waiting, state.items[0].summary_state], [false, 1, 'waiting']);
    const { error } = await feed.api('POST', `/api/items/${state.items[0].id}/summarize`, {}, 409);
    assert.match(error, /uv/);
    assert.deepEqual(lines('uv-calls'), []);
  });

  test('a Discover podcast: episodes are transcribed and summarized only when opened', async () => {
    podcast(EPISODES.slice(1, 3));
    await feed.api('POST', '/api/sources', { url: `${web.url}/podcast.xml`, tier: 'discover' });
    await feed.summarized();
    assert.deepEqual(lines('uv-calls'), []);
    const [episode] = feed.feed.store.query<{ id: number }>("SELECT id FROM items WHERE title = 'Three'");
    assert.equal((await item(episode.id)).summary_state, null);
    for (const { id } of feed.feed.store.query<{ id: number }>("SELECT id FROM items WHERE kind = 'podcast'")) feed.feed.store.scored(id, 90, 'Fits', true);
    assert.equal(feed.feed.store.makePicks(localDate(clock.now())), 2, 'episodes can be picked');
    assert.deepEqual(await feed.api('POST', `/api/items/${episode.id}/open`), { ok: true, asked: true });
    await feed.summarized();
    assert.deepEqual(lines('uv-calls'), ['audio of three']);
    assert.equal((await item(episode.id)).summary_state, 'ready');
  });

  test('a podcast by its page on Apple Podcasts; Spotify says it has no feed', async () => {
    podcast([EPISODES[2]]);
    apple.lookup = `${web.url}/lookup`;
    web.pages.set('/lookup?id=1234567890&entity=podcast', [200, 'application/json', JSON.stringify({ resultCount: 1, results: [{ collectionName: 'Some Podcast', feedUrl: '{web}/podcast.xml' }] })]);
    const added = await feed.api('POST', '/api/sources', { url: 'https://podcasts.apple.com/de/podcast/some-show/id1234567890?i=1000700000000' });
    assert.deepEqual([added.source.kind, added.source.title, added.added], ['podcast', 'Some Podcast', 1]);
    const [source] = (await feed.api('GET', '/api/state')).sources.filter((s: { kind: string }) => s.kind === 'podcast');
    assert.equal(source.url, 'https://podcasts.apple.com/de/podcast/some-show/id1234567890');
    web.pages.set('/lookup?id=999&entity=podcast', [200, 'application/json', '{"resultCount": 0, "results": []}']);
    assert.match((await feed.api('POST', '/api/sources', { url: 'https://podcasts.apple.com/us/podcast/x/id999' }, 502)).error, /names no feed/);
    assert.match((await feed.api('POST', '/api/sources', { url: 'https://open.spotify.com/show/abc' }, 502)).error, /^Spotify doesn't share podcast feeds/);
  });

  test('the page itself loads episode audio only from https hosts', async () => {
    const page = await request(feed.port, 'GET', '/');
    assert.match(String(page.headers['content-security-policy']), /media-src https:;/);
  });
});

describe('saving an episode', () => {
  test('waits for its transcript and summary, and keeps the transcript in the knowledge repo', async (t) => {
    const dir = tempDir(t as never);
    isolateGit(dir);
    const bare = knowledgeRepo(dir);
    const web = await new Web().listen();
    const bin = path.join(dir, 'bin');
    const feed = await new TestFeed(dir).start({ claude: fakeClaude(bin), uv: fakeUv(bin), knowledgeRemote: bare });
    t.after(async () => {
      await feed.stop();
      await web.close();
    });
    web.pages.set('/podcast.xml', [200, 'application/rss+xml', podcastRss([EPISODES[2]])]);
    web.pages.set('/audio/two.mp3', [200, 'audio/mpeg', 'audio of two']);
    // In Discover, so nothing is transcribed before Save.
    await feed.api('POST', '/api/sources', { url: `${web.url}/podcast.xml`, tier: 'discover' });
    const [{ id }] = feed.feed.store.query<{ id: number }>("SELECT id FROM items WHERE title = 'Two'");
    fs.writeFileSync(path.join(bin, 'uv-hold'), '');
    assert.deepEqual(await feed.api('POST', `/api/items/${id}/save`, { note: 'Good one' }), { ok: true, state: 'waiting' });
    for (let i = 0; i < 200 && feed.feed.transcriber.working !== id; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal((await feed.api('GET', '/api/state')).transcripts.working, id);
    assert.equal((await feed.api('GET', `/api/items/${id}`)).save_state, 'waiting');
    fs.unlinkSync(path.join(bin, 'uv-hold'));
    await feed.saved();
    const saved = await feed.api('GET', `/api/items/${id}`);
    assert.equal(saved.save_state, 'saved', saved.save_error);
    const text = knowledgeFile(bare, `AI/${localDate(clock.now())} Two.md`)!;
    assert.ok(text.includes('title: "Two"\nkind: podcast\nsource: "Some Podcast"\n'), text);
    assert.ok(text.includes('\nnote: "Good one"\n'), text);
    assert.ok(text.endsWith('[0:00] Welcome to the show. Today: podcasts. That is all.\n'), text);
  });

  test('one whose transcription failed for good is transcribed again when Save is pressed', async (t) => {
    const dir = tempDir(t as never);
    isolateGit(dir);
    const bare = knowledgeRepo(dir);
    const web = await new Web().listen();
    const bin = path.join(dir, 'bin');
    const feed = await new TestFeed(dir).start({ claude: fakeClaude(bin), uv: fakeUv(bin), knowledgeRemote: bare });
    t.after(async () => {
      await feed.stop();
      await web.close();
    });
    web.pages.set('/podcast.xml', [200, 'application/rss+xml', podcastRss([EPISODES[2]])]);
    web.pages.set('/audio/two.mp3', [200, 'audio/mpeg', 'audio of two']);
    fs.writeFileSync(path.join(bin, 'uv-fail'), '');
    await feed.api('POST', '/api/sources', { url: `${web.url}/podcast.xml` });
    await feed.summarized();
    for (let i = 0; i < MAX_ATTEMPTS - 1; i++) {
      await feed.api('POST', '/api/sync');
      await feed.summarized();
    }
    const [{ id }] = feed.feed.store.query<{ id: number }>("SELECT id FROM items WHERE title = 'Two'");
    assert.equal((await feed.api('GET', `/api/items/${id}`)).summary_state, 'failed');
    fs.unlinkSync(path.join(bin, 'uv-fail')); // the cause is gone
    await feed.api('POST', `/api/items/${id}/save`, {});
    await feed.saved();
    const saved = await feed.api('GET', `/api/items/${id}`);
    assert.deepEqual([saved.summary_state, saved.save_state], ['ready', 'saved'], saved.save_error);
  });

  test('one in Following, saved and marked read while it waits for Whisper, goes first and is saved', async (t) => {
    const dir = tempDir(t as never);
    isolateGit(dir);
    const bare = knowledgeRepo(dir);
    const web = await new Web().listen();
    const bin = path.join(dir, 'bin');
    const feed = await new TestFeed(dir).start({ claude: fakeClaude(bin), uv: fakeUv(bin), knowledgeRemote: bare });
    t.after(async () => {
      await feed.stop();
      await web.close();
    });
    const episodes = EPISODES.slice(1); // Three, Two, One: none with its own transcript
    web.pages.set('/podcast.xml', [200, 'application/rss+xml', podcastRss(episodes)]);
    for (const [, slug] of episodes) web.pages.set(`/audio/${slug}.mp3`, [200, 'audio/mpeg', `audio of ${slug}`]);
    fs.writeFileSync(path.join(bin, 'uv-hold'), '');
    await feed.api('POST', '/api/sources', { url: `${web.url}/podcast.xml` });
    const ids = Object.fromEntries(feed.feed.store.query<{ id: number; title: string }>('SELECT id, title FROM items').map((i) => [i.title, i.id]));
    // Whisper works on the newest episode; Two and One wait behind it.
    for (let i = 0; i < 200 && feed.feed.transcriber.working !== ids.Three; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(feed.feed.transcriber.working, ids.Three);
    await feed.api('POST', `/api/items/${ids.One}/save`, {});
    await feed.api('POST', `/api/items/${ids.One}/read`, { read: true });
    fs.unlinkSync(path.join(bin, 'uv-hold'));
    await feed.saved();
    assert.deepEqual(fs.readFileSync(path.join(bin, 'uv-calls'), 'utf8').split('\n').filter(Boolean), ['audio of three', 'audio of one', 'audio of two']);
    const saved = await feed.api('GET', `/api/items/${ids.One}`);
    assert.deepEqual([saved.summary_state, saved.save_state], ['ready', 'saved'], saved.save_error);
  });
});
