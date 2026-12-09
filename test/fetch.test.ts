// Fetching only from public addresses.

import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, test } from 'node:test';
import zlib from 'node:zlib';
import { FetchError, fetchUrl, isPublicAddress, network } from '../src/fetch.ts';
import { Web } from './helpers.ts';

const realLookup = network.lookup;
afterEach(() => {
  network.allowPrivate = false;
  network.lookup = realLookup;
});

test('public and other addresses', () => {
  for (const address of ['1.1.1.1', '93.184.216.34', '2606:4700:4700::1111', '::ffff:8.8.8.8']) assert.ok(isPublicAddress(address), address);
  for (const address of [
    '127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '0.0.0.0', '100.100.100.100', // Tailscale
    '100.64.0.1', '224.0.0.1', '255.255.255.255', '::1', '::', 'fe80::1', 'fd7a:115c:a1e0::1', 'fc00::1',
    '::ffff:127.0.0.1', '::ffff:7f00:1', '64:ff9b::10.0.0.1', 'not an address',
  ]) {
    assert.ok(!isPublicAddress(address), address);
  }
});

test('fetching refuses local addresses outside tests', async (t) => {
  const web = await new Web().listen();
  t.after(() => web.close());
  web.pages.set('/feed', [200, 'application/xml', '<rss/>']);
  for (const url of [`${web.url}/feed`, 'http://localhost:1/api/ping', 'http://10.0.0.1/', 'http://[::1]/', 'http://100.101.102.103/', 'ftp://example.com/', 'file:///etc/passwd', 'not a url']) {
    await assert.rejects(fetchUrl(url, 1000), FetchError, url);
  }
  network.allowPrivate = true;
  assert.equal((await fetchUrl(`${web.url}/feed`, 1000)).body.toString(), '<rss/>');
});

test('a redirect to a local address is refused', async (t) => {
  const web = await new Web().listen();
  t.after(() => web.close());
  network.lookup = ((host: string, options: object, callback: (...args: unknown[]) => void) => {
    if (host === 'rebind.example') callback(null, [{ address: '10.0.0.1', family: 4 }]);
    else realLookup(host, options as never, callback as never);
  }) as never;
  web.pages.set('/to-address', [302, 'text/html', 'http://127.0.0.1:1/secret']);
  web.pages.set('/to-name', [302, 'text/html', 'http://rebind.example:1/secret']);
  // The first hop reaches the stand-in server on 127.0.0.1; its answer, the
  // redirect, is followed as from a public site.
  web.onRequest = () => {
    network.allowPrivate = false;
  };
  network.allowPrivate = true;
  await assert.rejects(fetchUrl(`${web.url}/to-address`, 1000), /127.0.0.1 is not a public address/);
  network.allowPrivate = true;
  await assert.rejects(fetchUrl(`${web.url}/to-name`, 1000), /rebind.example is not a public address/);
});

test('the address is checked when connecting, so a name cannot switch to a local one', async (t) => {
  // No look-up before the request: the answer the connection uses is the
  // one checked.
  const web = await new Web().listen();
  t.after(() => web.close());
  web.pages.set('/feed', [200, 'application/xml', '<rss/>']);
  const port = new URL(web.url).port;
  const lookups: string[] = [];
  network.lookup = ((host: string, options: object, callback: (...args: unknown[]) => void) => {
    if (host === 'rebind.example') {
      lookups.push(host);
      callback(null, [{ address: '127.0.0.1', family: 4 }]);
    } else {
      realLookup(host, options as never, callback as never);
    }
  }) as never;
  await assert.rejects(fetchUrl(`http://rebind.example:${port}/feed`, 1000), /rebind.example is not a public address/);
  assert.deepEqual(lookups, ['rebind.example']);
});

test('too large, HTTP errors and redirects', async (t) => {
  const web = await new Web().listen();
  t.after(() => web.close());
  network.allowPrivate = true;
  web.pages.set('/big', [200, 'text/html', 'x'.repeat(2000)]);
  web.pages.set('/moved', [301, 'text/html', '/here']);
  web.pages.set('/here', [200, 'text/html', 'here']);
  await assert.rejects(fetchUrl(`${web.url}/big`, 1000), /Too large/);
  await assert.rejects(fetchUrl(`${web.url}/nothing`, 1000), /HTTP 404 from/);
  const moved = await fetchUrl(`${web.url}/moved`, 1000);
  assert.deepEqual([moved.url, moved.body.toString()], [`${web.url}/here`, 'here']);
});

test('a compressed answer cut off midway fails instead of hanging', async (t) => {
  const half = zlib.gzipSync(Buffer.alloc(200_000, 'feed ')).subarray(0, 2000);
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Encoding': 'gzip', 'Content-Length': '999999' });
    res.write(half, () => setTimeout(() => res.socket?.destroy(), 50));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  network.allowPrivate = true;
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  const hung = new Promise((resolve) => setTimeout(() => resolve('hung'), 3000).unref());
  const outcome = await Promise.race([fetchUrl(url, 1_000_000).then(() => 'ok', (error) => error), hung]);
  assert.ok(outcome instanceof FetchError, String(outcome));
});

test('a malformed redirect fails as a FetchError', async (t) => {
  const web = await new Web().listen();
  t.after(() => web.close());
  web.pages.set('/bad', [302, 'text/plain', 'http://[oops']);
  network.allowPrivate = true;
  await assert.rejects(fetchUrl(`${web.url}/bad`, 1000), FetchError);
});
