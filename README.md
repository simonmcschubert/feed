# Feed

A feed reader for YouTube channels, newsletters such as Substack, and any
site with an RSS feed, in one list. Articles are saved with their images and
read here in a quiet reader, without ads, embeds or header images. Videos
open here with their transcript and, with
[Claude Code](https://claude.com/claude-code), a summary that follows a
template of one's own.

Feed runs all the time on a home server (minis-1) and is opened over
[Tailscale](https://tailscale.com/), from the Omarchy laptop or any other
device of the owner. The server syncs every hour and when **Sync** is
pressed, and makes the summaries in the background. It is the successor of
[omarchy-feed](https://github.com/simonmcschubert/omarchy-feed), which ran
on the laptop only while its window was open.

![Feed](docs/feed-light.png)

## Set up minis-1

Needs Node.js 22.18 or newer (it runs the TypeScript directly, without a
build step), Tailscale, and for summaries Claude Code, logged in.

```bash
git clone https://github.com/simonmcschubert/feed.git ~/.local/share/feed
cd ~/.local/share/feed
npm ci --omit=dev
systemctl --user link ~/.local/share/feed/deploy/feed.service
systemctl --user enable --now feed
tailscale serve --bg --https=8443 http://127.0.0.1:47230
```

[`deploy/feed.service`](deploy/feed.service) runs `node src/server.ts` as a
systemd user service (with `loginctl enable-linger`, it runs without a
login), restarts it when it fails, and sets Feed's public address
(`https://minis-1.taildb80ab.ts.net:8443`) and owner
(`simonmcschubert@github`). Its log: `journalctl --user -u feed`.

Summaries use the Claude Code account in `~/.claude`, or the one
`CLAUDE_CONFIG_DIR` names. That and other settings go in
`~/.config/feed/env`, which the service reads when it exists:

```bash
mkdir -p ~/.config/feed
cat > ~/.config/feed/env <<'EOF'
CLAUDE_CONFIG_DIR=/home/simon/.claude_personal
# FEED_SYNC_MINUTES=60
EOF
systemctl --user restart feed
```

Update to the newest `main`:

```bash
~/.local/share/feed/deploy/deploy   # git pull --ff-only, npm ci, restart
```

## Set up the laptop

On the Omarchy laptop:

```bash
curl -fsSL https://raw.githubusercontent.com/simonmcschubert/feed/main/laptop/install | bash -s -- https://minis-1.taildb80ab.ts.net:8443/
```

[`laptop/install`](laptop/install) adds **Feed** to the app launcher
(`Super+Space`), as an Omarchy web app of Feed's address, and installs
`~/.local/bin/feed-open`, the handler for `feed-open:` links. Running it
again updates them. Nothing runs in the background.

Then, in Feed, turn on Settings › Links › **Open videos and X links in
Omarchy apps on this device**. With it on, a video plays in Omarchy's
YouTube app and a link to X opens in its X app. The first time, Chromium
asks "Open xdg-open?": tick **Always allow** and open. The switch is kept
per device, in the browser; elsewhere, and with it off, every link opens in
a new browser tab.

When the app is open, its window shows the link in place of what it showed.
A web app can't be sent to another address, so a new window opens where the
old one is, and the old one closes; Back does not return to the previous
page. When the app is not open, it opens on the first empty workspace of the
monitor in use, the first that `Super` and a number shows empty.

## Import from omarchy-feed

```bash
curl -fsSL https://raw.githubusercontent.com/simonmcschubert/feed/main/laptop/install | bash -s -- https://minis-1.taildb80ab.ts.net:8443/ --import
```

`--import` also runs
[`laptop/export-omarchy-feed`](laptop/export-omarchy-feed), which reads
omarchy-feed's `~/.local/state/omarchy-feed/feed.db` without changing it
and sends its sources, summary templates and settings (reader style,
whether summaries are on, the default template) to Feed. Feed adds the
sources it does not have yet, each with its three newest items (a source
whose page no longer names its feed is found by the feed address
omarchy-feed used), and the templates whose names it does not know. A
built-in template not yet changed in Feed takes the version from
omarchy-feed. Running it again changes nothing.
Items, read marks, transcripts and summaries stay behind. With summaries on
in omarchy-feed, they are then on in Feed too.

From a checkout: `laptop/export-omarchy-feed [FEED_URL] [--dry-run]`.

## Use

- **Feed**: new items from all sources, newest first. **Unread** and **All**
  switch what is shown; the menu next to them shows one source. Items stay
  unread until marked read.
- **Reader**: opens an article. It shows what was removed (for example
  "Removed: 1 ad, 1 promotion, 6 embeds"). **Open original** opens the
  article in a new tab. A video opens with its summary and its transcript
  (see [Videos](#videos-transcripts-and-summaries)); **Watch on YouTube**
  plays it, and each time in the summary or the transcript plays it from
  there.
- **Settings**: add a source by its address, remove one, turn on summaries
  and write their templates, pick how the reader sets articles, and choose
  where videos and X links open on this device. **Reader** has four styles:
  Editorial serif (Source Serif text with Inter headings, the default),
  Modern sans (Inter), Book serif (Literata) and System sans (Noto Sans).
  Feed brings the first three fonts with it. On a dark background their
  text is set a little lighter, because light text on dark looks bolder.

Feed follows the device's light or dark mode: Tokyo Night, Omarchy's default
theme, when dark, and a light palette after it otherwise. On a phone, the
browser's "Add to Home Screen" makes it an app.

| Key | |
| --- | --- |
| `Ctrl+1` / `Ctrl+2` | Feed / Settings |
| `j` / `k` (or `↓` / `↑`) | Next / previous item |
| `Enter` or `o` | Open the item in the reader: an article, or a video with its summary |
| `m` | Mark read or unread (also in the reader) |
| `u` | Unread or all items |
| `r` | Sync |
| `Esc` | Back to the feed |
| `o` in the reader | Open the original: an article in a new tab, a video in YouTube |
| `s` in the reader | Summarize the video (again) with the template picked |

![Reader, an article from Ben's Bites, with "Removed: …"](docs/reader-article-light.png)

![Reader, a video with its summary](docs/reader-video-dark.png)

![Settings](docs/settings-light.png)

Each view also exists in the other scheme: [Feed, dark](docs/feed-dark.png),
[article, dark](docs/reader-article-dark.png),
[video, light](docs/reader-video-light.png),
[Settings, dark](docs/settings-dark.png).

## Sources

Paste an address in Settings:

| Address | What Feed does |
| --- | --- |
| A YouTube channel (`youtube.com/@name`) | Follows the channel's videos, without Shorts and live streams |
| A Substack or other site with an RSS or Atom feed | Finds the feed on the page, or at `/feed`, `/rss` and similar |
| A beehiiv newsletter without a feed | Reads its posts from the site map |

A new source starts with its three newest items, so it does not fill the
feed. After that, every sync adds what is new.

### Articles stay on the server

During a sync, the server downloads each new article: from the feed when the
feed has the whole text, otherwise from the web page. It cleans it up and
saves the text and the images in it. The reader shows only these copies; the
browser is told to load nothing else, so reading contacts no website. The
sites see that the article was downloaded, not whether or when it was read.

Read items are deleted 30 days after they were marked read. Unread items are
kept.

### Videos: transcripts and summaries

During a sync, Feed fetches the transcript of each new video from its
captions on YouTube: those YouTube's player picks for the video's own
language, else the auto-generated ones. It asks YouTube the way its Android
app does, as the web player's captions now need a token. Captions can come
hours after an upload, so a video without them is tried again at each sync
for two days. A video with no captions at all (some music, for example) has
no transcript. YouTube changes these details now and then; when transcripts
stop coming, a Feed update fixes it.

Summaries need Claude Code on the server, installed and logged in (Feed
looks for `claude` on the `PATH` and in `~/.local/bin`). Turn them on in
Settings › Summaries: after each sync, Claude (Opus 5.5) summarizes the
unread videos of the last week, one at a time, on the server. A video opened
in the reader can be summarized, or summarized again, with any template,
read or not (`s`).

A template says what a summary is to say, in plain words. Feed starts with
three:

- **Briefing**, the default: an executive summary, the key consequences
  and assumptions, an outside perspective, and what is relevant to a
  private person in Germany born between 1985 and 1995, in the language
  of the video.
- **Key points**: what the video is about, then its points in order.
- **Worth watching?**: whether reading about it is enough.

They can be changed, and new ones can say anything, such as "Three
bullets, in German". Feed gives Claude the transcript with times, the
title, the channel and the date, and the template. New videos follow the
template picked in Settings. Claude writes times as `[4:05]`, and the
reader makes them links that play the video from there.

Summaries are made through Claude Code on the Claude subscription of the
account in `CLAUDE_CONFIG_DIR` (or `~/.claude`), so they count towards its
limits, and Anthropic receives what Feed gives Claude. A summary that fails
(Claude Code not logged in, say) is tried again after the next sync; after
three failures the video waits until it is asked for in the reader. The
reason shows in the reader and in Settings.

### Ads

Newsletters mark their ads in different ways, so each one needs its own rule
in [`app/clean.mjs`](app/clean.mjs), which the server runs during a sync:

- **Superhuman AI**: sections with sponsor links (`shad=1`), its own
  promotions (AI Academy, advertising) and polls.
- **Ben's Bites**: the "brought to you by" block and the sponsor note at the
  end.
- **Every Substack**: subscribe boxes and buttons.
- **Every beehiiv newsletter**: polls.
- **Every source**: embedded posts, videos and polls, and an image before the
  text starts (the header image).

A source without its own rule keeps its ads until one is added. When a
newsletter changes its layout, its rule can stop working; "Removed: …" in
the reader shows what was found. A changed rule applies to articles saved
after the server restarts with it.

## Data

`~/.local/state/feed/`, in a directory only the owner can open: `feed.db`
(SQLite: sources, items, the cleaned articles, the transcripts and summaries
of videos, the templates and the settings) and `images/`. The server logs to
the journal (`journalctl --user -u feed`). The Links switch is kept in each
browser.

## Security

The server listens on `127.0.0.1:47230` only; `tailscale serve` passes it the
requests from the tailnet over HTTPS. It answers a request only when:

- it is addressed to Feed's public address (`minis-1.taildb80ab.ts.net:8443`),
  so another website cannot reach it under its own name (DNS rebinding);
- it comes from the owner's Tailscale login: `tailscale serve` adds the
  `Tailscale-User-Login` header for devices owned by a user (not tagged
  ones), and Feed refuses any other login, or none, with 403;
- for a change, it comes from Feed's own page (its `Origin`, and
  `Sec-Fetch-Site` when sent), so a website open in the browser cannot
  change anything.

The page may load only its own scripts, styles, fonts and images (Content
Security Policy). Feeds and articles may only point the server at public
addresses, not at the local network or the tailnet. Saved articles keep
only plain text tags, links and images; images are checked to be pictures
(JPEG, PNG, GIF, WebP or AVIF) before they are saved.

The checks trust the headers `tailscale serve` sets. A program running on
minis-1 itself can reach `127.0.0.1:47230` and send any headers, so it is
trusted as much as the user account Feed runs as.

A transcript is whatever was said in the video, so it could hold
instructions meant for Claude. Claude Code runs for a summary without any
tools, MCP servers, settings, hooks, plugins or skills, in an empty
directory, and does not save the session: all it can do is write text. The
reader shows a summary as text with a few Markdown styles (paragraphs,
lists, headings, bold, italics and times); nothing in it becomes HTML.

`feed-open` on the laptop opens only `feed-open:` links that hold an `http`
or `https` address, and starts the web app or the browser with the address
as one argument, never through a shell.

## Development

```text
src/
├── server.ts       # entry point: options, start, stop on SIGTERM
├── config.ts       # --port, --data, --public-origin, --owner, --sync-every, --dev
├── feed.ts         # starts the store, syncer, summarizer and HTTP server
├── app.ts          # page, API, images; the guard and the CSP (Hono)
├── guard.ts        # host, Tailscale login, origin
├── sync.ts         # sync: feeds, articles (clean.mjs in jsdom), transcripts
├── feeds.ts        # finding and reading feeds, YouTube channels, site maps
├── fetch.ts        # downloads only from public addresses
├── articles.ts     # cleanup and the article's images
├── transcripts.ts  # YouTube captions, as its Android app asks for them
├── summarizer.ts   # claude -p, one video at a time
├── importer.ts     # POST /api/import
├── store.ts        # SQLite (node:sqlite)
└── limit.ts
app/
├── index.html
├── app.mjs         # Feed, Reader and Settings
├── links.mjs       # where links open (Settings › Links)
├── clean.mjs       # article cleanup and the rules per source (no network)
├── markdown.mjs    # reads a summary's Markdown, for the reader to build as text
├── style.css       # light and dark, and the reader's four styles
└── fonts/          # Source Serif 4, Inter, Literata (Latin, OFL)
laptop/
├── install         # launcher entry and feed-open handler
├── feed-open       # opens feed-open: links in Omarchy's web apps
└── export-omarchy-feed
deploy/
├── feed.service    # systemd user service
└── deploy          # update and restart
```

Run it with its own data, without Tailscale:

```bash
npm ci
node src/server.ts --dev --port 8123 --data /tmp/feed-dev   # or: npm run dev
```

Then open `http://localhost:8123/`. `--dev` lets `localhost` in and needs
no Tailscale login. The server reads `app/` once when it starts, so restart
it to see changes there. Tests:

```bash
npm run typecheck                              # tsc, nothing emitted
npm test                                       # server, page and cleanup (node --test)
python3 -m unittest discover -s laptop -v      # feed-open, install, the export
```

The server tests run Feed against a local web server standing in for the
feeds, sites and YouTube, with a stand-in for `claude`. The laptop tests run
`feed-open` and `install` with stand-ins for `hyprctl`, the launchers and
`xdg-mime`, `install` into a temporary home.
