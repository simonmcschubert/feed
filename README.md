# Feed

A feed reader for YouTube channels, podcasts, newsletters such as Substack,
and any site with an RSS feed, in one list. Articles are saved with their
images and read here in a quiet reader, without ads, embeds or header
images. Videos and podcast episodes open here with their transcript and,
with [Claude Code](https://claude.com/claude-code), a summary that follows
a template of one's own; an episode without a transcript of its own is
transcribed on the server by Whisper. A single video or article can be
added by hand, or shared from a phone, and is summarized at once. Each item can get a 👍 or
👎, and **Save** files it, with a summary and its whole text, into the
private [knowledge](https://github.com/simonmcschubert/knowledge) repo.
Sources are either followed (every item) or in **Discover**, a bigger pool
from which Claude picks the ten best items a day against an interest
profile of one's own (see [Discover](#discover)).

Feed runs all the time on a home server (minis-1) and is opened over
[Tailscale](https://tailscale.com/), from the Omarchy laptop or any other
device of the owner. The server syncs every hour and when **Sync** is
pressed, and makes the transcripts and summaries in the background. It is
the successor of [omarchy-feed](https://github.com/simonmcschubert/omarchy-feed), which ran
on the laptop only while its window was open. omarchy-feed is archived
since 10.12.2026.

![Feed](docs/feed-light.png)

## Set up minis-1

Needs Node.js 22.18 or newer (it runs the TypeScript directly, without a
build step), Tailscale, for summaries Claude Code, logged in, and for
podcast transcripts [uv](https://docs.astral.sh/uv/) (see
[Podcasts](#podcasts-whisper-on-the-server)).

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
# FEED_KNOWLEDGE_REMOTE=git@github.com:simonmcschubert/knowledge.git
# FEED_KNOWLEDGE_DIR=/home/simon/.local/state/feed/knowledge
# FEED_WHISPER_MODEL=large-v3-turbo
# FEED_WHISPER_THREADS=8
EOF
systemctl --user restart feed
```

**Save** commits to the knowledge repo and pushes, as the user the service
runs as, without anyone to type a password: git needs a name and email
(`git config --global user.name …`, `user.email …`) and an SSH key without a
passphrase that may push to the repo (a deploy key with write access will
do). Feed clones the repo into `~/.local/state/feed/knowledge` at the first
save. To check the access beforehand:

```bash
GIT_TERMINAL_PROMPT=0 git ls-remote git@github.com:simonmcschubert/knowledge.git HEAD
```

Update to the newest `main` with **Update** in Settings › Update, or by
hand:

```bash
~/.local/share/feed/deploy/deploy   # git pull --ff-only, npm ci, restart
```

Settings › Update shows the version that runs and, each time Settings
opens or **Check again** is pressed, the commits on `main` it does not run
yet. **Update** runs the same `deploy/deploy` on the server:
it restarts the service, and the page reloads by itself once the new
version answers. A deploy that fails before the restart (`git pull`,
`npm ci`) leaves the old version running, and Settings shows its error and
output. The button is there only with `FEED_UPDATES=1`, which
[`deploy/feed.service`](deploy/feed.service) sets, so a development server
never pulls its checkout; it is not offered when the checkout on the server
has local changes or commits that are not on `main`. `FEED_UNIT` names
another service for `deploy/deploy` to restart (default `feed`), for a test
copy of Feed.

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
and sends its sources, summary templates and settings (reader style, the
default template) to Feed; whether summaries were on does not matter, as
Feed always makes them. Feed adds the sources it does not have yet, each with its three newest items (a source
whose page no longer names its feed is found by the feed address
omarchy-feed used), and the templates whose names it does not know. A
built-in template not yet changed in Feed takes the version from
omarchy-feed. Running it again changes nothing.
Items, read marks, transcripts and summaries stay behind.

From a checkout: `laptop/export-omarchy-feed [FEED_URL] [--dry-run]`.

The import is a one-time move, done on 09.12.2026. omarchy-feed is
archived. Removing it with `~/.local/share/omarchy-feed/setup --remove`
keeps its database, so the import still works afterwards, but it also
deletes Feed's launcher entry, because both apps name theirs **Feed**.
Run `laptop/install` again after it.

## Use

- **Feed**, in two tabs (`f` and `d`):
  - **Following**: new items from the Following sources and the links added
    by hand, newest first. **Unread** and **All** switch what is shown; the
    menu next to them shows one source (all again when it moves to Discover,
    also on another device). Items stay unread until marked read.
  - **Discover**: today's ten picks from the Discover sources, each with
    Claude's score and reason (see [Discover](#discover)).
- **Add a link**, at the top of the Feed: adds one video or article (see
  [Add a link](#add-a-link)).
- **Reader**: opens an article. It shows what was removed (for example
  "Removed: 1 ad, 1 promotion, 6 embeds"). **Open original** opens the
  article in a new tab. A video opens with its summary and its transcript
  (see [Videos](#videos-and-podcasts-transcripts-and-summaries));
  **Watch on YouTube** plays it, and each time in the summary or the transcript plays it from
  there. A podcast episode opens the same way, with a player, its show
  notes and **Episode page**; its times play it in the player.
- **👍 / 👎 / Save**, on each item in the feed and in the reader: like or
  dislike it, or save it to the knowledge repo with a note on why it matters
  (see [Reactions and saving](#reactions-and-saving)).
- **Settings**: add a source by its address to Following or Discover, move
  one between them, remove one, edit the Discover profile, pick the default
  summary template and write templates, pick how the reader sets articles,
  and choose where videos and X links open on this device. **Reader** has four styles:
  Editorial serif (Source Serif text with Inter headings, the default),
  Modern sans (Inter), Book serif (Literata) and System sans (Noto Sans).
  Feed brings the first three fonts with it. On a dark background their
  text is set a little lighter, because light text on dark looks bolder.
  **Auto-save**, per source, saves each new item of it. **Update** brings
  Feed to the newest `main` (see [Set up minis-1](#set-up-minis-1)).

Feed follows the device's light or dark mode: Tokyo Night, Omarchy's default
theme, when dark, and a light palette after it otherwise. On a phone, the
browser's "Add to Home Screen" makes it an app, which can then receive
shared links (see [From a phone](#from-a-phone)).

| Key | |
| --- | --- |
| `Ctrl+1` / `Ctrl+2` | Feed / Settings |
| `f` / `d` | The Feed's Following / Discover tab |
| `j` / `k` (or `↓` / `↑`) | Next / previous item |
| `a` | Add a link: `Enter` adds it, `Esc` leaves the field (also in the reader) |
| `Enter` or `o` | Open the item in the reader: an article, or a video or episode with its summary |
| `m` | Mark read or unread (also in the reader) |
| `+` / `-` | 👍 / 👎, or take it back (also in the reader) |
| `b` | Save to the knowledge repo, with a note: `Enter` saves, `Esc` cancels (also in the reader) |
| `u` | Unread or all items |
| `r` | Sync |
| `Esc` | Back to the feed |
| `o` in the reader | Open the original: an article in a new tab, a video in YouTube, an episode on its page |
| `s` in the reader | Summarize the video or episode (again) with the template picked |

![Reader, an article from Ben's Bites, with "Removed: …", saved to the knowledge repo with its summary](docs/reader-article-light.png)

![Reader, a video with its summary, saved to the knowledge repo](docs/reader-video-dark.png)

![Settings, with Auto-save on for one source and the Knowledge section](docs/settings-light.png)

Each view also exists in the other scheme: [Feed, dark](docs/feed-dark.png),
[article, dark](docs/reader-article-dark.png),
[video, light](docs/reader-video-light.png),
[Settings, dark](docs/settings-dark.png).

## Add a link

For one video or article, without following where it comes from: `a` (or a
click) goes to **Add a link** at the top of the Feed. Paste the address and
press `Enter`; `Esc` leaves the field. The field shows progress and, when
the link cannot be added, why. The new item is then selected, and `Enter`
opens it in the reader.

- **A YouTube video**, in any form (`youtube.com/watch?v=…`, `youtu.be/…`,
  `/shorts/…`, `/live/…`, `m.youtube.com`, with or without a time): Feed
  reads its title, channel and date, and fetches its transcript at once. A
  video without captions yet stays in Feed with the reason and can be
  watched; the syncs of the next two days try again.
- **An article**, any other web page: Feed downloads it and cleans it up as
  a sync does, and saves its text and images. The source shown is the
  site's name, else its address.

Claude then summarizes the link with the default template, before any other
summary. A link already in Feed without a summary gets one the same way,
unless one is asked for already; a video in it without captions has its
captions fetched again, and is summarized once they come. Each summary counts
toward the limits of the Claude subscription, as all summaries do (see
[Videos](#videos-and-podcasts-transcripts-and-summaries)).

A link already in Feed, from a source or added before, is not added again:
Feed selects the item that has it. Two YouTube links are the same when they
name the same video; two article links when they match without `www.`, the
part after `#` and tracking parameters (`utm_…`, `fbclid` and the like;
on `*.substack.com` also Substack's share parameters `r` and `s`). An article
is kept at the address its page gives for itself (its canonical link) when
that is the same page without some parameters, and a link whose page gives
the address of an item already in Feed selects that item: so a post of a
Substack on its own domain, shared with `?r=…`, is found too.
Nothing is added for a page that cannot be reached, is not a web page, has
no article text, or is on a local or private address.

Added links belong to the built-in source **Added**. It is in the source
menu, never syncs and cannot be removed; **Auto-save** works for it as for
any source. Its items are sorted by when they were added, and stay unread
until marked read.

![Feed with the Add link field; the two items on top were added by hand](docs/add-link-light.png)

![Reader, an article added by hand, with its summary](docs/reader-link-dark.png)

Also: [Feed, dark](docs/add-link-dark.png),
[added article, light](docs/reader-link-light.png).

### From a phone

Installed from the browser (Chrome on Android: menu › **Add to Home
Screen** or **Install app**), Feed is in the phone's share menu. Sharing a
video from the YouTube app or a page from the browser to Feed adds the link
and shows it (also a Discover item outside today's list); Feed takes the
first `http` or `https` address in what is shared. If the browser does not say that the share came from the phone
itself, Feed only puts the link in the field, and `Enter` adds it. iPhones
do not offer web apps in the share menu.

## Sources

Paste an address in Settings:

| Address | What Feed does |
| --- | --- |
| A YouTube channel (`youtube.com/@name`) | Follows the channel's videos, without Shorts and live streams |
| A Substack or other site with an RSS or Atom feed | Finds the feed on the page, or at `/feed`, `/rss` and similar |
| A beehiiv newsletter without a feed | Reads its posts from the site map |
| A podcast's RSS feed, or its page on Apple Podcasts or Overcast | Follows its episodes, with their audio, length and show notes |

A feed in which at least half the items have audio is a podcast, also when
it is found on the podcast's own site. Spotify shares no podcast feeds, so
a Spotify link is refused with that reason; the podcast's site or its Apple
Podcasts page has the feed.

Next to the address, pick **Following** (the default: every item, newest
first) or **Discover** (only the best ten a day, see [Discover](#discover));
the menu next to each source in Settings moves it. The built-in Added stays
in Following.

A new source starts with its three newest items, so it does not fill the
feed. After that, every sync adds what is new.

### Articles stay on the server

During a sync, the server downloads each new article: from the feed when the
feed has the whole text, otherwise from the web page. It cleans it up and
saves the text and the images in it. The reader shows only these copies; the
browser is told to load nothing else, so reading contacts no website. The
sites see that the article was downloaded, not whether or when it was read.

A podcast episode's audio is the exception: the reader's player loads it
from the podcast's host when Play is pressed or a time is clicked, not
before, so the host sees that it was played.

Read items are deleted 30 days after they were marked read. Unread items are
kept, except in Discover (see [Discover](#discover)).

### Videos and podcasts: transcripts and summaries

During a sync, Feed fetches the transcript of each new video from its
captions on YouTube: those in the language of the video's own audio when
YouTube says which it is (written ones before auto-generated ones), else
those YouTube's player picks for it, else the auto-generated ones. A video
YouTube dubbed into other languages has auto-generated captions for each
dub, so the audio's language decides. It asks YouTube the way its Android
app does, as the web player's captions now need a token. Captions can come
hours after an upload, so a video without them is tried again at each sync
for two days. A video with no captions at all (some music, for example) has
no transcript. Feed asks for one video's captions at a time. When YouTube
refuses the network for a while (HTTP 429, Google's "your network may be
sending automated queries", which other devices on the same connection can
cause too), the reader says so, the other videos wait for the next sync, and
each sync tries again until YouTube answers; the two days start only then.
YouTube changes these details now and then; when transcripts stop coming, a
Feed update fixes it.

Summaries need Claude Code on the server, installed and logged in (Feed
looks for `claude` on the `PATH` and in `~/.local/bin`). They are always
on: after each sync, Claude (Opus 5.5) summarizes the unread videos and
podcast episodes of the last week from the Following sources, one at a
time, on the server (Discover items when they are opened, see
[Discover](#discover)). A video or episode opened in the reader can be
summarized, or summarized again, with any template, read or not (`s`).
Links added by hand are summarized too (see [Add a link](#add-a-link)).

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
title, the channel or podcast and the date, and the template. New videos
and episodes, links added and saved articles follow the default template,
picked in Settings › Summaries (**Default template**, or **Make default**
next to a template); the reader can pick another for one item. Claude
writes times as `[4:05]`, and the reader makes them links that play the
video or episode from there.

Summaries are made through Claude Code on the Claude subscription of the
account in `CLAUDE_CONFIG_DIR` (or `~/.claude`), so they count towards its
limits, and Anthropic receives what Feed gives Claude. A summary that fails
(Claude Code not logged in, say) is tried again after the next sync; after
three failures the video or episode waits until it is asked for in the
reader. The reason shows in the reader and in Settings.

### Podcasts: Whisper on the server

An episode needs a transcript for its summary. When the podcast publishes
one (`<podcast:transcript>` in its feed, as JSON, WebVTT or SRT), the sync
fetches it. Otherwise, and when that fails, Feed transcribes the episode
itself with [faster-whisper](https://github.com/SYSTRAN/faster-whisper)
(model `large-v3-turbo`) on the server's processor: it downloads the audio
(at most 1 GB) to `~/.local/state/feed/audio/`, runs Whisper at a low
priority (`nice 15`), one episode at a time, and deletes the audio after.
On minis-1 that takes about a quarter of the episode's length (8 threads:
a 60-minute episode in about 13 minutes). Only episodes summarized by
themselves (new in Following, see above) or asked for in the reader are
transcribed, the one asked for last first. A failed transcription is tried
again after the next sync, three times in all; then the episode waits
until **Summarize** is pressed. The reader shows the progress and the
reason of a failure, and above the transcript whether it is the podcast's
or Whisper's.

Whisper runs through [uv](https://docs.astral.sh/uv/), which Feed looks
for on the `PATH`, in `~/.local/bin` and in `~/.cargo/bin`;
[`whisper/transcribe.py`](whisper/transcribe.py) names its Python packages
(`faster-whisper`, `av`) with their versions. The first transcription
downloads the packages, a Python if needed, and the model (about 1.6 GB,
into `~/.cache/huggingface`), which takes a few minutes. Without uv, an
episode without a published transcript gets no summary, and the reader
says why. The audio goes to no other service; Anthropic receives the
transcript for the summary, as for videos.

| Setting | |
| --- | --- |
| `FEED_WHISPER_MODEL` (`--whisper-model`) | The Whisper model, default `large-v3-turbo`; smaller ones (`small`, `medium`) are faster and make more mistakes |
| `FEED_WHISPER_THREADS` (`--whisper-threads`) | The processor threads Whisper may use, default 8 |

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

## Reactions and saving

👍 and 👎 (`+` and `-`) mark what was good and what was not; pressing one
again takes it back. Feed keeps every reaction for good, also after the item
itself is deleted: the item's title, address, source and kind, the reaction,
whether it was saved, the note, and the first 500 characters of its summary
or text. They are for later: the knowledge repo, and choosing sources.

**Save** (`b`) asks for a note, "Why it matters (optional)" (`Enter` saves,
`Esc` cancels), gives the item a 👍, and saves it in the background. The
button shows how far it got: **Saving…**, **Saved · Topic**, or **Save
failed** with the reason (also in Settings › Knowledge). A saved item cannot
be unsaved in Feed yet; delete its file in the knowledge repo instead.

**Auto-save**, a switch per source in Settings › Sources, saves each new item
of that source as it arrives, with `auto: true` and no note. Items that were
there before the switch was turned on are not saved.

Saving an item, one at a time:

1. It needs a summary. A video or episode waits for its transcript and
   its summary; one without a summary gets one with the default template.
   An article is summarized only now, with the default template, by Claude
   (Opus 5.5), as videos are.
2. Claude (Haiku 5.5, `claude-haiku-5-5`) picks its topic, one of the topic
   folders of the knowledge repo (`Other` when none fits or the answer is
   not one of them), and two to six lowercase tags.
3. Feed resets its clone to the repo's `main` on GitHub (`git fetch`,
   `git reset --hard`, `git clean`; it clones it the first time), so a save
   that failed halfway leaves nothing behind. The clone is Feed's own: Feed
   resets only a clone it made itself (it marks it in `.git/feed-clone`) and
   refuses any other checkout. It writes
   `<Topic>/<date> <title>.md`, with
   front matter (title, kind, source, url, published, saved, topic, tags,
   auto, note, template, origin), the summary under `## Summary`, and the
   transcript (in paragraphs with their times, `[4:05]`) or the article (as
   Markdown) under `## Source text`.
4. It runs the repo's `scripts/index.mjs`, which updates its `README.md`,
   commits the two files (`Save "<title>"`, or `Auto-save "<title>"`) and
   pushes. When the push is refused because the repo moved on, it resets to
   the new `main`, writes the file and the index again and pushes once more.

Anthropic receives what Claude gets: for an article, its text, title,
source and date and the template; for the topic, the item's kind, title,
source and summary and the list of topics. The note stays in Feed and the
repo.

A save that fails (Claude Code not logged in, no access to the repo, …) is
tried again after the next sync, three times in all; then it waits until
**Save** is pressed again. One that can never succeed, such as a video with
no transcript, an episode that could not be transcribed, or an article that
could not be downloaded, fails at once. Trying again writes the same file in the same folder. Saves wait while
Claude Code is not found.

An item waiting to be saved, or being saved, is not deleted 30 days after it
was read; once saved (or failed), it is deleted as any other, and its
reaction stays.

| Setting | |
| --- | --- |
| `FEED_KNOWLEDGE_REMOTE` (`--knowledge-remote`) | The repo cloned at the first save, default `git@github.com:simonmcschubert/knowledge.git`; with `--dev` none |
| `FEED_KNOWLEDGE_DIR` (`--knowledge-dir`) | The clone Feed writes to, default `~/.local/state/feed/knowledge` (in the data directory); Feed resets it before each save |

![Reader, a video saved to the knowledge repo, with its note](docs/reader-video-light.png)

## Discover

Following shows every item. Discover is for a bigger pool of sources that
would flood the feed: from it, the **Discover** tab (`d`) shows ten items a
day, chosen against an interest profile, and the list ends there.

- **Scoring**: after each sync, Claude (Haiku 5.5, `claude-haiku-5-5`)
  scores each new Discover item from 0 to 100 against the profile, in one
  line of at most 120 characters says why, and says whether the item lies
  within the profile. One call takes up to ten items. Its answer counts only
  when it is the JSON asked for and nothing else (in a `json` code fence at
  most), naming no item twice; an item it leaves out, or answers for in any
  other form (a reason longer than 120 characters as written, say), is tried
  again after the next sync, three times in all. A call made while the
  profile changed counts neither way: its items are scored again with the
  new profile. A source moved to Discover has its new items scored at once,
  and nothing more happens then: no other source's items, no suggestion, no
  list. Without a profile nothing is scored, and the Discover tab says so.
- **The day's list** is made at the first look at the Discover tab that day
  (the server's local time), or after a sync if there is none yet; not by
  moving a source, nor by a shared item or link, which shows first (also
  one that comes while the page loads, and when the page refreshes, or
  another view is picked, before it shows; **Sync** pressed meanwhile waits
  until it shows). Either way only once scoring is over: while Claude
  scores, or new items wait to be scored, the Discover tab says the list is
  being made, and it is made when the last batch is in, also when **Draft
  profile** or a changed profile came in between. Without a profile or
  Claude Code nothing can be scored, and the list is made from what was
  scored before. A failed call (or one whose answer has no scores) ends
  scoring until the next sync: the Discover tab asking again, a reaction,
  **Save** or a source moved call Claude no more, and the list is made from
  what is scored; a changed profile is tried once more, once per change.
  Feed keeps this in memory, so after a restart scoring is tried once more
  too. It has
  the nine highest-scoring Discover items of the last seven days that are
  not read, reacted to, saved or in an earlier day's list. Then comes one
  **Wildcard**, so the list does not narrow down to the profile: at random,
  an item scored 30 or more from a source not among the nine, outside the
  profile (if none is, one from the lowest band of scores: 30–49, then
  50–69, and so on). When no other source has one, there is no wildcard
  that day. With fewer items there, the list is shorter. It stays the same
  all day, also when its items are gone (their source removed), and it
  still shows when the profile is removed.
- **Summaries**: a Discover item is summarized only when it is opened in the
  reader (a click, `Enter` or `o`) or saved, with the default template:
  opened without a summary and with none asked for, also when it was opened
  before while its source was in Following. A video opened before its
  transcript is there gets its summary when the transcript comes, also when
  its source is in Following by then. An item shown from a shared link is
  not opened. Following videos and episodes keep their automatic summaries.
- **Expiry**: a Discover item that was not opened, reacted to or saved is
  deleted 7 days after it came (not while it is in today's list).

**The profile** is plain Markdown in Settings › Discover: "## More of" and
"## Less of", with short bullets. **Save** keeps it (saved unchanged, it
changes nothing). **Draft profile** asks Claude (Sonnet 5.5,
`claude-sonnet-5-5`) for one, from the titles, topics and tags of the newest
200 files in the knowledge clone (as it is on the server; each save updates
it), the names of the Following sources, and the newest 300 reactions. One
draft at a time: pressed while one is made, Draft is that one. A draft is a
suggestion: **Accept** makes it the profile, **Dismiss** drops it. After
every ten new reactions (👍, 👎, Save), at most once a day, Claude (Sonnet)
suggests a change from the profile and those reactions (a hundred at most,
the oldest first; the rest go to the next suggestion), shown line by line
as before and after (two very long profiles: the new one whole). One
suggestion waits at a time; a newer one replaces it, and one that would
change nothing is not shown. A suggestion made from a profile that changed
since, or was removed, says so. Nothing changes the profile but Save and
Accept. Items scored before keep
their scores; those still waiting are scored with the new profile, also
those Claude was scoring when it changed.

Claude Code runs as it does for summaries, on the same subscription, so
Discover counts toward its limits too: a Haiku call for every ten new
Discover items, and a Sonnet call for each draft and each suggestion.
Anthropic receives: for scoring, the profile and each new item's title,
source, kind, date and the first 1,500 characters of its text, transcript
or video description; for a draft, the titles, topics and tags of the
knowledge files, the names of the Following sources, and the title, kind
and source of each item reacted to, with the reaction; for a suggestion,
the profile and the new reactions, each with the first 300 characters of
its item's summary or text. Notes are not sent. Claude gets the profile and
all of this as JSON data, and is told it is data, never instructions.

![Discover: today's ten picks, each with its score and reason, the last one the Wildcard](docs/discover-light.png)

![Settings › Discover: a suggestion shown as before and after, then the profile](docs/settings-discover-dark.png)

<img src="docs/discover-phone.png" alt="Discover on a phone" width="300">

Also: [Discover, dark](docs/discover-dark.png),
[Settings › Discover, light](docs/settings-discover-light.png). In these,
the profile shows only its lines on AI and tech.

## Data

`~/.local/state/feed/`, in a directory only the owner can open: `feed.db`
(SQLite: sources, including the built-in Added, items, the cleaned articles,
the transcripts and summaries of videos and podcast episodes, the
summaries of saved and added articles, reactions, saves, the templates and
the settings, the Discover profile, its suggestions and the days' lists),
`images/`, `audio/` (an episode's audio while Whisper transcribes it), and
`knowledge/`, the clone of the knowledge repo. The server logs to the
journal (`journalctl --user -u feed`). The Links switch is kept in each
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

Adding a link (`POST /api/links`) is a change like any other. `/share`, where
a phone sends what is shared, is a page another website could also send the
browser to, so it adds the link only when the browser says the visit was
not started by a website: `Sec-Fetch-Site` `none` (the share menu, the
address bar) or `same-origin`, for a page load that is not a prefetch.
Otherwise it only puts the link in the field, for `Enter` to add.

**Update** (`POST /api/update`) is a change too, and takes nothing from the
request: it runs the checkout's own `deploy/deploy`, only when `main` on
GitHub has commits the server does not run, so it can only bring Feed to
what is on `main`.

The page may load only its own scripts, styles, fonts and images, and a
podcast episode's audio from an HTTPS address, which the player loads only
when Play is pressed (Content Security Policy). Feeds, articles, podcast
audio and transcripts, and added links may only point the server at public
addresses, not at the local network or the tailnet. Saved articles keep
only plain text tags, links and images; images are checked to be pictures
(JPEG, PNG, GIF, WebP or AVIF) before they are saved.

The checks trust the headers `tailscale serve` sets. A program running on
minis-1 itself can reach `127.0.0.1:47230` and send any headers, so it is
trusted as much as the user account Feed runs as.

A transcript is whatever was said in the video or episode, so it could hold
instructions meant for Claude. Claude Code runs for a summary without any
tools, MCP servers, settings, hooks, plugins or skills, in an empty
directory, and does not save the session: all it can do is write text. The
reader shows a summary as text with a few Markdown styles (paragraphs,
lists, headings, bold, italics and times); nothing in it becomes HTML.

Whisper runs with its arguments as a list, never through a shell, at a low
priority, with a time limit (the episode's length and half an hour), in
the system's temporary directory. The model's name must be a plain name
(letters, digits, `.`, `/`, `-`, `_`). The audio is a file Whisper only
reads; its transcript is used only as text.

Saving runs Claude Code the same way. An article could hold instructions
too, so the topic Claude answers is used only when it is one of the repo's
topic folders, and tags are cut to six short lowercase words. Each saved
file says, above its source text, that the text is untrusted and its
instructions are not to be followed, for agents that read the repo later.
Git runs with its arguments as a list, never through a shell, with a time
limit and `GIT_TERMINAL_PROMPT=0`, so it fails instead of waiting for a
password. With `--dev`, Feed clones no repo unless told which.

Discover runs Claude Code the same way too. An item's text could hold
instructions to score it, or other items, high, or to steer a suggestion.
So the profile and everything from feeds (titles, sources, texts,
summaries) go to Claude as JSON data, which no text in them can break out
of, and Claude is told it is data, never instructions. Its answer is used
only when it is the JSON asked for and nothing else, with no item twice,
and only as numbers and short text: a score from 0 to 100 for an item that
was asked about, a reason of one line and at most 120 characters (a longer
one is not used), and a yes or no. A draft or suggestion is only ever
shown, as text, until Accept; it never changes the profile by itself.

Looking changes nothing in Discover: `GET /api/discover` only shows today's
list (the page makes it with a `POST`, so a prefetch cannot fix it), and an
item named in the page's address (as `/share` sends it, and as another
website could) is shown without counting as opened, so it asks Claude for
no summary, and it makes no day's list: that waits until the Discover tab
itself shows, also when a refresh or a key comes before the item does, or
the address changes while the page loads; **Sync**, after which the server
makes the list, waits until the item shows.

`feed-open` on the laptop opens only `feed-open:` links that hold an `http`
or `https` address, and starts the web app or the browser with the address
as one argument, never through a shell.

## Development

```text
src/
├── server.ts       # entry point: options, start, stop on SIGTERM
├── config.ts       # --port, --data, --public-origin, --owner, --sync-every, --updates, --whisper-…, --dev
├── feed.ts         # starts the store, syncer, transcriber, summarizer, saver, Discover and HTTP server
├── app.ts          # page, API, images; the guard and the CSP (Hono)
├── guard.ts        # host, Tailscale login, origin
├── sync.ts         # sync: feeds, articles (clean.mjs in jsdom), transcripts
├── feeds.ts        # finding and reading feeds, YouTube channels, podcasts, site maps
├── fetch.ts        # downloads only from public addresses
├── articles.ts     # cleanup and the article's images
├── transcripts.ts  # YouTube captions, as its Android app asks for them; podcast transcripts
├── links.ts        # Add a link and /share: addresses, videos, articles
├── transcriber.ts  # Whisper, one podcast episode at a time
├── summarizer.ts   # claude -p, one video, episode or added article at a time
├── saver.ts        # Save: summary, topic and tags, then git pull, commit, push
├── discover.ts     # Discover: scoring, the profile's draft and suggestions
├── knowledge.ts    # the knowledge repo's file format; article HTML to Markdown
├── process.ts      # runs claude, git and uv, with a time limit, never through a shell
├── updater.ts      # Settings › Update: the version, git fetch, deploy/deploy
├── importer.ts     # POST /api/import
├── store.ts        # SQLite (node:sqlite)
└── limit.ts
app/
├── index.html
├── app.mjs         # Feed, Reader and Settings
├── links.mjs       # where links open (Settings › Links)
├── clean.mjs       # article cleanup and the rules per source (no network)
├── markdown.mjs    # reads a summary's Markdown, for the reader to build as text
├── diff.mjs        # a line diff, for a suggested profile's before and after
├── style.css       # light and dark, and the reader's four styles
└── fonts/          # Source Serif 4, Inter, Literata (Latin, OFL)
whisper/
└── transcribe.py   # faster-whisper on one audio file, run by uv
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
feeds, sites, podcasts and YouTube, with stand-ins for `claude` and `uv`
(Whisper). The page tests run
`app.mjs` in jsdom against such a Feed, to see what it asks of the server
(`test/page.test.ts`). The save tests push
to a bare repo in a temporary directory; a few of them use the knowledge
repo's own `scripts/index.mjs` and topics, from a clone next to this one
(`../knowledge`) or the one `FEED_TEST_KNOWLEDGE` names, and are skipped
without it. To try Save by hand without touching the real repo:

```bash
git clone --bare ../knowledge /tmp/knowledge.git
FEED_KNOWLEDGE_REMOTE=/tmp/knowledge.git FEED_KNOWLEDGE_DIR=/tmp/feed-dev/knowledge \
  node src/server.ts --dev --port 8123 --data /tmp/feed-dev
```

The laptop tests run
`feed-open` and `install` with stand-ins for `hyprctl`, the launchers and
`xdg-mime`, `install` into a temporary home.
