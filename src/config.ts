// Settings of the server, from flags or the environment (flags win).

import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { DEFAULT_WHISPER_MODEL, DEFAULT_WHISPER_THREADS } from './transcriber.ts';

export const DEFAULT_PORT = 47230;
export const DEFAULT_SYNC_MINUTES = 60;
export const DEFAULT_KNOWLEDGE_REMOTE = 'git@github.com:simonmcschubert/knowledge.git';

export interface Config {
  port: number;
  dataDir: string;
  dev: boolean; // allows localhost and needs no Tailscale login
  publicOrigin: string | null; // as the browser sees Feed, e.g. https://minis-1.example.ts.net:8443; null: http://localhost:<port> (--dev)
  owner: string | null; // the Tailscale login allowed in, e.g. someone@github
  syncMinutes: number; // 0: sync only on start and when asked
  knowledgeDir: string; // the clone of the knowledge repo that Save writes to
  knowledgeRemote: string | null; // cloned when the clone is missing; null: never (--dev without one)
  updates: boolean; // the Update button pulls main and restarts the service (deploy/deploy)
  whisperModel: string; // the Whisper model that transcribes podcast episodes
  whisperThreads: number; // the processor threads it may use
}

export class ConfigError extends Error {}

const USAGE = `Usage: node src/server.ts [options]

  --port N             port on 127.0.0.1 (FEED_PORT, default ${DEFAULT_PORT})
  --data DIR           data directory (FEED_DATA, default ~/.local/state/feed)
  --public-origin URL  Feed's address in the browser (FEED_PUBLIC_ORIGIN)
  --owner LOGIN        the Tailscale login allowed in (FEED_OWNER)
  --sync-every MIN     minutes between syncs, 0 for none (FEED_SYNC_MINUTES, default ${DEFAULT_SYNC_MINUTES})
  --knowledge-dir DIR  the clone Save writes to (FEED_KNOWLEDGE_DIR, default DATA/knowledge)
  --knowledge-remote URL
                       cloned into it when missing (FEED_KNOWLEDGE_REMOTE, default
                       ${DEFAULT_KNOWLEDGE_REMOTE}; with --dev none)
  --updates            the Update button in Settings runs deploy/deploy: pulls main and
                       restarts the service (FEED_UPDATES=1; deploy/feed.service sets it)
  --whisper-model M    the Whisper model for podcast transcripts (FEED_WHISPER_MODEL,
                       default ${DEFAULT_WHISPER_MODEL})
  --whisper-threads N  processor threads Whisper may use (FEED_WHISPER_THREADS, default ${DEFAULT_WHISPER_THREADS})
  --dev                development: localhost allowed, no Tailscale login needed (FEED_DEV=1)`;

function stateDir(env: NodeJS.ProcessEnv): string {
  const base = env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state');
  return path.join(base, 'feed');
}

function number(value: string, name: string, min: number, max: number): number {
  if (!/^\d+$/.test(value) || Number(value) < min || Number(value) > max) throw new ConfigError(`${name} must be a whole number from ${min} to ${max}`);
  return Number(value);
}

/** The origin (scheme://host[:port]) of an address; throws ConfigError. */
export function originOf(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigError(`Not an address: ${value}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new ConfigError(`Not an http(s) address: ${value}`);
  return url.origin;
}

export function parseConfig(argv: string[], env: NodeJS.ProcessEnv = process.env): Config | 'help' {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        port: { type: 'string' },
        data: { type: 'string' },
        'public-origin': { type: 'string' },
        owner: { type: 'string' },
        'sync-every': { type: 'string' },
        'knowledge-dir': { type: 'string' },
        'knowledge-remote': { type: 'string' },
        updates: { type: 'boolean' },
        'whisper-model': { type: 'string' },
        'whisper-threads': { type: 'string' },
        dev: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
      strict: true,
      allowPositionals: false,
    }).values;
  } catch (error) {
    throw new ConfigError(`${(error as Error).message}\n\n${USAGE}`);
  }
  if (parsed.help) return 'help';
  const yes = (value: string | undefined) => ['1', 'true', 'yes'].includes((value ?? '').toLowerCase());
  const dev = parsed.dev ?? yes(env.FEED_DEV);
  const updates = parsed.updates ?? yes(env.FEED_UPDATES);
  const port = number(parsed.port ?? env.FEED_PORT ?? String(DEFAULT_PORT), 'The port', 0, 65535);
  const syncMinutes = number(parsed['sync-every'] ?? env.FEED_SYNC_MINUTES ?? String(DEFAULT_SYNC_MINUTES), 'The minutes between syncs', 0, 10080);
  const dataDir = path.resolve(parsed.data ?? env.FEED_DATA ?? stateDir(env));
  const origin = parsed['public-origin'] ?? env.FEED_PUBLIC_ORIGIN ?? '';
  const owner = (parsed.owner ?? env.FEED_OWNER ?? '').trim() || null;
  const knowledgeDir = path.resolve(parsed['knowledge-dir'] || env.FEED_KNOWLEDGE_DIR || path.join(dataDir, 'knowledge'));
  // A dev server clones nothing by itself, so it never pushes to the real repo by accident.
  const knowledgeRemote = (parsed['knowledge-remote'] ?? env.FEED_KNOWLEDGE_REMOTE ?? (dev ? '' : DEFAULT_KNOWLEDGE_REMOTE)).trim() || null;
  const whisperModel = (parsed['whisper-model'] ?? env.FEED_WHISPER_MODEL ?? '').trim() || DEFAULT_WHISPER_MODEL;
  if (!/^[\w./-]+$/.test(whisperModel)) throw new ConfigError('The Whisper model is a name such as large-v3-turbo');
  const whisperThreads = number(parsed['whisper-threads'] ?? env.FEED_WHISPER_THREADS ?? String(DEFAULT_WHISPER_THREADS), 'The Whisper threads', 1, 256);
  if (!dev && !origin) throw new ConfigError(`Set --public-origin (or FEED_PUBLIC_ORIGIN), or run with --dev.\n\n${USAGE}`);
  if (!dev && !owner) throw new ConfigError(`Set --owner (or FEED_OWNER) to the Tailscale login allowed in, or run with --dev.\n\n${USAGE}`);
  return {
    port,
    dataDir,
    dev,
    publicOrigin: origin ? originOf(origin) : null,
    owner,
    syncMinutes,
    knowledgeDir,
    knowledgeRemote,
    updates,
    whisperModel,
    whisperThreads,
  };
}

export { USAGE };
