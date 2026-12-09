// Transcripts of YouTube videos, from their captions. YouTube's web player
// now needs a token for its captions; the player of its Android app does
// not, so Feed asks as that app does (as youtube-transcript-api and yt-dlp
// do too). YouTube changes these details now and then.

import { FetchError, YOUTUBE_HOSTS, fetchUrl } from './fetch.ts';
import { MAX_FEED, MAX_PAGE } from './feeds.ts';

export const youtube = {
  player: 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false',
  client: { clientName: 'ANDROID', clientVersion: '20.10.38', hl: 'en' },
};
export const PARAGRAPH_SECONDS = 30; // a transcript paragraph ends with a sentence after this

export type Paragraph = [number, string];
export interface Transcript {
  language: string;
  auto: boolean; // auto-generated captions
  paragraphs: Paragraph[];
}

/** The id of a YouTube video from its address; null for anything else. */
export function videoId(url: string): string | null {
  let parts: URL;
  try {
    parts = new URL(url);
  } catch {
    return null;
  }
  const host = parts.hostname.toLowerCase();
  let found = '';
  if (host === 'youtu.be') found = parts.pathname.replace(/^\/+|\/+$/g, '');
  else if (YOUTUBE_HOSTS.has(host)) found = parts.searchParams.get('v') ?? '';
  else return null;
  return /^[\w-]{11}$/.test(found) ? found : null;
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The captions to read, from YouTube's answer about a video: those its
 * player picks for the video's own audio, else the auto-generated ones,
 * else the first. null for a video without captions. */
export function captionTrack(player: unknown): Json | null {
  const captions = isObject(player) && isObject(player.captions) ? player.captions.playerCaptionsTracklistRenderer : null;
  if (!isObject(captions)) return null;
  const tracks = captions.captionTracks;
  if (!Array.isArray(tracks) || !tracks.length) return null;
  const audioTracks = captions.audioTracks;
  if (Array.isArray(audioTracks)) {
    const audio = audioTracks[typeof captions.defaultAudioTrackIndex === 'number' ? captions.defaultAudioTrackIndex : 0];
    if (isObject(audio) && typeof audio.defaultCaptionTrackIndex === 'number') {
      const picked = tracks[audio.defaultCaptionTrackIndex];
      if (picked !== undefined) return picked as Json;
    }
  }
  return (tracks.find((t) => isObject(t) && t.kind === 'asr') ?? tracks[0]) as Json;
}

/** Caption lines (YouTube's json3 events) joined into paragraphs. A
 * paragraph ends with the first sentence that ends PARAGRAPH_SECONDS after
 * it began, or at twice that: auto-generated captions may have no full stops. */
export function paragraphs(events: unknown[]): Paragraph[] {
  const found: Paragraph[] = [];
  let start: number | null = null;
  let lines: string[] = [];
  for (const event of events) {
    if (!isObject(event)) continue;
    const segs = Array.isArray(event.segs) ? event.segs : [];
    const text = segs.map((s) => (isObject(s) && typeof s.utf8 === 'string' ? s.utf8 : '')).join('').split(/\s+/).filter(Boolean).join(' ');
    if (!text) continue;
    const seconds = Math.floor(Number(event.tStartMs ?? 0) / 1000);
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

/** A YouTube video's transcript, from its captions. Throws FetchError, also
 * for a video that has no captions (yet). */
export async function fetchTranscript(url: string): Promise<Transcript> {
  const id = videoId(url);
  if (!id) throw new FetchError('Not a YouTube video');
  const body = Buffer.from(JSON.stringify({ context: { client: youtube.client }, videoId: id }));
  const answer = await fetchUrl(youtube.player, MAX_PAGE, { accept: 'application/json', data: body });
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
  const captions = await fetchUrl(captionUrl.href, MAX_FEED, { accept: 'application/json' });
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
