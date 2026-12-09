import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { atTime, isAppLink, linkAttributes, loadOpenInApps, prepareLinks, saveOpenInApps } from '../app/links.mjs';

test('YouTube videos and X links are app links; everything else opens in a tab', () => {
  for (const url of ['https://www.youtube.com/watch?v=aaa&t=245s', 'https://m.youtube.com/watch?v=aaa', 'https://youtu.be/aaa', 'https://www.youtube.com/live?v=x',
    'https://x.com/someone/status/123', 'https://www.x.com/someone', 'https://twitter.com/someone/status/123', 'https://mobile.twitter.com/a']) {
    assert.ok(isAppLink(url), url);
  }
  for (const url of ['https://www.youtube.com/@theo', 'https://x.com.example/someone', 'https://notx.com/', 'https://help.x.com/en',
    'https://example.com/watch?v=aaa', 'mailto:team@example.com', 'javascript:alert(1)', 'not a url']) {
    assert.ok(!isAppLink(url), url);
  }
});

test('with the switch on, app links become feed-open: links with the whole address encoded', () => {
  const video = atTime('https://www.youtube.com/watch?v=abcdefghijk', 245);
  assert.equal(video, 'https://www.youtube.com/watch?v=abcdefghijk&t=245s');
  assert.deepEqual(linkAttributes(video, true), { href: 'feed-open:https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3Dabcdefghijk%26t%3D245s' });
  assert.equal(decodeURIComponent(linkAttributes(video, true).href.slice('feed-open:'.length)), video);
  assert.deepEqual(linkAttributes(video, false), { href: video, target: '_blank', rel: 'noopener noreferrer' });
  assert.deepEqual(linkAttributes('https://example.com/a', true), { href: 'https://example.com/a', target: '_blank', rel: 'noopener noreferrer' });
});

test('the links in an article', () => {
  const { document } = new JSDOM('<div><a href="https://x.com/a/status/1">post</a> <a href="https://example.com/">site</a> <a>no address</a></div>').window;
  const root = document.querySelector('div');
  prepareLinks(root, true);
  assert.equal(root.innerHTML, '<a href="feed-open:https%3A%2F%2Fx.com%2Fa%2Fstatus%2F1">post</a> <a href="https://example.com/" target="_blank" rel="noopener noreferrer">site</a> <a>no address</a>');
  prepareLinks(root, false);
  assert.equal(root.querySelector('a').getAttribute('href'), 'feed-open:https%3A%2F%2Fx.com%2Fa%2Fstatus%2F1', 'only applied once, on a fresh article');
});

test('the switch is kept per device, and off when the browser keeps nothing', () => {
  const kept = new Map();
  const storage = { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, v), removeItem: (k) => kept.delete(k) };
  assert.equal(loadOpenInApps(storage), false);
  assert.equal(saveOpenInApps(storage, true), true);
  assert.equal(loadOpenInApps(storage), true);
  saveOpenInApps(storage, false);
  assert.equal(loadOpenInApps(storage), false);
  const broken = { getItem() { throw new Error('SecurityError'); }, setItem() { throw new Error('QuotaExceededError'); }, removeItem() { throw new Error('x'); } };
  assert.equal(loadOpenInApps(broken), false);
  assert.equal(saveOpenInApps(broken, true), false);
  assert.equal(loadOpenInApps(null), false);
});
