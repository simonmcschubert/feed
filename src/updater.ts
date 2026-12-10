// The Update button of Settings: which version of Feed runs, whether main
// has newer commits, and the update itself. Feed runs from a git checkout
// (~/.local/share/feed); an update runs deploy/deploy there, as by hand: it
// pulls main, installs the packages and restarts the service, which stops
// this server and starts the new one. The page sees the new version and
// reloads. Only with --updates (FEED_UPDATES=1, which deploy/feed.service
// sets): a development server never pulls its checkout or restarts the
// service.

import path from 'node:path';
import { Processes, type Ran } from './process.ts';
import { gitReason } from './saver.ts';

export const REPO_DIR = path.resolve(import.meta.dirname, '..');
export const MAX_CHANGES = 20; // commit subjects listed in Settings
const FETCH_SECONDS = 60;
const DEPLOY_SECONDS = 15 * 60;
const KEEP_OUTPUT = 4000; // characters of the deploy's output kept for a failure

export interface Version {
  sha: string;
  short: string;
  subject: string;
  at: number; // the commit's time, in seconds
}

export interface UpdaterOptions {
  enabled: boolean;
  repoDir?: string;
  deploy?: string; // the script an update runs; default deploy/deploy of the checkout
  log: (line: string) => void;
}

const now = () => Math.floor(Date.now() / 1000);

/** Why deploy/deploy failed: npm's first line that says so (not its error
 * code, nor where its log is), else git's line, else the last line. */
export function deployReason(ran: Pick<Ran, 'err' | 'out' | 'code'>): string {
  const lines = `${ran.err}\n${ran.out}`.split('\n').map((line) => line.trim());
  return lines.find((line) => /^npm (error|ERR!) (?!code\b|errno\b|A complete log\b)\S/.test(line)) ?? gitReason(ran);
}

/** The checkout's version, update check and update. */
export class Updater {
  readonly enabled: boolean;
  readonly repoDir: string;
  readonly deploy: string;
  running: Version | null = null; // the version this server runs: HEAD when it started
  checking = false;
  checkedAt: number | null = null;
  behind: number | null = null; // commits on main this server does not run
  changes: { short: string; subject: string }[] = [];
  blocked = ''; // why an update cannot run now
  updating = false;
  checkError = ''; // of the last check
  updateError = ''; // of the last update; a check after it keeps it
  output = ''; // the end of a failed update's output
  private processes = new Processes();
  private checked: Promise<void> | null = null;
  private log: (line: string) => void;

  constructor(options: UpdaterOptions) {
    this.enabled = options.enabled;
    this.repoDir = options.repoDir ?? REPO_DIR;
    this.deploy = options.deploy ?? path.join(this.repoDir, 'deploy', 'deploy');
    this.log = options.log;
  }

  private git(args: string[], seconds = 15): Promise<Ran> {
    return this.processes.run('git', args, { cwd: this.repoDir, seconds, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' } });
  }

  /** Reads the version that runs; once, when the server starts. */
  async start(): Promise<void> {
    try {
      const ran = await this.git(['log', '-1', '--format=%H%x00%h%x00%ct%x00%s', 'HEAD']);
      if (ran.code !== 0) return;
      const [sha, short, at, subject] = ran.out.trim().split('\0');
      this.running = { sha, short, subject, at: Number(at) };
    } catch {
      // not a git checkout, or no git
    }
  }

  snapshot() {
    const { enabled, running, checking, checkedAt, behind, changes, blocked, updating, output } = this;
    return { enabled, running, checking, checkedAt, behind, changes, blocked, updating, error: this.checkError || this.updateError, output };
  }

  /** Fetches main and counts the commits this server does not run. One at
   * a time: asked again while it runs, the same check. */
  check(): Promise<void> {
    this.checked ??= this.fetchAndCompare().finally(() => {
      this.checked = null;
    });
    return this.checked;
  }

  private async fetchAndCompare(): Promise<void> {
    this.checking = true;
    try {
      if (!this.running) throw new Error('Feed does not run from a git checkout');
      const fetched = await this.git(['fetch', '--quiet'], FETCH_SECONDS);
      if (fetched.timedOut) throw new Error('git fetch took too long');
      if (fetched.code !== 0) throw new Error(gitReason(fetched));
      const upstream = await this.git(['rev-parse', '--verify', '--quiet', '@{upstream}']);
      if (upstream.code !== 0) throw new Error('The checkout has no branch to pull from');
      const range = `${this.running.sha}..@{upstream}`;
      const [count, log, changed, ahead] = await Promise.all([
        this.git(['rev-list', '--count', range]),
        this.git(['log', `--max-count=${MAX_CHANGES}`, '--format=%h%x00%s', range]),
        this.git(['status', '--porcelain', '--untracked-files=no']),
        this.git(['merge-base', '--is-ancestor', 'HEAD', '@{upstream}']),
      ]);
      if (count.code !== 0 || log.code !== 0) throw new Error(gitReason(count.code !== 0 ? count : log));
      this.behind = Number(count.out.trim());
      this.changes = log.out.split('\n').filter(Boolean).map((line) => {
        const [short, subject] = line.split('\0');
        return { short, subject };
      });
      this.blocked = changed.out.trim() ? 'The checkout on the server has local changes; update it by hand'
        : ahead.code !== 0 ? 'The checkout on the server has commits that are not on main; update it by hand' : '';
      this.checkedAt = now();
      this.checkError = '';
    } catch (error) {
      this.checkError = `The check failed: ${(error as Error).message}`;
      throw error;
    } finally {
      this.checking = false;
    }
  }

  /** Checks, then starts deploy/deploy when main has something new. Its
   * restart stops this server; a deploy that fails before (git pull, npm
   * ci) leaves it running, with the error. The reason it cannot start
   * now, or null when it started. */
  async update(): Promise<string | null> {
    if (!this.enabled) return 'Updates from Feed are off on this server (FEED_UPDATES); run deploy/deploy';
    if (this.updating) return null;
    try {
      await this.check();
    } catch {
      return this.checkError;
    }
    if (this.updating) return null; // started while it checked
    if (!this.behind) return 'Feed is up to date';
    if (this.blocked) return this.blocked;
    this.updating = true;
    this.updateError = '';
    this.output = '';
    this.log(`update: ${this.running!.short} → ${this.changes[0]?.short ?? 'main'} (${this.behind} new), running ${this.deploy}`);
    const done = (error: string, output = '') => {
      this.updateError = error;
      this.output = output.slice(-KEEP_OUTPUT);
      this.updating = false;
      this.log(`update: ${error}${output ? `\n${this.output}` : ''}`);
    };
    this.processes.run(this.deploy, [], { cwd: this.repoDir, seconds: DEPLOY_SECONDS, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }).then((ran) => {
      const output = `${ran.out}${ran.err}`;
      if (ran.timedOut) done('The update failed: it took too long', output);
      // Stopped by a signal: the restart stops it with this server, which
      // is about to stop; it still updates until then.
      else if (ran.code === null) this.log('update: the deploy was stopped; Feed restarts');
      // The deploy ended and this server still runs (a script that does
      // not restart it): it runs the old version.
      else if (ran.code === 0) done('The update ran, but Feed did not restart; restart it: systemctl --user restart feed', output);
      else done(`The update failed: ${deployReason(ran)}`, output);
    }, (error) => done(`The update failed: ${(error as Error).message}`));
    return null;
  }

  close(): void {
    this.processes.close();
  }
}
