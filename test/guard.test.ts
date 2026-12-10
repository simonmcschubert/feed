// Who may use Feed, and the settings of the server.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConfigError, parseConfig } from '../src/config.ts';
import { Guard } from '../src/guard.ts';

const PUBLIC = 'https://minis-1.example.ts.net:8443';
const production = new Guard({ publicOrigin: PUBLIC, owner: 'owner@github', dev: false, port: 47230 });
const dev = new Guard({ publicOrigin: 'http://localhost:8123', owner: null, dev: true, port: 8123 });
const get = { method: 'GET', host: 'minis-1.example.ts.net:8443', origin: undefined, secFetchSite: undefined, login: 'owner@github' };
const post = { ...get, method: 'POST', origin: PUBLIC, secFetchSite: 'same-origin' };

test('production: the public host and the owner, changes only from Feed', () => {
  assert.equal(production.refuse(get), null);
  assert.equal(production.refuse({ ...get, host: 'MINIS-1.example.ts.net:8443' }), null);
  assert.equal(production.refuse(post), null);
  assert.equal(production.refuse({ ...post, secFetchSite: undefined }), null, 'a script, as the export, sends no Sec-Fetch-Site');
  assert.equal(production.refuse({ ...get, host: undefined }), 'Unknown host');
  assert.equal(production.refuse({ ...get, host: 'minis-1.example.ts.net' }), 'Unknown host', 'another port');
  assert.equal(production.refuse({ ...get, host: '127.0.0.1:47230' }), 'Unknown host');
  assert.equal(production.refuse({ ...get, host: 'evil.example' }), 'Unknown host');
  assert.match(production.refuse({ ...get, login: undefined }) ?? '', /owner/);
  assert.match(production.refuse({ ...get, login: 'other@github' }) ?? '', /owner/);
  assert.equal(production.refuse({ ...post, origin: undefined }), 'Unknown origin');
  assert.equal(production.refuse({ ...post, origin: 'https://evil.example' }), 'Unknown origin');
  assert.equal(production.refuse({ ...post, origin: 'null' }), 'Unknown origin');
  assert.equal(production.refuse({ ...get, origin: 'https://evil.example' }), 'Unknown origin', 'a cross-site read with CORS');
  assert.equal(production.refuse({ ...post, secFetchSite: 'cross-site' }), 'Cross-site request');
  assert.equal(production.refuse({ ...post, secFetchSite: 'same-site' }), 'Cross-site request');
  assert.equal(production.refuse({ ...get, secFetchSite: 'cross-site' }), null, 'a link from elsewhere opens the page');
  assert.equal(production.refuse({ ...post, method: 'DELETE' }), null);
  assert.equal(production.refuse({ ...post, method: 'DELETE', origin: undefined }), 'Unknown origin');
});

test('--dev: localhost and 127.0.0.1 on its port, no login needed', () => {
  for (const host of ['localhost:8123', '127.0.0.1:8123']) {
    assert.equal(dev.refuse({ ...get, host, login: undefined }), null);
    assert.equal(dev.refuse({ ...post, host, origin: `http://${host}`, login: undefined }), null);
  }
  assert.equal(dev.refuse({ ...get, host: 'localhost:9999' }), 'Unknown host');
  assert.equal(dev.refuse({ ...post, host: 'localhost:8123', origin: 'http://localhost:9999' }), 'Unknown origin');
});

test('settings from flags and the environment', () => {
  const config = parseConfig(['--public-origin', `${PUBLIC}/`, '--owner', 'owner@github'], { HOME: '/home/x', XDG_STATE_HOME: '/state' });
  assert.deepEqual(config, {
    port: 47230, dataDir: '/state/feed', dev: false, publicOrigin: PUBLIC, owner: 'owner@github', syncMinutes: 60,
    knowledgeDir: '/state/feed/knowledge', knowledgeRemote: 'git@github.com:simonmcschubert/knowledge.git', updates: false,
    whisperModel: 'large-v3-turbo', whisperThreads: 8,
  });
  const fromEnv = parseConfig([], {
    FEED_PUBLIC_ORIGIN: PUBLIC, FEED_OWNER: 'o@github', FEED_PORT: '9000', FEED_SYNC_MINUTES: '15', FEED_DATA: '/d',
    FEED_KNOWLEDGE_DIR: '/k', FEED_KNOWLEDGE_REMOTE: '/srv/knowledge.git', FEED_UPDATES: '1', FEED_WHISPER_MODEL: 'small', FEED_WHISPER_THREADS: '4',
  });
  assert.deepEqual(fromEnv, {
    port: 9000, dataDir: '/d', dev: false, publicOrigin: PUBLIC, owner: 'o@github', syncMinutes: 15, knowledgeDir: '/k', knowledgeRemote: '/srv/knowledge.git', updates: true,
    whisperModel: 'small', whisperThreads: 4,
  });
  assert.equal((parseConfig(['--dev', '--updates'], {}) as { updates: boolean }).updates, true);
  assert.equal((parseConfig(['--port', '1234'], { FEED_PORT: '9000', FEED_DEV: '1' }) as { port: number }).port, 1234, 'flags win');
  const devConfig = parseConfig(['--dev', '--port', '8123', '--data', '/tmp/feed-dev'], {});
  assert.deepEqual(devConfig, {
    port: 8123, dataDir: '/tmp/feed-dev', dev: true, publicOrigin: null, owner: null, syncMinutes: 60, knowledgeDir: '/tmp/feed-dev/knowledge', knowledgeRemote: null, updates: false,
    whisperModel: 'large-v3-turbo', whisperThreads: 8,
  }, 'a dev server clones nothing by itself, nor updates');
  const devRemote = parseConfig(['--dev', '--knowledge-dir', '/tmp/k', '--knowledge-remote', '/tmp/k.git'], {}) as { knowledgeDir: string; knowledgeRemote: string };
  assert.deepEqual([devRemote.knowledgeDir, devRemote.knowledgeRemote], ['/tmp/k', '/tmp/k.git']);
  assert.equal(parseConfig(['--help'], {}), 'help');
  assert.throws(() => parseConfig([], {}), ConfigError, 'without --dev, the public origin is needed');
  assert.throws(() => parseConfig(['--public-origin', PUBLIC], {}), /--owner/);
  assert.throws(() => parseConfig(['--dev', '--port', 'x'], {}), /port/);
  assert.throws(() => parseConfig(['--dev', '--public-origin', 'ftp://x'], {}), /http/);
  assert.throws(() => parseConfig(['--bogus'], {}), ConfigError);
  assert.throws(() => parseConfig(['--dev', '--whisper-threads', '0'], {}), /Whisper threads/);
  assert.throws(() => parseConfig(['--dev', '--whisper-model', 'large; rm -rf'], {}), /Whisper model/);
  assert.equal((parseConfig(['--dev', '--whisper-model', 'Systran/faster-whisper-small'], {}) as { whisperModel: string }).whisperModel, 'Systran/faster-whisper-small');
});
