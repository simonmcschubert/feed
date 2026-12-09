// Feed's server: node src/server.ts [--dev] [--port N] [--data DIR] ...
// Runs all the time (deploy/feed.service); logs go to stderr (journald).

import { ConfigError, USAGE, parseConfig } from './config.ts';
import { log, start } from './feed.ts';

let config;
try {
  config = parseConfig(process.argv.slice(2));
} catch (error) {
  if (!(error instanceof ConfigError)) throw error;
  process.stderr.write(`feed: ${error.message}\n`);
  process.exit(2);
}
if (config === 'help') {
  process.stdout.write(`${USAGE}\n`);
  process.exit(0);
}

let feed;
try {
  feed = await start(config);
} catch (error) {
  process.stderr.write(`feed: cannot listen on 127.0.0.1:${config.port}: ${(error as Error).message}\n`);
  process.exit(1);
}

const claudeDir = process.env.CLAUDE_CONFIG_DIR || '~/.claude';
log(`Feed on http://127.0.0.1:${feed.port}/ for ${feed.publicOrigin}${config.dev ? ' (dev: localhost allowed, no Tailscale login needed)' : `, owner ${config.owner}`}`);
log(`data: ${feed.store.dir}; ${config.syncMinutes ? `sync every ${config.syncMinutes} min` : 'sync on start and when asked only'}; Claude Code account: ${claudeDir}`);
log(`knowledge: ${config.knowledgeDir}${config.knowledgeRemote ? ` (from ${config.knowledgeRemote})` : ' (not cloned by itself)'}`);

let stopping = false;
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    log(`stopping (${signal})`);
    feed.close().then(() => process.exit(0), (error) => {
      log(`stopping failed: ${(error as Error)?.stack ?? error}`);
      process.exit(1);
    });
  });
}
