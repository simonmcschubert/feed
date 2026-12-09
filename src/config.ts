// Settings of the server, from flags or the environment (flags win).

import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

export const DEFAULT_PORT = 47230;
export const DEFAULT_SYNC_MINUTES = 60;

export interface Config {
  port: number;
  dataDir: string;
  dev: boolean; // allows localhost and needs no Tailscale login
  publicOrigin: string | null; // as the browser sees Feed, e.g. https://minis-1.example.ts.net:8443; null: http://localhost:<port> (--dev)
  owner: string | null; // the Tailscale login allowed in, e.g. someone@github
  syncMinutes: number; // 0: sync only on start and when asked
}

export class ConfigError extends Error {}

const USAGE = `Usage: node src/server.ts [options]

  --port N             port on 127.0.0.1 (FEED_PORT, default ${DEFAULT_PORT})
  --data DIR           data directory (FEED_DATA, default ~/.local/state/feed)
  --public-origin URL  Feed's address in the browser (FEED_PUBLIC_ORIGIN)
  --owner LOGIN        the Tailscale login allowed in (FEED_OWNER)
  --sync-every MIN     minutes between syncs, 0 for none (FEED_SYNC_MINUTES, default ${DEFAULT_SYNC_MINUTES})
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
  const dev = parsed.dev ?? ['1', 'true', 'yes'].includes((env.FEED_DEV ?? '').toLowerCase());
  const port = number(parsed.port ?? env.FEED_PORT ?? String(DEFAULT_PORT), 'The port', 0, 65535);
  const syncMinutes = number(parsed['sync-every'] ?? env.FEED_SYNC_MINUTES ?? String(DEFAULT_SYNC_MINUTES), 'The minutes between syncs', 0, 10080);
  const dataDir = path.resolve(parsed.data ?? env.FEED_DATA ?? stateDir(env));
  const origin = parsed['public-origin'] ?? env.FEED_PUBLIC_ORIGIN ?? '';
  const owner = (parsed.owner ?? env.FEED_OWNER ?? '').trim() || null;
  if (!dev && !origin) throw new ConfigError(`Set --public-origin (or FEED_PUBLIC_ORIGIN), or run with --dev.\n\n${USAGE}`);
  if (!dev && !owner) throw new ConfigError(`Set --owner (or FEED_OWNER) to the Tailscale login allowed in, or run with --dev.\n\n${USAGE}`);
  return {
    port,
    dataDir,
    dev,
    publicOrigin: origin ? originOf(origin) : null,
    owner,
    syncMinutes,
  };
}

export { USAGE };
