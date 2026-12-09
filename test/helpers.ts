// Stand-ins for the tests: the web (a local HTTP server), Claude Code (a
// script), and Feed itself, started in this process.

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import type { AddressInfo } from 'node:net';
import { start, type Feed } from '../src/feed.ts';
import { network } from '../src/fetch.ts';

export const PNG = Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), Buffer.alloc(32)]);
export const LONG = `<p>${'A paragraph of the article that is long enough to count as full text. '.repeat(20)}</p>`;
export const FULL = `${LONG}<img src="{web}/image.png">`;

export function rss(items: [string, string, string, string][], title = 'Example Letter'): string {
  const entries = items.map(([t, slug, date, body]) =>
    `<item><title>${t}</title><link>{web}/p/${slug}</link><guid>{web}/p/${slug}</guid>` +
    `<pubDate>${date}</pubDate><content:encoded><![CDATA[${body}]]></content:encoded></item>`).join('');
  return '<?xml version="1.0"?><rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">' +
    `<channel><title>${title}</title>${entries}</channel></rss>`;
}

export const FIVE: [string, string, string, string][] = [
  ['Fifth', 'five', 'Fri, 13 Nov 2026 10:00:00 GMT', FULL],
  ['Fourth', 'four', 'Thu, 12 Nov 2026 10:00:00 GMT', FULL],
  ['Third', 'three', 'Wed, 11 Nov 2026 10:00:00 GMT', FULL],
  ['Second', 'two', 'Tue, 10 Nov 2026 10:00:00 GMT', FULL],
  ['First', 'one', 'Mon, 09 Nov 2026 10:00:00 GMT', FULL],
];

export const VIDEO_FEED = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns="http://www.w3.org/2005/Atom">
 <title>Videos</title>
 <author><name>Some Channel</name></author>
 <entry><id>yt:video:abcdefghijk</id><yt:videoId>abcdefghijk</yt:videoId><title>A video with captions</title>
  <link rel="alternate" href="https://www.youtube.com/watch?v=abcdefghijk"/><published>2026-11-13T17:00:00+00:00</published></entry>
</feed>`;

export const YOUTUBE_FEED = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns="http://www.w3.org/2005/Atom">
 <title>Videos</title>
 <author><name>Some Channel</name></author>
 <entry><id>yt:video:aaa</id><yt:videoId>aaa</yt:videoId><title>A long video</title>
  <link rel="alternate" href="https://www.youtube.com/watch?v=aaa"/><published>2026-11-13T17:00:00+00:00</published></entry>
 <entry><id>yt:video:bbb</id><yt:videoId>bbb</yt:videoId><title>A short</title>
  <link rel="alternate" href="https://www.youtube.com/shorts/bbb"/><published>2026-11-12T17:00:00+00:00</published></entry>
</feed>`;

// YouTube's player answer about a video, shortened: captions in German,
// English and auto-generated English; for its audio the player picks English.
export function player(captionsUrl: string, status = 'OK', tracks = true): string {
  const answer: Record<string, unknown> = { playabilityStatus: { status, reason: 'This video is private' } };
  if (tracks) {
    answer.captions = {
      playerCaptionsTracklistRenderer: {
        captionTracks: [
          { baseUrl: `${captionsUrl}&lang=de&fmt=srv3`, languageCode: 'de', vssId: '.de' },
          { baseUrl: `${captionsUrl}&lang=en&fmt=srv3`, languageCode: 'en', vssId: '.en' },
          { baseUrl: `${captionsUrl}&lang=en&kind=asr&fmt=srv3`, languageCode: 'en', kind: 'asr', vssId: 'a.en' },
        ],
        audioTracks: [{ captionTrackIndices: [0, 1, 2], defaultCaptionTrackIndex: 1 }],
        defaultAudioTrackIndex: 0,
      },
    };
  }
  return JSON.stringify(answer);
}

/** Captions in YouTube's json3 format, from [seconds, text] lines. */
export function json3(...lines: [number, string][]): string {
  const events: unknown[] = [{ tStartMs: 0, dDurationMs: 1000 }]; // as YouTube starts them: without text
  for (const [seconds, text] of lines) {
    events.push({ tStartMs: seconds * 1000, dDurationMs: 2000, segs: [{ utf8: text }] });
    events.push({ tStartMs: seconds * 1000 + 1500, segs: [{ utf8: '\n' }] });
  }
  return JSON.stringify({ events });
}

export const CAPTIONS = json3([1, 'Hello and welcome.'], [12, 'Today: transcripts.'], [35, 'They come from the captions.'], [50, 'That is all.']);

type Page = [number, string, string | Buffer];

/** A stand-in for the internet: path -> [status, content type, body].
 * {web} in a body becomes its address. A POST gets the GET's answer; what
 * it sent goes to `posted`. A body starting with gzip's magic is sent
 * compressed; 301 and 302 send the body as Location. */
export class Web {
  pages = new Map<string, Page>();
  posted: [string, string][] = [];
  requests: string[] = [];
  onRequest: ((url: string) => void) | null = null;
  url = '';
  private server: http.Server;

  constructor() {
    this.server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        this.requests.push(req.url ?? '');
        this.onRequest?.(req.url ?? '');
        if (req.method === 'POST') this.posted.push([req.url ?? '', Buffer.concat(chunks).toString('utf8')]);
        const [status, type, raw] = this.pages.get(req.url ?? '') ?? [404, 'text/html', 'not found'];
        const body = typeof raw === 'string' ? Buffer.from(raw.replaceAll('{web}', this.url)) : raw;
        const headers: Record<string, string> = { 'Content-Type': type, 'Content-Length': String(body.length) };
        if (body[0] === 0x1f && body[1] === 0x8b) headers['Content-Encoding'] = 'gzip';
        if (status === 301 || status === 302) headers.Location = body.toString();
        res.writeHead(status, headers);
        res.end(body);
      });
    });
  }

  async listen(): Promise<this> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  close(): Promise<void> {
    this.server.closeAllConnections();
    return new Promise((resolve) => this.server.close(() => resolve()));
  }
}

export const gzip = (text: string | Buffer) => zlib.gzipSync(text);

// Stands in for Claude Code. Files next to it decide what it does: answer is
// what it answers, fail makes it fail as Claude Code does when not logged in,
// slow makes it wait (and write its pid to pid). It writes its arguments to
// args, what it was given to prompt, where it ran to cwd and its
// CLAUDE_CONFIG_DIR to config.
const FAKE_CLAUDE = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const dir = path.dirname(fs.realpathSync(process.argv[1]));
const file = (name) => path.join(dir, name);
fs.writeFileSync(file('args'), process.argv.slice(2).join('\\n') + '\\n');
fs.writeFileSync(file('cwd'), process.cwd());
fs.writeFileSync(file('config'), process.env.CLAUDE_CONFIG_DIR || '');
const input = [];
process.stdin.on('data', (c) => input.push(c));
process.stdin.on('end', () => {
  fs.writeFileSync(file('prompt'), Buffer.concat(input));
  if (fs.existsSync(file('fail'))) {
    console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: 'Not logged in · Please run /login' }));
    process.exit(1);
  }
  const answer = () => console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: fs.readFileSync(file('answer'), 'utf8') }));
  if (fs.existsSync(file('slow'))) {
    fs.writeFileSync(file('pid'), String(process.pid));
    setTimeout(answer, 30000);
  } else {
    answer();
  }
});
`;

export function fakeClaude(dir: string, answer = 'A summary, from [0:12] on.'): string {
  fs.mkdirSync(dir, { recursive: true });
  const bin = path.join(dir, 'claude');
  fs.writeFileSync(bin, FAKE_CLAUDE, { mode: 0o755 });
  // A CommonJS script, whatever the package.json above says.
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type": "commonjs"}');
  fs.writeFileSync(path.join(dir, 'answer'), answer);
  return bin;
}

export function tempDir(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feed-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export interface Response {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  json: any;
}

/** A request to Feed, as its page sends one unless `headers` say otherwise
 * (a header set to undefined is left out). */
export function request(port: number, method: string, urlPath: string, body?: unknown, headers: Record<string, string | undefined> = {}): Promise<Response> {
  const all: Record<string, string | undefined> = { Host: `localhost:${port}` };
  if (method !== 'GET') all.Origin = `http://localhost:${port}`;
  let data: Buffer | undefined;
  if (body !== undefined) {
    data = Buffer.from(JSON.stringify(body));
    all['Content-Type'] = 'application/json';
    all['Content-Length'] = String(data.length);
  }
  Object.assign(all, headers);
  const sent = Object.fromEntries(Object.entries(all).filter(([, v]) => v !== undefined)) as Record<string, string>;
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers: sent, setHost: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const buffer = Buffer.concat(chunks);
        let json: unknown = null;
        try {
          json = JSON.parse(buffer.toString('utf8'));
        } catch {
          // not JSON
        }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: buffer, json });
      });
    });
    req.on('error', reject);
    req.end(data);
  });
}

/** Feed in --dev mode with its own data, the web reachable on 127.0.0.1. */
export class TestFeed {
  feed!: Feed;
  logs: string[] = [];
  dir: string;
  claude: string | null = null;

  constructor(dir: string) {
    this.dir = dir;
  }

  async start(options: { claude?: string | null; dev?: boolean; publicOrigin?: string | null; owner?: string | null; appDir?: string } = {}): Promise<this> {
    network.allowPrivate = true;
    if (options.claude !== undefined) this.claude = options.claude;
    this.feed = await start(
      { port: 0, dataDir: path.join(this.dir, 'data'), dev: options.dev ?? true, publicOrigin: options.publicOrigin ?? null, owner: options.owner ?? null, syncMinutes: 0 },
      { findClaude: () => this.claude, log: (line) => this.logs.push(line), syncOnStart: false, appDir: options.appDir },
    );
    return this;
  }

  async stop(): Promise<void> {
    await this.feed.close();
    network.allowPrivate = false;
  }

  get port() {
    return this.feed.port;
  }

  async api(method: string, urlPath: string, body?: unknown, status = 200): Promise<any> {
    const response = await request(this.port, method, urlPath, body);
    if (response.status !== status) throw new Error(`${method} ${urlPath}: expected ${status}, got ${response.status}: ${response.body.toString()}`);
    return response.json;
  }

  async items(): Promise<any[]> {
    return (await this.api('GET', '/api/state')).items;
  }

  /** The state once the summaries asked for are made, or have failed. */
  async summarized(): Promise<any> {
    await this.feed.summarizer.idle();
    return this.api('GET', '/api/state');
  }
}
