// Transcripts of podcast episodes that have none of their own, made on this
// server by Whisper (whisper/transcribe.py, run by uv): one episode at a
// time, at a low priority, in the background. The audio is downloaded for
// it and deleted after. An episode is transcribed when it needs a summary
// (store.ts, WANTS_TRANSCRIPT): new in Following, or asked for (in the
// reader, by opening a Discover item, or by Save). The summarizer follows.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FetchError, fetchUrl } from './fetch.ts';
import { Processes, lastLine } from './process.ts';
import { type Store } from './store.ts';
import { joinLines, type Transcript } from './transcripts.ts';

export const WHISPER_SCRIPT = path.resolve(import.meta.dirname, '..', 'whisper', 'transcribe.py');
export const DEFAULT_WHISPER_MODEL = 'large-v3-turbo';
export const DEFAULT_WHISPER_THREADS = 8;
export const MAX_AUDIO = 1024 * 1024 * 1024; // the largest episode downloaded
const SETUP_SECONDS = 1800; // the first run: uv fetches Python and the packages, Whisper its model
const UNKNOWN_LENGTH = 4 * 3600; // an episode whose feed gives no duration is given this long

// Tests stand in for the download.
export const steps = {
  download: (url: string, file: string) => fetchUrl(url, MAX_AUDIO, { accept: 'audio/*,*/*;q=0.5', file }),
};

export interface WhisperConfig {
  model: string;
  threads: number;
  script?: string; // tests point it elsewhere
}

export class TranscribeError extends Error {
  readonly final: boolean;

  constructor(message: string, final = false) {
    super(message);
    this.final = final; // no use trying again
  }
}

/** uv's command: on PATH, or where its installer puts it, as a service's
 * PATH may leave out ~/.local/bin. null without it. */
export function findUv(): string | null {
  const home = os.homedir();
  const candidates = [
    ...(process.env.PATH ?? '').split(path.delimiter).filter(Boolean).map((dir) => path.join(dir, 'uv')),
    path.join(home, '.local', 'bin', 'uv'),
    path.join(home, '.cargo', 'bin', 'uv'),
  ];
  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // not there
    }
  }
  return null;
}

/** Whisper's answer (transcribe.py's JSON) as a transcript: its segments
 * joined into paragraphs. Throws TranscribeError. */
export function whisperTranscript(output: string): Transcript {
  let answer: unknown;
  try {
    answer = JSON.parse(output);
  } catch {
    throw new TranscribeError(`Whisper's answer could not be read: ${lastLine(output).slice(0, 200) || 'nothing'}`);
  }
  const record = typeof answer === 'object' && answer !== null ? (answer as Record<string, unknown>) : {};
  const segments = Array.isArray(record.segments) ? record.segments : [];
  const lines = segments
    .filter((s): s is [number, string] => Array.isArray(s) && typeof s[0] === 'number' && typeof s[1] === 'string')
    .map(([start, text]) => [start, text] as [number, string]);
  const paragraphs = joinLines(lines);
  if (!paragraphs.length) throw new TranscribeError('Whisper heard no speech in the episode', true);
  return { language: typeof record.language === 'string' ? record.language : '', auto: true, paragraphs, from: 'whisper' };
}

const NICE = '/usr/bin/nice';

/** Transcribes episodes with Whisper, one at a time, in rounds that a sync
 * or an ask starts. A download that fails counts for its episode only; a
 * Whisper that fails ends the round, so one that cannot run is tried again
 * after the next sync, not once for every episode. After MAX_ATTEMPTS an
 * episode waits until it is asked for again. Closing (the server stopping)
 * stops a transcription without counting it. */
export class Transcriber {
  private loop: Promise<void> | null = null;
  private wanted = false;
  private closed = false;
  private processes = new Processes();
  after: () => void = () => {}; // the summarizer's turn, after each transcript
  working: number | null = null; // the episode being transcribed
  progress: number | null = null; // how far, 0 to 1
  error = ''; // why the last transcription failed; '' once one is made
  readonly store: Store;
  readonly find: () => string | null;
  readonly config: WhisperConfig;
  readonly log: (line: string) => void;

  constructor(store: Store, find: () => string | null, config: WhisperConfig, log: (line: string) => void = () => {}) {
    this.store = store;
    this.find = find; // looked up each time, so uv installed later counts
    this.config = config;
    this.log = log;
  }

  get running(): boolean {
    return this.loop !== null;
  }

  snapshot() {
    return {
      whisper: this.find() !== null,
      running: this.running,
      working: this.working,
      progress: this.progress,
      error: this.error,
      model: this.config.model,
      waiting: this.store.waitingTranscriptions(),
    };
  }

  wake(): void {
    if (this.closed) return;
    this.wanted = true;
    if (!this.loop) {
      this.loop = this.work().finally(() => {
        this.loop = null;
      });
    }
  }

  /** Waits for the rounds running now (tests). */
  async idle(): Promise<void> {
    while (this.loop) await this.loop;
  }

  close(): void {
    this.closed = true;
    this.processes.close();
  }

  private async work(): Promise<void> {
    while (this.wanted && !this.closed) {
      this.wanted = false;
      try {
        await this.round();
      } catch (error) {
        this.log(`transcripts failed: ${(error as Error)?.stack ?? error}`);
      }
    }
  }

  /** Transcribes the episodes waiting, until none is left or Whisper fails. */
  private async round(): Promise<void> {
    const uv = this.find();
    const failed: number[] = []; // in this round: tried again after the next sync, not now
    while (uv && !this.closed) {
      const job = this.store.nextTranscription(failed);
      if (!job) return;
      this.working = job.id;
      this.progress = 0;
      const folder = path.join(this.store.dir, 'audio');
      const file = path.join(folder, `${job.id}.audio`);
      const started = Date.now();
      let transcript: Transcript;
      try {
        fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
        try {
          await steps.download(job.audio_url, file);
        } catch (error) {
          if (!(error instanceof FetchError)) throw error;
          if (this.closed) return;
          this.failed(job.id, `The audio could not be downloaded: ${error.message}`, false);
          failed.push(job.id);
          continue; // this episode's; the next may download
        }
        if (this.closed) return;
        transcript = await this.whisper(uv, file, job.duration);
      } catch (error) {
        if (!(error instanceof TranscribeError)) throw error;
        if (this.closed) return; // stopped with the server; tried again next time
        this.failed(job.id, error.message, error.final);
        if (error.final) continue;
        return;
      } finally {
        this.working = null;
        this.progress = null;
        fs.rmSync(file, { force: true });
      }
      if (this.closed) return;
      this.store.transcribed(job.id, transcript);
      this.error = '';
      this.log(`transcribed item ${job.id} (${transcript.language || 'language unknown'}, ${((Date.now() - started) / 60000).toFixed(1)} min)`);
      this.after();
    }
  }

  private failed(id: number, message: string, final: boolean): void {
    this.store.transcriptionFailed(id, message, final);
    this.error = message;
    this.log(`transcription of item ${id} failed: ${message}`);
  }

  /** Runs Whisper on the audio, at a low priority. Throws TranscribeError. */
  private async whisper(uv: string, file: string, duration: number | null): Promise<Transcript> {
    const script = this.config.script ?? WHISPER_SCRIPT;
    const args = ['run', '--quiet', '--script', script, '--model', this.config.model, '--threads', String(this.config.threads), file];
    const [command, all] = fs.existsSync(NICE) ? [NICE, ['-n', '15', uv, ...args]] : [uv, args];
    const seconds = SETUP_SECONDS + (duration ?? UNKNOWN_LENGTH);
    let ran;
    try {
      ran = await this.processes.run(command, all, {
        cwd: os.tmpdir(),
        seconds,
        env: { ...process.env, HF_HUB_DISABLE_TELEMETRY: '1' },
        onErr: (text) => {
          for (const match of text.matchAll(/^progress (\d+) (\d+)$/gm)) {
            const total = Number(match[2]);
            if (total > 0) this.progress = Math.min(1, Number(match[1]) / total);
          }
        },
      });
    } catch (error) {
      throw new TranscribeError(`can't run uv (${uv}): ${(error as Error).message}`);
    }
    const { code, out, err, timedOut } = ran;
    if (timedOut) throw new TranscribeError(`Whisper did not finish within ${Math.round(seconds / 60)} minutes`);
    if (code !== 0) {
      const said = lastLine(err.split('\n').filter((line) => !line.startsWith('progress ')).join('\n'));
      throw new TranscribeError(`Whisper failed: ${said.slice(0, 300) || `exit code ${code}`}`);
    }
    return whisperTranscript(out);
  }
}
