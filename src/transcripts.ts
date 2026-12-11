// Transcripts of YouTube videos, from their captions. YouTube's web player
// now needs a token for its captions; the player of its Android app does
// not, so Feed asks as that app does (as youtube-transcript-api and yt-dlp
// do too). YouTube changes these details now and then.

import { FetchError, YOUTUBE_HOSTS, fetchUrl, type FetchOptions, type Fetched } from './fetch.ts';
import { MAX_FEED, MAX_PAGE } from './feeds.ts';

// Tests point these at a stand-in.
export const youtube = {
  player: 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false',
  client: { clientName: 'ANDROID', clientVersion: '20.10.38', hl: 'en' },
  oembed: 'https://www.youtube.com/oembed', // a video's title and channel (links added by hand)
  watch: 'https://www.youtube.com/watch', // a video's page: its date (links added by hand)
};
export const PARAGRAPH_SECONDS = 30; // a transcript paragraph ends with a sentence after this

/** YouTube refuses this network for a while (HTTP 429, Google's "Sorry…
 * your network may be sending automated queries"), for every video. It
 * says nothing about the video, so it does not count as a try (sync.ts). */
export class YouTubeBlocked extends FetchError {
  constructor() {
    super('YouTube is refusing requests from this network for now (HTTP 429, too many requests)', 429);
  }
}

/** fetchUrl, for YouTube: a 429 throws YouTubeBlocked. */
async function askYouTube(url: string, limit: number, options: FetchOptions): Promise<Fetched> {
  try {
    return await fetchUrl(url, limit, options);
  } catch (error) {
    if (error instanceof FetchError && error.status === 429) throw new YouTubeBlocked();
    throw error;
  }
}

export type Paragraph = [number, string];
export interface Transcript {
  language: string;
  auto: boolean; // auto-generated captions, or speech recognition
  paragraphs: Paragraph[];
  // Where it comes from: a video's captions (also when not said), a
  // podcast's own transcript, or Whisper on this server (transcriber.ts).
  from?: 'captions' | 'podcast' | 'whisper';
}

const VIDEO_HOSTS = new Set([...YOUTUBE_HOSTS, 'music.youtube.com', 'youtube-nocookie.com', 'www.youtube-nocookie.com']);

/** The id of a YouTube video from its address (watch?v=, youtu.be/,
 * /shorts/, /live/, /embed/, with or without a time); null for anything
 * else. */
export function videoId(url: string): string | null {
  let parts: URL;
  try {
    parts = new URL(url);
  } catch {
    return null;
  }
  if (parts.protocol !== 'http:' && parts.protocol !== 'https:') return null;
  const host = parts.hostname.toLowerCase();
  let found = '';
  if (host === 'youtu.be' || host === 'www.youtu.be') found = parts.pathname.replace(/^\/+|\/+$/g, '');
  else if (VIDEO_HOSTS.has(host)) found = /^\/(?:shorts|live|embed|v)\/([^/]+)\/?$/.exec(parts.pathname)?.[1] ?? parts.searchParams.get('v') ?? '';
  else return null;
  return /^[\w-]{11}$/.test(found) ? found : null;
}

/** 4:05, or 1:02:30 from an hour on: how transcripts and summaries write a
 * moment in the video. */
export function clockTime(seconds: number): string {
  const total = Math.trunc(seconds);
  const hours = Math.floor(total / 3600);
  const rest = total % 3600;
  const mm = Math.floor(rest / 60);
  const ss = String(rest % 60).padStart(2, '0');
  return hours ? `${hours}:${String(mm).padStart(2, '0')}:${ss}` : `${mm}:${ss}`;
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The captions to read, from YouTube's answer about a video: those in the
 * language of its own audio when its player says that language (a video
 * YouTube dubbed into other languages, each dub with its own auto-generated
 * captions): written before auto-generated, the same tag ("en-US") before
 * another of the language; else those its player picks for its audio; else
 * the auto-generated ones, else the first. null for a video without captions. */
export function captionTrack(player: unknown): Json | null {
  const captions = isObject(player) && isObject(player.captions) ? player.captions.playerCaptionsTracklistRenderer : null;
  if (!isObject(captions)) return null;
  const all: unknown[] = Array.isArray(captions.captionTracks) ? captions.captionTracks : [];
  const tracks = all.filter(isObject);
  if (!tracks.length) return null;
  const audioTracks = Array.isArray(captions.audioTracks) ? captions.audioTracks : [];
  const audio = audioTracks[typeof captions.defaultAudioTrackIndex === 'number' ? captions.defaultAudioTrackIndex : 0];
  // The default audio track is the video's own, named by its language
  // ("en-US.4"); a dub's is not the default.
  const tag = isObject(audio) && typeof audio.audioTrackId === 'string' ? audio.audioTrackId.split('.')[0].toLowerCase() : '';
  if (tag) {
    const code = (t: Json) => String(t.languageCode ?? '').toLowerCase();
    const own = tracks.filter((t) => baseLanguage(code(t)) === baseLanguage(tag));
    const rank = (t: Json) => (t.kind === 'asr' ? 2 : 0) + (code(t) === tag ? 0 : 1);
    if (own.length) return own.reduce((best, t) => (rank(t) < rank(best) ? t : best));
  }
  if (isObject(audio) && typeof audio.defaultCaptionTrackIndex === 'number') {
    const picked = all[audio.defaultCaptionTrackIndex];
    if (isObject(picked)) return picked;
  }
  return tracks.find((t) => t.kind === 'asr') ?? tracks[0];
}

const baseLanguage = (code: string) => code.split('-')[0].toLowerCase();

/** Caption lines (YouTube's json3 events) joined into paragraphs. */
export function paragraphs(events: unknown[]): Paragraph[] {
  const lines: [number, string][] = [];
  for (const event of events) {
    if (!isObject(event)) continue;
    const segs = Array.isArray(event.segs) ? event.segs : [];
    lines.push([Number(event.tStartMs ?? 0) / 1000, segs.map((s) => (isObject(s) && typeof s.utf8 === 'string' ? s.utf8 : '')).join('')]);
  }
  return joinLines(lines);
}

/** Timed lines ([seconds, text]) joined into paragraphs. A paragraph ends
 * with the first sentence that ends PARAGRAPH_SECONDS after it began, or at
 * twice that: auto-generated captions may have no full stops. */
export function joinLines(timed: [number, string][]): Paragraph[] {
  const found: Paragraph[] = [];
  let start: number | null = null;
  let lines: string[] = [];
  for (const [at, raw] of timed) {
    const text = raw.split(/\s+/).filter(Boolean).join(' ');
    if (!text) continue;
    const seconds = Math.max(0, Math.floor(Number.isFinite(at) ? at : 0));
    if (start === null) start = seconds;
    lines.push(text);
    const long = seconds - start;
    if (long >= 2 * PARAGRAPH_SECONDS || (long >= PARAGRAPH_SECONDS && '.?!…'.includes(text.at(-1) ?? ''))) {
      found.push([start, lines.join(' ')]);
      start = null;
      lines = [];
    }
  }
  if (lines.length && start !== null) found.push([start, lines.join(' ')]);
  return found;
}

// --- podcasts' own transcripts (podcast:transcript in their feeds)

/** Seconds from a cue time: 01:02:03.456, 02:03,456 or 2:03. */
function cueSeconds(value: string): number {
  const parts = value.trim().replace(',', '.').split(':');
  return parts.reduce((total, part) => total * 60 + Number.parseFloat(part || '0'), 0);
}

/** Timed lines of a WebVTT or SubRip file: each cue's start and text, without
 * tags (<v Speaker>, <i>) or cue settings. */
export function cueLines(text: string): [number, string][] {
  const lines: [number, string][] = [];
  for (const block of text.replace(/\r\n?/g, '\n').split(/\n{2,}/)) {
    const rows = block.split('\n');
    const at = rows.findIndex((row) => row.includes('-->'));
    if (at < 0) continue;
    const start = cueSeconds(rows[at].split('-->')[0]);
    const words = rows.slice(at + 1).join(' ').replace(/<[^>]*>/g, ' ');
    lines.push([start, unescapeEntities(words)]);
  }
  return lines;
}

function unescapeEntities(text: string): string {
  return text.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&nbsp;/g, ' ');
}

/** Timed lines of a JSON transcript as podcasts publish them
 * (podcastindex.org): {segments: [{startTime, body, speaker}]}. A speaker
 * named in a segment starts its line, when it changes. */
export function jsonLines(data: unknown): [number, string][] {
  const segments = isObject(data) && Array.isArray(data.segments) ? data.segments : [];
  const lines: [number, string][] = [];
  let speaker = '';
  for (const segment of segments) {
    if (!isObject(segment) || typeof segment.body !== 'string') continue;
    const who = typeof segment.speaker === 'string' ? segment.speaker.trim() : '';
    const text = who && who !== speaker ? `${who}: ${segment.body}` : segment.body;
    if (who) speaker = who;
    lines.push([Number(segment.startTime ?? 0), text]);
  }
  return lines;
}

/** A podcast episode's transcript from the file its feed names. Throws
 * FetchError. */
export async function fetchPodcastTranscript(url: string, type: string, language = ''): Promise<Transcript> {
  const file = await fetchUrl(url, MAX_FEED, { accept: `${type},*/*;q=0.5` });
  const text = file.body.toString('utf8').replace(/^\uFEFF/, '');
  let lines: [number, string][];
  if (type === 'application/json') {
    try {
      lines = jsonLines(JSON.parse(text));
    } catch {
      throw new FetchError('The transcript could not be read');
    }
  } else {
    lines = cueLines(text);
  }
  const found = joinLines(lines);
  if (!found.length) throw new FetchError('The transcript is empty');
  return { language, auto: false, paragraphs: found, from: 'podcast' };
}

/** A YouTube video's transcript, from its captions. Throws FetchError, also
 * for a video that has no captions (yet); YouTubeBlocked when YouTube
 * refuses this network. */
export async function fetchTranscript(url: string): Promise<Transcript> {
  const id = videoId(url);
  if (!id) throw new FetchError('Not a YouTube video');
  const body = Buffer.from(JSON.stringify({ context: { client: youtube.client }, videoId: id }));
  const answer = await askYouTube(youtube.player, MAX_PAGE, { accept: 'application/json', data: body });
  let player: Json;
  try {
    player = JSON.parse(answer.body.toString('utf8'));
    if (!isObject(player)) throw new Error('not an object');
  } catch {
    throw new FetchError("YouTube's answer about the video could not be read");
  }
  const status = isObject(player.playabilityStatus) ? player.playabilityStatus : {};
  if (status.status !== 'OK') throw new FetchError(`YouTube says: ${status.reason || status.status || 'not available'}`);
  const track = captionTrack(player);
  if (!isObject(track) || typeof track.baseUrl !== 'string') throw new FetchError('No captions (yet)');
  const captionUrl = new URL(track.baseUrl, youtube.player);
  captionUrl.searchParams.delete('fmt');
  captionUrl.searchParams.append('fmt', 'json3');
  const captions = await askYouTube(captionUrl.href, MAX_FEED, { accept: 'application/json' });
  let found: Paragraph[];
  try {
    const parsed = JSON.parse(captions.body.toString('utf8'));
    found = paragraphs(isObject(parsed) && Array.isArray(parsed.events) ? parsed.events : []);
  } catch {
    throw new FetchError('The captions could not be read');
  }
  if (!found.length) throw new FetchError('The captions are empty');
  return { language: String(track.languageCode ?? ''), auto: track.kind === 'asr', paragraphs: found };
}
