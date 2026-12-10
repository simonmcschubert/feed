// Programs Feed runs: Claude Code for summaries and topics, git for saves,
// Whisper (through uv) for podcast transcripts.
// Each runs with an argument list (never a shell), in its own process group
// (stopped with what it started), with a time limit.

import { spawn, type ChildProcess } from 'node:child_process';

export interface Ran {
  code: number | null;
  out: string;
  err: string;
  timedOut: boolean;
}

export interface RunOptions {
  cwd: string;
  seconds: number; // stopped after this long
  input?: string; // written to its stdin; none: stdin is closed
  env?: NodeJS.ProcessEnv;
  onErr?: (text: string) => void; // stderr as it comes, for progress
}

function stop(child: ChildProcess): void {
  try {
    if (child.pid) process.kill(-child.pid, 'SIGTERM'); // it and what it started
  } catch {
    // gone already
  }
}

/** The programs one worker runs, one or more at a time; close() stops them
 * (the server stopping). */
export class Processes {
  closed = false;
  private children = new Set<ChildProcess>();

  /** Runs a program to its end. Rejects when it cannot start. */
  run(command: string, args: string[], options: RunOptions): Promise<Ran> {
    return new Promise((resolve, reject) => {
      let child: ChildProcess;
      try {
        child = spawn(command, args, {
          cwd: options.cwd,
          stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
          detached: true,
          env: options.env ?? process.env,
        });
      } catch (error) {
        reject(error);
        return;
      }
      this.children.add(child);
      if (this.closed) stop(child);
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        stop(child);
      }, options.seconds * 1000);
      child.stdout?.on('data', (chunk: Buffer) => out.push(chunk));
      child.stderr?.on('data', (chunk: Buffer) => {
        err.push(chunk);
        options.onErr?.(chunk.toString('utf8'));
      });
      child.stdin?.on('error', () => {}); // it may exit before reading everything
      child.on('error', (error) => {
        clearTimeout(timer);
        this.children.delete(child);
        reject(error);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        this.children.delete(child);
        resolve({ code, out: Buffer.concat(out).toString('utf8'), err: Buffer.concat(err).toString('utf8'), timedOut });
      });
      if (options.input !== undefined) child.stdin?.end(options.input);
    });
  }

  close(): void {
    this.closed = true;
    for (const child of this.children) stop(child);
  }
}

/** The last line a program wrote that says something. */
export function lastLine(output: string): string {
  const lines = output.split('\n').map((line) => line.trim()).filter(Boolean);
  return lines.at(-1) ?? '';
}
