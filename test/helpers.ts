// Stand-ins for the tests: the web (a local HTTP server), Claude Code (a
// script), and Feed itself, started in this process.

import { execFileSync } from 'node:child_process';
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
// CLAUDE_CONFIG_DIR to config. Each call adds its model to calls and its
// role to roles. The roles other than a summary go by the system prompt
// (or, for topic, Haiku): topic (a save's topic and tags), score (Discover),
// draft and suggest (the profile). Each writes <role>-args and
// <role>-prompt, answers what the file <role> says, else a default (score:
// every item in the prompt's JSON, 95 - 5 × its number, outside the profile
// when its number is a multiple of 5), fails with <role>-fail (once with
// <role>-fail-once, which it then removes), and while <role>-hold is there,
// waits (after writing its prompt) to answer or fail.
const FAKE_CLAUDE = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const dir = path.dirname(fs.realpathSync(process.argv[1]));
const file = (name) => path.join(dir, name);
const args = process.argv.slice(2);
const model = args[args.indexOf('--model') + 1];
const system = args[args.indexOf('--system-prompt') + 1] || '';
const role = system.startsWith('You score') ? 'score' : system.startsWith('You draft') ? 'draft'
  : system.startsWith('You keep the interest profile') ? 'suggest' : model === 'claude-haiku-5-5' ? 'topic' : 'summary';
const named = (name) => (role === 'summary' ? name : role + '-' + name);
fs.writeFileSync(file(named('args')), args.join('\\n') + '\\n');
fs.writeFileSync(file('cwd'), process.cwd());
fs.writeFileSync(file('config'), process.env.CLAUDE_CONFIG_DIR || '');
const input = [];
process.stdin.on('data', (c) => input.push(c));
process.stdin.on('end', () => {
  const prompt = Buffer.concat(input);
  fs.writeFileSync(file(named('prompt')), prompt);
  fs.appendFileSync(file('calls'), model + '\\n');
  fs.appendFileSync(file('roles'), role + '\\n');
  const once = file(role + '-fail-once');
  const failed = () => {
    if (fs.existsSync(once)) {
      fs.unlinkSync(once);
      return true;
    }
    return fs.existsSync(file('fail')) || fs.existsSync(file(role + '-fail'));
  };
  const given = (name, otherwise) => (fs.existsSync(file(name)) ? fs.readFileSync(file(name), 'utf8') : otherwise());
  const text = role === 'summary' ? fs.readFileSync(file('answer'), 'utf8')
    : role === 'topic' ? given('topic', () => '{"topic": "AI", "tags": ["agents"]}')
    : role === 'score' ? given('score', () => JSON.stringify(JSON.parse(prompt.toString().split('\\n\\n')[1]).items.map(({ id: n }) =>
      ({ id: n, score: 95 - 5 * n, reason: 'Reason ' + n, fits_profile: n % 5 !== 0 }))))
    : role === 'draft' ? given('draft', () => '## More of\\n- AI agents\\n\\n## Less of\\n- Crypto')
    : given('suggest', () => JSON.stringify({ profile: '## More of\\n- AI agents\\n- Evals\\n\\n## Less of\\n- Crypto', reason: 'Liked two posts on evals' }));
  const answer = () => {
    if (failed()) {
      console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: 'Not logged in · Please run /login' }));
      process.exit(1);
    }
    console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: text }));
  };
  const hold = file(role + '-hold');
  const held = () => (fs.existsSync(hold) ? setTimeout(held, 20) : answer());
  if (fs.existsSync(file('slow'))) {
    fs.writeFileSync(file('pid'), String(process.pid));
    setTimeout(answer, 30000);
  } else {
    held();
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

// Stands in for uv running whisper/transcribe.py: answers as the script
// does, with the segments in the file segments next to it (JSON), and
// writes its arguments to uv-args and calls to uv-calls. With uv-fail it
// fails as Whisper does; with uv-hold it waits while that file is there.
const FAKE_UV = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const dir = path.dirname(fs.realpathSync(process.argv[1]));
const file = (name) => path.join(dir, name);
const args = process.argv.slice(2);
fs.writeFileSync(file('uv-args'), args.join('\\n') + '\\n');
const audio = args.at(-1);
fs.appendFileSync(file('uv-calls'), fs.readFileSync(audio, 'utf8') + '\\n');
const answer = () => {
  if (fs.existsSync(file('uv-fail'))) {
    process.stderr.write('progress 10 100\\nRuntimeError: Whisper broke\\n');
    process.exit(1);
  }
  process.stderr.write('progress 50 100\\nprogress 100 100\\n');
  const segments = fs.existsSync(file('segments')) ? JSON.parse(fs.readFileSync(file('segments'), 'utf8'))
    : [[0.5, 'Welcome to the show.'], [12, 'Today: podcasts.'], [40.2, 'That is all.']];
  process.stdout.write(JSON.stringify({ language: 'en', duration: 60, segments }));
};
const held = () => (fs.existsSync(file('uv-hold')) ? setTimeout(held, 20) : answer());
held();
`;

export function fakeUv(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const bin = path.join(dir, 'uv');
  fs.writeFileSync(bin, FAKE_UV, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type": "commonjs"}');
  return bin;
}

/** A podcast's RSS feed: [title, slug, date, transcript (or none)]; each
 * episode's audio is at {web}/audio/<slug>.mp3. */
export function podcastRss(items: [string, string, string, string?][], title = 'Some Podcast'): string {
  const entries = items.map(([t, slug, date, transcript]) =>
    `<item><title>${t}</title><link>{web}/episodes/${slug}</link><guid isPermaLink="false">ep-${slug}</guid>` +
    `<pubDate>${date}</pubDate><description><![CDATA[<p>Show notes of ${t}.</p>]]></description>` +
    `<enclosure url="{web}/audio/${slug}.mp3" length="1234" type="audio/mpeg"/><itunes:duration>58:30</itunes:duration>` +
    (transcript ? `<podcast:transcript url="{web}/transcripts/${slug}.vtt" type="text/vtt"/>` : '') + '</item>').join('');
  return '<?xml version="1.0"?><rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:podcast="https://podcastindex.org/namespace/1.0">' +
    `<channel><title>${title}</title><link>{web}/</link>${entries}</channel></rss>`;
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
  uv: string | null = null; // a stand-in for uv (fakeUv), else no Whisper
  knowledgeRemote: string | null = null;

  constructor(dir: string) {
    this.dir = dir;
  }

  async start(options: { claude?: string | null; uv?: string | null; dev?: boolean; publicOrigin?: string | null; owner?: string | null; appDir?: string; knowledgeRemote?: string | null; updates?: boolean; repoDir?: string; deploy?: string } = {}): Promise<this> {
    network.allowPrivate = true;
    if (options.claude !== undefined) this.claude = options.claude;
    if (options.uv !== undefined) this.uv = options.uv;
    if (options.knowledgeRemote !== undefined) this.knowledgeRemote = options.knowledgeRemote;
    this.feed = await start(
      {
        port: 0, dataDir: path.join(this.dir, 'data'), dev: options.dev ?? true, publicOrigin: options.publicOrigin ?? null,
        owner: options.owner ?? null, syncMinutes: 0, knowledgeDir: path.join(this.dir, 'knowledge'), knowledgeRemote: this.knowledgeRemote,
        updates: options.updates ?? false,
        whisperModel: 'tiny', whisperThreads: 1,
      },
      { findClaude: () => this.claude, findUv: () => this.uv, log: (line) => this.logs.push(line), syncOnStart: false, appDir: options.appDir, repoDir: options.repoDir, deploy: options.deploy },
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

  /** The state once the summaries asked for are made, or have failed
   * (after the transcripts they wait for). */
  async summarized(): Promise<any> {
    for (let i = 0; i < 10 && (this.feed.transcriber.running || this.feed.summarizer.running); i++) {
      await this.feed.transcriber.idle();
      await this.feed.summarizer.idle();
    }
    return this.api('GET', '/api/state');
  }

  /** The state once the saves that can be made now are made, or have
   * failed, with the summaries they wait for. */
  async saved(): Promise<any> {
    for (let i = 0; i < 10 && (this.feed.transcriber.running || this.feed.summarizer.running || this.feed.saver.running); i++) {
      await this.feed.transcriber.idle();
      await this.feed.summarizer.idle();
      await this.feed.saver.idle();
    }
    return this.api('GET', '/api/state');
  }
}

// --- the knowledge repo: a bare repo on disk stands in for GitHub.

// A clone of the real (private) knowledge repo next to this one, when there
// is one (FEED_TEST_KNOWLEDGE names another place); tests that need it are
// skipped without it, as in CI.
export const KNOWLEDGE_CLONE = path.resolve(process.env.FEED_TEST_KNOWLEDGE || path.join(import.meta.dirname, '..', '..', 'knowledge'));
export const HAS_KNOWLEDGE_CLONE = fs.existsSync(path.join(KNOWLEDGE_CLONE, 'scripts', 'index.mjs'));
export const TOPICS = ['AI', 'Career', 'Data Privacy', 'Economics', 'Entrepreneurship', 'Finance', 'Health', 'IT Security', 'Other', 'Politics'];

// Stands in for the knowledge repo's scripts/index.mjs without its clone:
// lists the items in README.md.
const INDEX_STAND_IN = `import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const lines = ['# Knowledge', ''];
const topics = fs.readdirSync(root).filter((d) => !d.startsWith('.') && d !== 'scripts' && fs.statSync(path.join(root, d)).isDirectory()).sort();
for (const topic of topics) {
  lines.push('## ' + topic, '');
  for (const f of fs.readdirSync(path.join(root, topic)).filter((f) => f.endsWith('.md')).sort()) lines.push('- ' + f.replace(/\\.md$/, ''));
  lines.push('');
}
fs.writeFileSync(path.join(root, 'README.md'), lines.join('\\n'));
console.log('README.md updated');
`;

/** Git with an identity of its own (GIT_CONFIG_GLOBAL), so commits work
 * in CI and never use the machine's. Call once per test file. */
export function isolateGit(dir: string): void {
  const config = path.join(dir, 'gitconfig');
  fs.writeFileSync(config, '[user]\n\tname = Feed Test\n\temail = feed-test@example.com\n[init]\n\tdefaultBranch = main\n');
  process.env.GIT_CONFIG_GLOBAL = config;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
}

export function git(args: string[], cwd?: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** A bare repo seeded as the knowledge repo is: the topic folders, AGENTS.md,
 * scripts/index.mjs (the real one when its clone is there) and README.md.
 * Returns its path. */
export function knowledgeRepo(dir: string): string {
  const bare = path.join(dir, 'knowledge.git');
  git(['init', '--quiet', '--bare', '-b', 'main', bare]);
  const seed = path.join(dir, 'seed');
  git(['clone', '--quiet', bare, seed]);
  git(['checkout', '--quiet', '-B', 'main'], seed);
  for (const topic of TOPICS) {
    fs.mkdirSync(path.join(seed, topic));
    fs.writeFileSync(path.join(seed, topic, '.gitkeep'), '');
  }
  fs.mkdirSync(path.join(seed, 'scripts'));
  if (HAS_KNOWLEDGE_CLONE) {
    fs.copyFileSync(path.join(KNOWLEDGE_CLONE, 'scripts', 'index.mjs'), path.join(seed, 'scripts', 'index.mjs'));
    fs.copyFileSync(path.join(KNOWLEDGE_CLONE, 'AGENTS.md'), path.join(seed, 'AGENTS.md'));
  } else {
    fs.writeFileSync(path.join(seed, 'scripts', 'index.mjs'), INDEX_STAND_IN);
    fs.writeFileSync(path.join(seed, 'AGENTS.md'), '# AGENTS.md\n');
  }
  git(['add', '-A'], seed);
  git(['commit', '--quiet', '-m', 'Start knowledge'], seed);
  execFileSync(process.execPath, ['scripts/index.mjs'], { cwd: seed, stdio: 'ignore' });
  git(['add', '-A'], seed);
  git(['commit', '--quiet', '-m', 'Index'], seed);
  git(['push', '--quiet', '-u', 'origin', 'main'], seed);
  return bare;
}

/** A file in the bare repo's main branch; null when it is not there. */
export function knowledgeFile(bare: string, file: string): string | null {
  try {
    return execFileSync('git', ['--git-dir', bare, 'show', `main:${file}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return null;
  }
}

/** The commits of the bare repo's main branch, newest first: "author: subject". */
export function knowledgeLog(bare: string): string[] {
  return git(['--git-dir', bare, 'log', '--format=%an: %s', 'main']).split('\n');
}

// --- the Update button: a bare repo stands in for GitHub, a clone of it for
// Feed's checkout on minis-1, and a script for deploy/deploy.

export interface UpdateRepos {
  origin: string; // GitHub
  checkout: string; // ~/.local/share/feed
  other: string; // where new commits are made and pushed
  deploy: string; // the stand-in for deploy/deploy
  deploys: string; // a line per deploy run
}

/** A commit that changes notes.txt; its sha. */
export function commit(cwd: string, subject: string): string {
  fs.writeFileSync(path.join(cwd, 'notes.txt'), `${subject}\n`, { flag: 'a' });
  git(['add', '-A'], cwd);
  git(['commit', '--quiet', '-m', subject], cwd);
  return git(['rev-parse', 'HEAD'], cwd);
}

/** The repos with one commit, First, on main; call isolateGit first. */
export function updateRepos(dir: string): UpdateRepos {
  const repos = {
    origin: path.join(dir, 'origin.git'), checkout: path.join(dir, 'checkout'), other: path.join(dir, 'other'),
    deploy: path.join(dir, 'deploy'), deploys: path.join(dir, 'deploys'),
  };
  git(['init', '--quiet', '--bare', '-b', 'main', repos.origin]);
  git(['clone', '--quiet', repos.origin, repos.other]);
  git(['checkout', '--quiet', '-B', 'main'], repos.other);
  commit(repos.other, 'First');
  git(['push', '--quiet', '-u', 'origin', 'main'], repos.other);
  git(['clone', '--quiet', repos.origin, repos.checkout]);
  deployScript(repos);
  return repos;
}

/** A stand-in for deploy/deploy: pulls as it does, then writes `output` and
 * exits with `code`; it restarts nothing. */
export function deployScript(repos: UpdateRepos, code = 0, output = ''): void {
  fs.writeFileSync(`${repos.deploy}-output`, output);
  fs.writeFileSync(repos.deploy, `#!/usr/bin/env bash\nset -e\ngit pull --ff-only -q\necho ran >> "${repos.deploys}"\ncat "${repos.deploy}-output" >&2\nexit ${code}\n`, { mode: 0o755 });
}
