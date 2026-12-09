// Where links open. Every link opens in a new browser tab, except on a
// device where Settings › Links has "Open videos and X links in Omarchy apps"
// on: there, YouTube videos and links to X become feed-open: links, which
// laptop/feed-open opens in Omarchy's YouTube and X web apps. The switch is
// kept per device, in this browser's localStorage.

const YOUTUBE_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com']);
const X_HOSTS = new Set(['x.com', 'www.x.com', 'mobile.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com']);
export const SCHEME = 'feed-open:';
const KEY = 'feed.openInApps';

function parse(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed : null;
  } catch {
    return null;
  }
}

/** A YouTube video (watch or live page, or youtu.be) or any link to X. */
export function isAppLink(url) {
  const parsed = parse(url);
  if (!parsed) return false;
  const host = parsed.hostname.toLowerCase();
  if (host === 'youtu.be') return true;
  if (YOUTUBE_HOSTS.has(host)) return parsed.pathname === '/watch' || parsed.pathname === '/live';
  return X_HOSTS.has(host);
}

/** The attributes of a link to `url`: a feed-open: link for an app link
 * with the switch on, otherwise one that opens in a new tab. */
export function linkAttributes(url, openInApps) {
  if (openInApps && isAppLink(url)) return { href: SCHEME + encodeURIComponent(parse(url).href) };
  return { href: url, target: '_blank', rel: 'noopener noreferrer' };
}

/** Points the links in an article at where they open. */
export function prepareLinks(root, openInApps) {
  for (const link of root.querySelectorAll('a[href]')) {
    const { href, target, rel } = linkAttributes(link.getAttribute('href'), openInApps);
    link.setAttribute('href', href);
    if (target) {
      link.setAttribute('target', target);
      link.setAttribute('rel', rel);
    } else {
      link.removeAttribute('target');
      link.removeAttribute('rel');
    }
  }
}

/** The video's address at a moment in it, as YouTube takes it. */
export function atTime(url, seconds) {
  const address = new URL(url);
  address.searchParams.set('t', `${seconds}s`);
  return address.href;
}

/** The switch for this device; off when the browser keeps nothing. */
export function loadOpenInApps(storage) {
  try {
    return storage?.getItem(KEY) === '1';
  } catch {
    return false;
  }
}

export function saveOpenInApps(storage, on) {
  try {
    if (on) storage?.setItem(KEY, '1');
    else storage?.removeItem(KEY);
    return true;
  } catch {
    return false;
  }
}
