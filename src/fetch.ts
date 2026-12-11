// Fetching from the web, from public addresses only: a feed or an article
// cannot point the server at the local network, the tailnet or this machine.
// Every connection checks the address it connects to, so a host name that
// resolves to a public address first and a local one later cannot get
// through (DNS rebinding). No proxies from the environment.

import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import zlib from 'node:zlib';
import type { LookupFunction } from 'node:net';

export class FetchError extends Error {
  status: number | null; // the HTTP status of a refusal, as 429

  constructor(message: string, status: number | null = null) {
    super(message);
    this.status = status;
  }
}

export const USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
export const TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 10;

export const YOUTUBE_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com']);

// Tests serve their pages from 127.0.0.1 and set allowPrivate; `lookup`
// stands in for DNS in the test of the check on connecting.
export const network = {
  allowPrivate: false,
  lookup: dns.lookup as typeof dns.lookup,
};

// Addresses that are not public (as Python's ipaddress is_global): this
// machine, private networks, Tailscale's 100.64.0.0/10 and fd7a::/48 (in
// fc00::/7), link-local, documentation, multicast and reserved ranges.
const NOT_PUBLIC = new net.BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) {
  NOT_PUBLIC.addSubnet(address, prefix, 'ipv4');
}
for (const [address, prefix] of [
  ['::', 128], ['::1', 128], ['64:ff9b:1::', 48], ['100::', 64], ['2001::', 23], ['2001:db8::', 32],
  ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
] as const) {
  NOT_PUBLIC.addSubnet(address, prefix, 'ipv6');
}

export function isPublicAddress(address: string): boolean {
  const plain = address.split('%')[0];
  const family = net.isIP(plain);
  if (family === 4) return !NOT_PUBLIC.check(plain, 'ipv4');
  if (family !== 6) return false;
  // An IPv4 address written as IPv6 (::ffff:10.0.0.1) or translated by
  // NAT64 (64:ff9b::10.0.0.1) is judged as that IPv4 address.
  const mapped = /^(?:::ffff:|64:ff9b::)(\d+\.\d+\.\d+\.\d+)$/i.exec(plain);
  if (mapped) return isPublicAddress(mapped[1]);
  const hex = /^(?:::ffff:|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(plain);
  if (hex) {
    const high = Number.parseInt(hex[1], 16);
    const low = Number.parseInt(hex[2], 16);
    return isPublicAddress(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
  }
  return !NOT_PUBLIC.check(plain, 'ipv6');
}

// net.connect calls this for host names (not for addresses written as such,
// which checkUrl judges). It refuses the connection when any answer is not
// public.
const publicLookup: LookupFunction = (hostname, options, callback) => {
  network.lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) {
      callback(new FetchError(`Cannot find ${hostname}`), '', 0);
      return;
    }
    const list = addresses as unknown as dns.LookupAddress[];
    if (!list.length) {
      callback(new FetchError(`Cannot find ${hostname}`), '', 0);
      return;
    }
    if (!network.allowPrivate && list.some((a) => !isPublicAddress(a.address))) {
      callback(new FetchError(`${hostname} is not a public address`), '', 0);
      return;
    }
    if ((options as dns.LookupOptions).all) {
      (callback as unknown as (e: null, a: dns.LookupAddress[]) => void)(null, list);
    } else {
      callback(null, list[0].address, list[0].family);
    }
  });
};

function checkUrl(url: URL): void {
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !url.hostname) {
    throw new FetchError(`Not a web address: ${url.href}`);
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host) && !network.allowPrivate && !isPublicAddress(host)) {
    throw new FetchError(`${host} is not a public address`);
  }
}

function parseUrl(value: string, base?: URL): URL {
  try {
    // URL writes non-ASCII characters in the path or query as %XX, as some
    // feeds have them.
    return new URL(value, base);
  } catch {
    throw new FetchError(`Not a web address: ${value}`);
  }
}

export interface Fetched {
  url: string; // the address after redirects
  contentType: string;
  body: Buffer;
}

export interface FetchOptions {
  accept?: string;
  data?: Buffer; // a JSON body to POST
  file?: string; // the body is written to this file (made or replaced), not kept: an episode's audio
}

/** GET url, or POST it JSON; follows redirects. Throws FetchError. */
export async function fetchUrl(address: string, limit: number, { accept = '*/*', data, file }: FetchOptions = {}): Promise<Fetched> {
  let url = parseUrl(address);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    checkUrl(url);
    let result: Answer;
    try {
      result = await request(url, limit, accept, data, file);
    } catch (error) {
      if (error instanceof FetchError) throw error;
      throw new FetchError(`Cannot reach ${url.href}: ${(error as Error)?.message ?? error}`);
    }
    if ('location' in result) {
      url = parseUrl(result.location, url);
      if (result.status === 303 || ((result.status === 301 || result.status === 302) && data)) data = undefined;
      continue;
    }
    return result;
  }
  throw new FetchError(`Too many redirects from ${address}`);
}

type Answer = Fetched | { status: number; location: string };

function request(url: URL, limit: number, accept: string, data: Buffer | undefined, file?: string): Promise<Answer> {
  const headers: Record<string, string> = {
    'User-Agent': USER_AGENT,
    Accept: accept,
    'Accept-Language': 'en',
    'Accept-Encoding': 'gzip, deflate, br',
  };
  if (YOUTUBE_HOSTS.has(url.hostname)) headers.Cookie = 'SOCS=CAI'; // skips Google's cookie consent page in the EU
  if (data) {
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = String(data.length);
  }
  const module = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    let settled = false;
    let sink: fs.WriteStream | null = null;
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      req.destroy();
      sink?.destroy();
      if (error instanceof FetchError) reject(error);
      else reject(new FetchError(`Cannot reach ${url.href}: ${(error as Error)?.message ?? error}`));
    };
    const req = module.request(url, {
      method: data ? 'POST' : 'GET',
      headers,
      lookup: publicLookup,
      agent: false,
      timeout: TIMEOUT_MS,
    }, (response) => {
      const status = response.statusCode ?? 0;
      if (status >= 300 && status < 400 && response.headers.location) {
        response.resume();
        settled = true;
        resolve({ status, location: response.headers.location });
        return;
      }
      if (status < 200 || status >= 300) {
        response.resume();
        fail(new FetchError(`HTTP ${status} from ${url.href}`, status));
        return;
      }
      // The limit counts the unpacked size, too.
      const encoding = String(response.headers['content-encoding'] ?? '').toLowerCase().trim();
      // An answer cut off midway: the unpacker never ends by itself.
      response.on('error', fail);
      response.on('aborted', () => fail(new FetchError(`Cannot reach ${url.href}: the connection closed early`)));
      let stream: NodeJS.ReadableStream = response;
      if (encoding === 'gzip' || encoding === 'x-gzip') stream = response.pipe(zlib.createGunzip());
      else if (encoding === 'deflate') stream = response.pipe(zlib.createInflate());
      else if (encoding === 'br') stream = response.pipe(zlib.createBrotliDecompress());
      const chunks: Buffer[] = [];
      let size = 0;
      if (file) {
        sink = fs.createWriteStream(file, { mode: 0o600 });
        sink.on('error', (error) => fail(new FetchError(`Cannot write ${file}: ${error.message}`)));
        sink.on('drain', () => stream.resume());
      }
      stream.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > limit) {
          fail(new FetchError(`Too large: ${url.href}`));
          (stream as NodeJS.ReadableStream & { destroy?: () => void }).destroy?.();
          return;
        }
        if (sink) {
          if (!sink.write(chunk)) stream.pause();
        } else {
          chunks.push(chunk);
        }
      });
      stream.on('error', fail);
      stream.on('end', () => {
        if (settled) return;
        const done = () => {
          if (settled) return;
          settled = true;
          resolve({ url: url.href, contentType: String(response.headers['content-type'] ?? ''), body: Buffer.concat(chunks) });
        };
        if (sink) sink.end(done);
        else done();
      });
    });
    req.on('timeout', () => fail(new FetchError(`Cannot reach ${url.href}: timed out`)));
    req.on('error', fail);
    req.end(data);
  });
}

/** The text of an HTML page, in the character set it names (UTF-8 otherwise). */
export function decodeHtml(data: Buffer, contentType = ''): string {
  let match = /charset=["']?([\w-]+)/i.exec(contentType);
  if (!match) match = /<meta[^>]+charset=["']?([\w-]+)/i.exec(data.subarray(0, 4096).toString('latin1'));
  const charset = match ? match[1] : 'utf-8';
  try {
    return new TextDecoder(charset).decode(data);
  } catch {
    return new TextDecoder('utf-8').decode(data);
  }
}
