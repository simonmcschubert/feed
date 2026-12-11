// Feed: the three views (Feed, Reader, Settings); the Feed has two tabs,
// Following (every item of the Following sources) and Discover (the day's
// list of the best items of the Discover sources). The server syncs by
// itself (on start, then every hour) and when Sync is pressed; it saves
// articles cleaned up, summarizes videos, adds links typed in the Add link
// field or shared from a phone, saves items to the knowledge repo when Save
// is pressed, and has Claude score Discover items against the interest
// profile. This page shows what it has.
import { lineDiff } from './diff.mjs';
import { atTime, linkAttributes, loadOpenInApps, prepareLinks, saveOpenInApps } from './links.mjs';
import { clock, parseMarkdown } from './markdown.mjs';

const state = {
  sources: [],
  items: [],
  dataDir: '',
  keepReadDays: 30,
  syncMinutes: 60,
  lastSync: null, // {at, added, errors} of the server's last sync
  serverSyncing: false, // a sync runs on the server, asked for here or not
  readerStyle: null, // Settings > Reader: one of READER_STYLES
  templates: [], // Settings > Summaries: {id, name, prompt}
  // Claude Code's summaries: claude (found), template (the default's id),
  // waiting (items), running, working (an item's id), error (of the last
  // one), model.
  summaries: { claude: false, template: null, waiting: 0, running: false, working: null, error: '', model: '' },
  // Whisper's transcripts of podcast episodes: whisper (uv found), running,
  // working (an episode's id), progress (0 to 1), error (of the last one),
  // model, waiting (episodes).
  transcripts: { whisper: false, running: false, working: null, progress: null, error: '', model: '', waiting: 0 },
  // Saves to the knowledge repo: running, working (an item's id), error (of
  // the last one), waiting (items), dir (the clone), remote, model (topics).
  saves: { running: false, working: null, error: '', waiting: 0, dir: '', remote: null, model: '' },
  // Discover: Claude Code (claude), running, working (scoring | drafting |
  // suggesting), drafting (asked or running), error, waiting (items to
  // score), the models, sources (how many in Discover), profile ({text,
  // updated_at, revision}), profileRevision (also with no profile),
  // suggestion (waiting to be accepted or dismissed), keepDays, and day,
  // made and picks: today's list, once it is made (preparing: the server
  // makes it once Claude has scored what waits).
  discover: { claude: false, running: false, working: null, drafting: false, error: '', waiting: 0, scoreModel: '', profileModel: '', sources: 0, profile: null, profileRevision: 0, suggestion: null, keepDays: 7, day: '', made: false, preparing: false, picks: [] },
  tab: 'following', // the Feed's tab: following | discover (kept in this browser)
  profileEdit: null, // Settings > Discover: the profile as typed, not saved yet
  addTier: 'following', // Settings > Sources: the tier of a source added
  noting: null, // Save pressed: the id of the item whose note is being written
  editing: null, // the template being edited in Settings: {id (null: a new one), name, prompt}
  pickedTemplate: null, // the reader's template for the next summary; null: the default
  openInApps: false, // Settings > Links, for this device
  view: 'feed', // feed | reader | settings
  show: 'unread', // unread | all
  source: 0, // 0: all sources
  selected: 0,
  reader: null, // the open article or video, with its content
  feedScroll: 0,
  syncing: false, // Sync pressed here, and not answered yet
  adding: false, // a source being added (Settings)
  // The Add link field: a link being added, why the last one could not be,
  // and a hint (a link shared from elsewhere, waiting for Enter).
  link: { adding: false, error: '', note: '' },
  status: '',
  // Settings > Update (updater.ts): enabled (FEED_UPDATES on the server),
  // running (the version: {sha, short, subject, at}), checking, checkedAt,
  // behind (commits on main it does not run), changes ({short, subject}),
  // blocked (why it cannot update now), updating, error, output (the end
  // of a failed update's output).
  update: { enabled: false, running: null, checking: false, checkedAt: null, behind: null, changes: [], blocked: '', updating: false, error: '', output: '' },
  updateWait: '', // Update pressed: the page waits for the new version, and says so
};

const $ = (id) => document.getElementById(id);
const main = $('main');

function storage() {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

// --- server -------------------------------------------------------------------------

// A request to Feed's server; with `timeout` (ms), one not answered by then
// fails.
const TOO_LONG = 'Feed took too long to answer';
async function api(method, path, body, { timeout } = {}) {
  let response;
  try {
    response = await fetch(path, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
      signal: timeout ? AbortSignal.timeout(timeout) : undefined,
    });
  } catch (error) {
    if (error?.name === 'TimeoutError') throw new Error(TOO_LONG);
    banner("Feed's server can't be reached. It may be restarting; this page tries again in a minute.");
    throw new Error("The server can't be reached");
  }
  $('banner').hidden = true;
  const data = await response.json().catch((error) => {
    if (error?.name === 'TimeoutError') throw new Error(TOO_LONG);
    return {};
  });
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}

// Loads the state. It has today's Discover list once it is made; while the
// Discover feed shows, this makes it, at the first view of the day, with a
// POST (a GET changes nothing). Not while a shared item or link is being
// shown (mayMakeList()), nor while the server prepares it.
async function load() {
  const data = await api('GET', '/api/state');
  const today = mayMakeList() && !data.discover.made && !data.discover.preparing ? await api('POST', '/api/discover') : null;
  state.sources = data.sources;
  state.items = data.items;
  state.discover = today ? { ...data.discover, ...today } : data.discover;
  state.dataDir = data.dataDir;
  state.keepReadDays = data.keepReadDays;
  state.syncMinutes = data.syncMinutes;
  state.lastSync = data.lastSync;
  state.serverSyncing = data.syncing;
  state.templates = data.templates;
  state.summaries = data.summaries;
  state.transcripts = data.transcripts;
  state.saves = data.saves;
  if (!state.templates.some((t) => t.id === state.pickedTemplate)) state.pickedTemplate = null;
  // Only this page changes the style, so the server's copy is read once.
  if (!state.readerStyle) {
    state.readerStyle = savedStyle = data.readerStyle;
    applyReaderStyle();
  }
  resetSource();
}

// The source Following is filtered by, unless it is gone or in Discover
// now (moved on another device, say): then all sources, before any rows are
// picked for it.
function resetSource() {
  if (state.source && !followingSources().some((s) => s.id === state.source)) state.source = 0;
}

// --- sync -----------------------------------------------------------------------------

// The server makes today's Discover list after a sync: pressed while a
// shared item or link is being shown, or while the address names one whose
// hashchange is still to come, the sync shows it first, so the list does not
// come first. Pressed before the page started (its first state failed, say),
// it starts it, the share with it. While it waits, the page goes on loading
// what is new (syncWaits).
let syncWaits = false;
async function sync() {
  if (state.syncing) return;
  state.syncing = true;
  syncWaits = true;
  setStatus('Syncing…');
  render();
  try {
    if (!loaded) await start();
    for (;;) {
      await sharesShown();
      if (!location.hash) break;
      await fromShare();
    }
    syncWaits = false;
    await api('POST', '/api/sync');
    await load();
    await refreshReader();
    state.syncing = false;
    setStatus(updated());
  } catch (error) {
    setStatus(error.message);
  } finally {
    state.syncing = false;
    syncWaits = false;
    render();
  }
  watch();
}

// An article opened while it was still being saved shows its text once
// the sync has saved it; a video or an episode, its transcript and summary
// once they come. True when the reader has something new to show.
async function refreshReader() {
  if (state.view !== 'reader') return false;
  const open = state.reader;
  const item = findItem(open.id);
  let fresh;
  if (!item) {
    // In neither list: a Discover item not in today's list (shown from a
    // shared link or the Add link field), or in a day's list gone by. Asked
    // for by itself, a GET; one that is gone since stays as it is.
    try {
      fresh = await api('GET', `/api/items/${open.id}`);
    } catch (error) {
      if (error.message === 'No such item') return false;
      throw error;
    }
    if (ITEM_FIELDS.every((key) => JSON.stringify(fresh[key] ?? null) === JSON.stringify(open[key] ?? null))) return false;
    if (state.view !== 'reader' || state.reader !== open) return false;
    state.reader = fresh;
    return true;
  }
  // Marked read or unread on another device.
  const readChanged = Boolean(item.read_at) !== Boolean(open.read_at);
  if (readChanged) open.read_at = item.read_at;
  if (isMedia(open)) {
    fresh = await api('GET', `/api/items/${item.id}`);
    if ([...VIDEO_FIELDS, ...SAVE_FIELDS].every((key) => JSON.stringify(fresh[key]) === JSON.stringify(open[key]))) return readChanged;
  } else {
    const saveChanged = SAVE_FIELDS.some((key) => (item[key] ?? null) !== (open[key] ?? null))
      || (item.summary_state ?? null) !== (open.summary_state ?? null); // an added article's summary came
    if (!saveChanged && (open.state === 'ready' || item.state === open.state)) return readChanged;
    fresh = item.state === 'ready' ? await api('GET', `/api/items/${item.id}`) : item;
  }
  // Unless another item was opened in the meantime.
  if (state.view !== 'reader' || state.reader !== open) return false;
  state.reader = fresh;
  return true;
}

const VIDEO_FIELDS = ['transcript', 'transcript_error', 'first_failed', 'transcribe_error', 'summary', 'summary_template', 'summary_error', 'summary_state'];

// A video or a podcast episode: a transcript and a summary, no article.
const isMedia = (item) => item?.kind === 'video' || item?.kind === 'podcast';
const SAVE_FIELDS = ['reaction', 'save_state', 'save_error', 'save_attempts', 'save_topic', 'save_path'];
// What can change of an item the reader shows: an article's text comes with its state.
const ITEM_FIELDS = ['read_at', 'state', 'error', ...VIDEO_FIELDS, ...SAVE_FIELDS, 'save_note'];

// While the server syncs, Claude Code summarizes videos or items are saved
// to knowledge, the status line says so, the feed shows which wait, and the
// reader shows a summary once it is made.
let watching = false;
async function watch() {
  if (watching) return;
  watching = true;
  try {
    while (state.summaries.running || state.transcripts.running || state.serverSyncing || state.saves.running || state.discover.running || state.discover.preparing) {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      if ((state.syncing && !syncWaits) || state.adding || state.link.adding) continue; // they load and render themselves
      await refresh();
    }
  } catch {
    // The server can't be reached; api() says so.
  } finally {
    watching = false;
  }
}

// Loads what is new on the server and shows it, unless Settings is open or
// a note is being written, which would lose what is typed. In Settings, a
// change to Discover (a draft that came back, say) is shown in its section
// only, which keeps what is typed in the profile.
async function refresh() {
  const before = signature();
  const profileBefore = discoverSignature();
  await load();
  const changed = (await refreshReader()) || signature() !== before;
  setStatus(updated());
  if (changed && state.view !== 'settings' && state.noting === null) render();
  else $('sync').disabled = state.syncing || state.serverSyncing;
  if (state.view === 'settings' && discoverSignature() !== profileBefore) renderDiscoverSettings();
}

// What the feed shows: its rows, the sources (the menu of Following, the
// empty states) and what the Discover tab says without rows (the profile,
// a suggestion, Claude Code, the day's list being made).
function signature() {
  const row = (i) => `${i.id}.${i.state}.${i.summary_state}.${i.read_at ? 1 : 0}.${i.reaction}.${i.save_state}`;
  const { working, waiting, error, picks, profileRevision, sources, suggestion, claude, day, made, preparing } = state.discover;
  const discover = JSON.stringify([working, waiting, error, profileRevision, sources, suggestion?.id ?? null, claude, day, made, preparing]);
  const { working: transcribing, progress } = state.transcripts;
  const heard = transcribing === null ? '' : `${transcribing}.${Math.floor((progress ?? 0) * 20)}`; // in steps of 5%
  return `${state.summaries.working}:${heard}:${state.saves.working}:${state.serverSyncing}:${discover}:` +
    `${state.sources.map((s) => `${s.id}.${s.tier}`).join()}:` +
    `${state.items.map(row).join()}:${picks.map((i) => `${row(i)}.${i.rank}`).join()}`;
}

function discoverSignature() {
  const { drafting, working, error, suggestion, profileRevision, claude } = state.discover;
  return JSON.stringify([drafting, working, error, suggestion?.id, profileRevision, claude]);
}

// The server syncs every hour; a window left open (or shown again) shows
// what it found, unless a sync, or a source or link being added, loads it
// itself. Before the page started (its first state failed), this starts it.
function catchUp() {
  if (document.hidden || (state.syncing && !syncWaits) || state.adding || state.link.adding) return;
  (loaded ? refresh() : start()).then(() => watch(), () => {});
}
setInterval(catchUp, 60_000);
document.addEventListener('visibilitychange', catchUp);

// --- actions --------------------------------------------------------------------------

// The items of the tab shown: Following, of the source picked; Discover,
// today's list.
function visible() {
  const shown = (i) => state.show === 'all' || !i.read_at;
  if (state.tab === 'discover') return state.discover.picks.filter(shown);
  return state.items.filter((i) => shown(i) && (!state.source || i.source_id === state.source));
}

// An item of either tab, or null.
function findItem(id) {
  return state.items.find((i) => i.id === id) ?? state.discover.picks.find((i) => i.id === id) ?? null;
}

// Every copy of an item this page holds, to change them together.
function copies(id) {
  return [state.items.find((i) => i.id === id), state.discover.picks.find((i) => i.id === id), state.reader?.id === id && state.reader].filter(Boolean);
}

function sourceOf(item) {
  return state.sources.find((s) => s.id === item.source_id);
}

// The sources that are synced: all but the built-in Added.
function feedSources() {
  return state.sources.filter((s) => s.kind !== 'added');
}

// The sources whose items Following shows: Following ones and Added.
function followingSources() {
  return state.sources.filter((s) => s.tier !== 'discover');
}

const unreadIn = (items) => items.filter((i) => !i.read_at).length;

// The Feed's tab, kept in this browser.
function setTab(tab) {
  if (state.tab === tab && state.view === 'feed') return;
  state.tab = tab;
  state.selected = 0;
  try {
    storage()?.setItem('feed.tab', tab);
  } catch {
    // not kept
  }
  show('feed');
}

// Whether the Discover feed is on screen: only then is today's list made.
function discoverShown() {
  return state.view === 'feed' && state.tab === 'discover';
}

// Shared items or links (#item=, #add=, from /share) being shown: until one
// shows, nothing makes today's Discover list, which would come first (a
// refresh, a view shown, the first load, a sync). Then the Discover feed
// makes it, if it is what shows. The start counts as one: a share may come
// while the first state loads.
let sharing = 0;
const afterSharing = []; // what waits until none is being shown (sharesShown())

// A shared item or link is being shown until the promise `work` settles.
async function whileSharing(work) {
  sharing++;
  try {
    return await work();
  } finally {
    if (--sharing === 0) for (const resolve of afterSharing.splice(0)) resolve();
  }
}

// Resolves once no shared item or link is being shown.
function sharesShown() {
  return sharing === 0 ? Promise.resolve() : new Promise((resolve) => afterSharing.push(resolve));
}

// Whether today's list may be made now, if it is not yet: not while a
// share is being shown, nor when the address names one not taken yet (its
// hashchange still to come).
function mayMakeList() {
  return discoverShown() && sharing === 0 && !location.hash;
}

// The Discover feed came into view: today's list, made now when it is not
// yet (the first view of the day). While Claude scores, the server makes it
// once scoring is over (preparing), and watch() shows it then.
async function showDiscover() {
  if (!mayMakeList() || state.discover.made || state.discover.preparing) return;
  try {
    Object.assign(state.discover, await api('POST', '/api/discover'));
  } catch (error) {
    toast(error.message);
    return;
  }
  if (discoverShown()) render();
  if (state.discover.preparing) watch();
}

// Where an item comes from: a link added by hand names its channel or site.
function sourceName(item) {
  return item.source_name || sourceOf(item)?.title || '';
}

// Shows an item in the feed, selected, turning off the filters that hide it.
function reveal(id) {
  const item = findItem(id);
  if (!item) return null;
  state.tab = state.items.includes(item) ? 'following' : 'discover';
  if (state.source && item.source_id !== state.source) state.source = 0;
  if (item.read_at && state.show === 'unread') state.show = 'all';
  state.view = 'feed';
  state.noting = null;
  state.selected = Math.max(0, visible().findIndex((i) => i.id === id));
  return item;
}

// Opens an item in the reader, as the reader asked (a click, Enter, o, or
// a link added in the field). The server notes it, and asks for the
// summary of a Discover item, which gets none by itself.
async function openItem(item) {
  if (!item) return;
  state.feedScroll = scrollY;
  let full = item;
  let asked = false;
  try {
    asked = (await api('POST', `/api/items/${item.id}/open`)).asked;
    if (item.state === 'ready' || isMedia(item)) full = await api('GET', `/api/items/${item.id}`);
  } catch (error) {
    toast(error.message);
    return;
  }
  if (asked) {
    for (const copy of copies(item.id)) copy.summary_state = 'waiting';
    load().then(() => watch(), () => {}); // shows the summary once it is made
  }
  showReader(full);
}

// A shared item still not fetched after this long is not shown: nothing
// else (a sync, today's list) waits on it longer.
const SHARE_TIMEOUT = 15_000;

// Shows an item in the reader, noting nothing: one the address names
// (#item=, from /share), which another site may have made. Opening it
// from the list then notes it.
async function viewItem(id) {
  let item;
  try {
    item = await api('GET', `/api/items/${id}`, undefined, { timeout: SHARE_TIMEOUT });
  } catch (error) {
    toast(error.message === 'No such item' ? 'The shared item is no longer in Feed' : error.message, 5000);
    return;
  }
  state.feedScroll = scrollY;
  showReader(item);
}

function showReader(item) {
  state.reader = item;
  state.view = 'reader';
  render();
  scrollTo(0, 0);
}

// A link as Feed opens it: in a new tab, or in an Omarchy app (Settings › Links).
function link(url, props, ...children) {
  return h('a', { ...props, ...linkAttributes(url, state.openInApps) }, ...children);
}

// Opens a link from a key press, as a click on it would.
function openUrl(url) {
  const a = link(url, { hidden: true });
  document.body.append(a);
  a.click();
  a.remove();
  if (linkAttributes(url, state.openInApps).href !== url) toast('Opening in Omarchy…');
}

// Asks for a summary of the open video or episode with the template picked
// in the reader; it is made next (an episode without a transcript is
// transcribed first).
async function summarize(item) {
  if (!canSummarize(item)) return;
  try {
    await api('POST', `/api/items/${item.id}/summarize`, { template: state.pickedTemplate ?? state.summaries.template });
    await load();
    await refreshReader();
  } catch (error) {
    toast(error.message, 6000);
  }
  render();
  watch();
}

function canSummarize(item) {
  return isMedia(item) && (item.transcript || (item.kind === 'podcast' && state.transcripts.whisper))
    && item.summary_state !== 'waiting' && state.summaries.claude && state.templates.length > 0;
}

async function saveSettings(body) {
  try {
    await api('POST', '/api/settings', body);
    await load();
  } catch (error) {
    toast(error.message);
  }
  render();
  watch();
}

async function saveTemplate() {
  const { id, name, prompt } = state.editing;
  try {
    await api('POST', id ? `/api/templates/${id}` : '/api/templates', { name, prompt });
    state.editing = null;
    await load();
  } catch (error) {
    toast(error.message, 6000);
  }
  render();
}

async function removeTemplate(template) {
  if (!confirm(`Remove the template ${template.name}?`)) return;
  try {
    await api('DELETE', `/api/templates/${template.id}`);
    if (state.editing?.id === template.id) state.editing = null;
    await load();
  } catch (error) {
    toast(error.message);
  }
  render();
}

async function setRead(item, read) {
  try {
    await api('POST', `/api/items/${item.id}/read`, { read });
  } catch (error) {
    toast(error.message);
    return;
  }
  const stamp = read ? Math.floor(Date.now() / 1000) : null;
  for (const i of [item, ...copies(item.id)]) i.read_at = stamp;
  render();
}

// 👍 or 👎; pressed again, neither.
async function react(item, reaction) {
  const next = item.reaction === reaction ? null : reaction;
  try {
    await api('POST', `/api/items/${item.id}/reaction`, { reaction: next });
  } catch (error) {
    toast(error.message);
    return;
  }
  for (const i of [item, ...copies(item.id)]) i.reaction = next;
  render();
  load().then(() => watch(), () => {}); // enough reactions: Claude may suggest a change to the profile
}

function canSave(item) {
  return Boolean(item) && (!item.save_state || item.save_state === 'failed');
}

// Save opens a field for a note on why it matters; Enter saves, Esc cancels.
function askNote(item) {
  if (item?.save_state === 'saved') return void toast(`Saved in knowledge: ${item.save_path || item.save_topic}`, 4000);
  if (!canSave(item)) return;
  if (!state.summaries.claude) return void toast(NO_CLAUDE_SAVE, 6000);
  state.noting = item.id;
  render();
  main.querySelector('.note-form input')?.focus();
}

function cancelNote() {
  state.noting = null;
  render();
}

// Saves the item to knowledge once it has its summary, and gives it 👍.
async function saveItem(item, note) {
  state.noting = null;
  try {
    await api('POST', `/api/items/${item.id}/save`, { note: note || null });
    await load();
    await refreshReader();
    toast('Saving to knowledge…');
  } catch (error) {
    toast(error.message, 6000);
  }
  render();
  watch();
}

async function setAutoSave(source, on) {
  try {
    await api('POST', `/api/sources/${source.id}/auto-save`, { on });
    await load();
  } catch (error) {
    toast(error.message);
  }
  render();
}

async function setTier(source, tier) {
  try {
    await api('POST', `/api/sources/${source.id}/tier`, { tier });
    await load();
    toast(tier === 'discover' ? `${source.title} is in Discover now` : `${source.title} is in Following now`);
  } catch (error) {
    toast(error.message);
  }
  render();
  watch();
}

// Settings > Discover: the profile as typed is saved; empty removes it.
async function saveProfile() {
  const text = state.profileEdit ?? state.discover.profile?.text ?? '';
  try {
    await api('POST', '/api/profile', { text });
    state.profileEdit = null;
    await load();
    toast(text.trim() ? 'Profile saved' : 'Profile removed');
  } catch (error) {
    toast(error.message, 6000);
  }
  render();
  watch();
}

// Claude drafts a profile in the background; it comes back as a suggestion.
// One at a time: pressed again (on another device, say), it is the same one.
async function draftProfile() {
  try {
    if ((await api('POST', '/api/profile/draft')).already) toast('Claude is drafting a profile already');
    await load();
  } catch (error) {
    toast(error.message, 6000);
  }
  renderDiscoverSettings();
  watch();
}

async function decideSuggestion(suggestion, decision) {
  if (decision === 'accept' && state.profileEdit !== null && state.profileEdit !== (state.discover.profile?.text ?? '')
    && !confirm('Accepting replaces the profile, and what is typed in it but not saved.')) return;
  try {
    await api('POST', `/api/profile/suggestions/${suggestion.id}/${decision}`);
    if (decision === 'accept') state.profileEdit = null;
    await load();
    toast(decision === 'accept' ? 'Profile updated' : 'Suggestion dismissed');
  } catch (error) {
    toast(error.message);
  }
  render();
  watch();
}

async function markAllRead() {
  const ids = visible().filter((i) => !i.read_at).map((i) => i.id);
  if (!ids.length || !confirm(`Mark ${ids.length} ${ids.length === 1 ? 'item' : 'items'} as read?`)) return;
  try {
    await api('POST', '/api/read', { ids });
    await load();
  } catch (error) {
    toast(error.message);
  }
  render();
}

async function addSource(address) {
  state.adding = true;
  render();
  try {
    const result = await api('POST', '/api/sources', { url: address, tier: state.addTier });
    await load();
    setStatus(updated());
    toast(`Added ${result.source.title}`);
    state.adding = false;
    render();
    watch();
    return true;
  } catch (error) {
    state.adding = false;
    render();
    toast(error.message, 6000);
    return false;
  }
}

// Adds a link from the Add link field: the server fetches the video and its
// transcript, or the article, and Claude then summarizes it. The new item
// (or the one that had the link already) is selected.
async function addLink(value) {
  const url = value.trim();
  if (!url || state.link.adding) return;
  state.link = { adding: true, error: '', note: '' };
  render();
  try {
    const added = await api('POST', '/api/links', { url });
    await load();
    linkInput.value = '';
    linkInput.blur();
    state.link.adding = false;
    // An item of a Discover source not in today's list opens in the reader.
    if (!reveal(added.id)) openItem({ id: added.id, kind: added.kind, state: 'ready' });
    setStatus(updated());
    toast(added.existing ? `Already in Feed: ${added.title}` : `Added ${added.title}`, 4000);
  } catch (error) {
    state.link.adding = false;
    state.link.error = error.message;
  }
  render();
  watch();
}

function focusLinkField() {
  if (state.tab !== 'following') setTab('following');
  if (state.view !== 'feed') show('feed');
  linkInput.focus();
  linkInput.select();
}

// Esc in the field: back to the feed's keys.
function leaveLinkField() {
  state.link.error = '';
  state.link.note = '';
  linkInput.blur();
  render();
}

// The address changed to a shared item or link: shown as at the start, and
// nothing makes today's list until it is (sharing).
function fromShare() {
  return whileSharing(showShared);
}

// Opened from /share (the server added what a phone shared): shows the
// item, also one of Discover not in today's list, or puts the link in the
// field of Following with why it could not be added, or waiting for Enter
// when another site sent it. Anyone can make such an address, so showing
// the item notes nothing (viewItem()). Done when it is shown; then the
// Discover feed, if that is what shows, gets today's list (showDiscover()).
async function showShared() {
  if (!location.hash) return;
  const params = new URLSearchParams(location.hash.slice(1));
  history.replaceState(null, '', location.pathname + location.search);
  const id = Number(params.get('item'));
  if (id) {
    if (reveal(id)) render(); // selected in its list, when it is in one
    await viewItem(id);
    return;
  }
  if (!params.has('add') && !params.has('error')) return;
  if (state.tab !== 'following') setTab('following'); // the field is there
  state.view = 'feed';
  linkInput.value = params.get('add') ?? '';
  state.link.error = params.get('error') ?? '';
  state.link.note = state.link.error ? '' : 'Shared from elsewhere: Enter adds it.';
  render();
  linkInput.focus();
}

async function removeSource(source) {
  if (!confirm(`Remove ${source.title} and its items?`)) return;
  try {
    await api('DELETE', `/api/sources/${source.id}`);
    await load();
  } catch (error) {
    toast(error.message);
  }
  render();
}

function setOpenInApps(on) {
  state.openInApps = on;
  if (!saveOpenInApps(storage(), on)) toast('This browser does not keep the setting; it applies until the page reloads.', 5000);
  render();
}

// style.css sets the reader in the style named on <html>.
function applyReaderStyle() {
  document.documentElement.dataset.reader = state.readerStyle;
}

// Saves one choice at a time, in the order they were made. A failed save
// goes back to the last saved style, unless a newer choice follows it.
let savedStyle = null;
let saving = Promise.resolve();
let choices = 0;
function setReaderStyle(style) {
  const choice = ++choices;
  state.readerStyle = style;
  applyReaderStyle();
  saving = saving.then(async () => {
    try {
      await api('POST', '/api/settings', { readerStyle: style });
      savedStyle = style;
    } catch (error) {
      if (choice !== choices) return;
      state.readerStyle = savedStyle;
      applyReaderStyle();
      toast(error.message);
      render();
    }
  });
}

function show(view) {
  state.noting = null;
  if (view === 'feed' && state.view === 'reader') {
    state.view = 'feed';
    render();
    scrollTo(0, state.feedScroll);
  } else {
    state.view = view;
    render();
    scrollTo(0, 0);
  }
  if (view === 'feed') showDiscover();
  if (view === 'settings') loadUpdate();
}

// --- rendering ------------------------------------------------------------------------

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value == null || value === false) continue;
    if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else if (key === 'class') el.className = value;
    else el.setAttribute(key, value === true ? '' : value);
  }
  el.append(...children.flat().filter((c) => c != null && c !== false));
  return el;
}

// The Add link field, made once and kept across renders, so a refresh in
// the background keeps what is typed, and the focus.
const linkInput = h('input', {
  type: 'text', name: 'link', inputmode: 'url', enterkeyhint: 'go', autocomplete: 'off', spellcheck: 'false',
  placeholder: 'Add a link: a video or an article', 'aria-label': 'Add a link', title: 'a',
  onkeydown: (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      leaveLinkField();
    }
  },
  oninput: () => {
    if (!state.link.error && !state.link.note) return;
    state.link.error = '';
    state.link.note = '';
    render();
  },
});

function render() {
  const typing = document.activeElement === linkInput ? [linkInput.selectionStart, linkInput.selectionEnd] : null;
  renderView();
  if (typing && linkInput.isConnected) {
    linkInput.focus({ preventScroll: true });
    linkInput.setSelectionRange(...typing);
  }
}

function renderView() {
  const unread = unreadIn(state.items) + unreadIn(state.discover.picks);
  document.title = unread ? `Feed (${unread})` : 'Feed';
  $('nav').replaceChildren(
    h('button', { class: state.view !== 'settings' ? 'tab active' : 'tab', onclick: () => show('feed'), title: 'Ctrl+1' }, 'Feed', unread ? h('span', { class: 'count' }, String(unread)) : null),
    h('button', { class: state.view === 'settings' ? 'tab active' : 'tab', onclick: () => show('settings'), title: 'Ctrl+2' }, 'Settings'),
  );
  $('sync').disabled = state.syncing || state.serverSyncing;
  $('status').textContent = state.status;
  if (state.view === 'feed') renderFeed();
  else if (state.view === 'reader') renderReader();
  else renderSettings();
}

// "Updated 10:42" (the server's last sync), how many sources failed in it,
// and the videos Claude Code is summarizing.
function updated() {
  let line = '';
  if (state.syncing || state.serverSyncing) line = 'Syncing…';
  else if (state.lastSync) {
    const time = new Date(state.lastSync.at * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const failed = state.sources.filter((s) => s.error).length;
    line = `Updated ${time}` + (failed ? ` · ${failed} ${failed === 1 ? 'source' : 'sources'} failed` : '');
  }
  const { claude, running, waiting, error } = state.summaries;
  const kinds = new Set(state.items.filter((i) => i.summary_state === 'waiting' && (i.kind !== 'podcast' || i.transcribed)).map((i) => i.kind));
  const [one, many] = kinds.size > 1 ? ['item', 'items'] : kinds.has('article') ? ['article', 'articles'] : kinds.has('podcast') ? ['episode', 'episodes'] : ['video', 'videos'];
  const more = claude && running && waiting ? `summarizing ${waiting} ${waiting === 1 ? one : many}`
    : claude && error && waiting ? 'a summary failed' : '';
  const heard = state.transcripts;
  const transcribing = heard.whisper && heard.working !== null
    ? `transcribing ${Math.max(1, heard.waiting)} ${heard.waiting > 1 ? 'episodes' : 'episode'}${heard.progress ? ` (${Math.round(heard.progress * 100)}%)` : ''}`
    : heard.whisper && heard.error && heard.waiting ? 'a transcription failed' : '';
  const saves = state.saves;
  const saving = saves.working !== null ? 'saving to knowledge' : saves.error && saves.waiting ? 'a save failed' : '';
  const discover = state.discover;
  const scoring = discover.working === 'scoring' ? `scoring ${discover.waiting} for Discover`
    : discover.working === 'drafting' ? 'drafting the profile'
    : discover.working === 'suggesting' ? 'looking at the profile' : '';
  return [line, transcribing, more, saving, scoring].filter(Boolean).join(' · ');
}

function setStatus(text) {
  state.status = text;
  $('status').textContent = text;
}

// The Feed's two tabs, each with its unread items.
function feedTabs() {
  const tab = (name, label, count, key) => h('button', {
    type: 'button', role: 'tab', class: state.tab === name ? 'tab active' : 'tab', 'aria-selected': state.tab === name ? 'true' : 'false',
    title: key, onclick: () => setTab(name),
  }, label, count ? h('span', { class: 'count' }, String(count)) : null);
  return h('div', { class: 'feed-tabs', role: 'tablist', 'aria-label': 'Feed' },
    tab('following', 'Following', unreadIn(state.items), 'f'),
    tab('discover', 'Discover', unreadIn(state.discover.picks), 'd'));
}

function showSwitch() {
  return h('div', { class: 'switch' },
    h('button', { class: state.show === 'unread' ? 'on' : '', onclick: () => { state.show = 'unread'; render(); }, title: 'u' }, 'Unread'),
    h('button', { class: state.show === 'all' ? 'on' : '', onclick: () => { state.show = 'all'; render(); }, title: 'u' }, 'All'));
}

const HINT = 'f/d following/discover · j/k move · enter open · a add link · m read · +/- like/dislike · b save · u unread/all · r sync';

function renderFeed() {
  if (state.tab === 'discover') return renderDiscover();
  resetSource(); // before the rows: a source in Discover now has none here
  const items = visible();
  state.selected = Math.max(0, Math.min(state.selected, items.length - 1));
  const unreadHere = items.filter((i) => !i.read_at).length;
  linkInput.readOnly = state.link.adding;
  const menu = followingSources();
  const toolbar = h(
    'div',
    { class: 'toolbar' },
    showSwitch(),
    menu.length > 1
      ? h('select', { 'aria-label': 'Source', onchange: (e) => { state.source = Number(e.target.value); state.selected = 0; render(); } },
          h('option', { value: '0' }, 'All sources'),
          menu.map((s) => h('option', { value: String(s.id), selected: s.id === state.source }, s.title)))
      : null,
    h('form', { class: 'add-link', onsubmit: (e) => { e.preventDefault(); addLink(linkInput.value); } },
      linkInput,
      h('button', { type: 'submit', disabled: state.link.adding }, state.link.adding ? 'Adding…' : 'Add')),
    h('span', { class: 'grow' }),
    h('button', { onclick: markAllRead, disabled: !unreadHere }, 'Mark all read'),
  );
  const { adding, error, note } = state.link;
  const linkLine = adding ? h('p', { class: 'link-line muted', role: 'status' }, 'Adding… Feed fetches the article, or the video and its transcript; Claude summarizes it next.')
    : error ? h('p', { class: 'link-line bad', role: 'alert' }, error)
    : note ? h('p', { class: 'link-line muted' }, note)
    : null;

  let body;
  if (!feedSources().length && !state.items.length) {
    body = h('div', { class: 'empty' },
      h('p', {}, 'Nothing here yet.'),
      h('p', { class: 'muted' }, 'Add a link above (a), or a YouTube channel, a Substack or any site with an RSS feed in ', h('a', { href: '#', onclick: (e) => { e.preventDefault(); show('settings'); } }, 'Settings'), ' (Ctrl+2).'));
  } else if (!items.length) {
    body = h('div', { class: 'empty' }, h('p', {}, state.show === 'unread' ? 'Nothing unread.' : 'No items yet.'),
      h('p', { class: 'muted' }, state.syncing || state.serverSyncing ? 'Syncing…' : 'Press r to sync.'));
  } else {
    body = h('ul', { class: 'items' }, items.flatMap((item, index) => [
      feedRow(item, index),
      state.noting === item.id ? h('li', { class: 'note-row' }, noteForm(item)) : null,
    ]));
  }
  main.replaceChildren(...[feedTabs(), toolbar, linkLine, body, h('p', { class: 'hint' }, HINT)].filter(Boolean));
  main.querySelector('.items .selected')?.scrollIntoView({ block: 'nearest' });
}

// Discover: today's list, the best nine by score and a wildcard, each with
// Claude's reason. It ends there; tomorrow brings a new one.
function renderDiscover() {
  const discover = state.discover;
  const items = visible();
  state.selected = Math.max(0, Math.min(state.selected, items.length - 1));
  const settings = (text) => h('a', { href: '#', onclick: (e) => { e.preventDefault(); show('settings'); main.querySelector('#discover-settings')?.scrollIntoView(); } }, text);
  // Today's list shows once it is made, also when the profile (or a source)
  // is gone since; what to set up shows only without one.
  let body;
  if (items.length) {
    body = h('ul', { class: 'items picks' }, items.flatMap((item, index) => [
      pickRow(item, index),
      state.noting === item.id ? h('li', { class: 'note-row' }, noteForm(item)) : null,
    ]));
  } else if (discover.picks.length) {
    body = h('div', { class: 'empty' }, h('p', {}, 'All of today’s picks are read.'), h('p', { class: 'muted' }, 'A new list comes tomorrow.'));
  } else if (!discover.sources) {
    body = h('div', { class: 'empty' },
      h('p', {}, 'No Discover sources yet.'),
      h('p', { class: 'muted' }, 'Discover shows the ten best items a day from a larger pool of sources. Add them in ',
        settings('Settings'), ' with Discover picked, or move a source there.'));
  } else if (!discover.profile) {
    body = h('div', { class: 'empty' },
      h('p', {}, 'Discover ranks items against an interest profile, and there is none yet.'),
      h('p', { class: 'muted' }, discover.suggestion ? 'A draft is waiting in ' : 'Write one, or let Claude draft it from the knowledge repo, in ',
        settings('Settings › Discover'), discover.suggestion ? ': accept it, or change it after.' : '.'));
  } else {
    // While Claude scores, the server makes the list once scoring is over
    // (preparing), so it leaves out none of the items scored.
    const { waiting, claude, preparing } = discover;
    body = h('div', { class: 'empty' },
      h('p', {}, waiting ? `Claude scores ${waiting} new ${waiting === 1 ? 'item' : 'items'} first.` : preparing ? 'Today’s list is being made.' : 'Nothing to pick today yet.'),
      h('p', { class: 'muted' }, !claude ? NO_CLAUDE_DISCOVER
        : preparing ? 'It is made as soon as Claude has scored the new items.'
        : waiting ? 'The list is made once they are scored, after the next sync (r).'
        : 'New items come with each sync; the list is made after the first sync that brings some.'));
  }
  // Mark all read marks the rows shown, so it is on only with some unread.
  const toolbar = h('div', { class: 'toolbar' },
    showSwitch(),
    h('span', { class: 'muted small discover-day' }, discoverLine()),
    h('span', { class: 'grow' }),
    h('button', { onclick: markAllRead, disabled: !unreadIn(items) }, 'Mark all read'));
  const end = items.length ? h('p', { class: 'list-end muted' }, 'That is today’s list. A new one comes tomorrow.') : null;
  main.replaceChildren(...[feedTabs(), toolbar, discover.error ? h('p', { class: 'link-line bad' }, discover.error) : null,
    body, end, h('p', { class: 'hint' }, HINT)].filter(Boolean));
  main.querySelector('.items .selected')?.scrollIntoView({ block: 'nearest' });
}

// "Wednesday, 9 December · 10 picks · Claude scores 4 new items"
function discoverLine() {
  const { day, picks, waiting, working } = state.discover;
  const date = day ? new Date(`${day}T12:00:00`).toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' }) : '';
  const scoring = working === 'scoring' ? `Claude scores ${waiting} new ${waiting === 1 ? 'item' : 'items'}` : '';
  return [date, picks.length ? `${picks.length} ${picks.length === 1 ? 'pick' : 'picks'}` : '', scoring].filter(Boolean).join(' · ');
}

const NO_CLAUDE_DISCOVER = 'Discover needs Claude Code on the server, which Feed did not find. Install it there and log in by running claude once.';

// ▶ a video, ♪ a podcast episode, ¶ an article.
function kindIcon(item) {
  const [mark, name] = item.kind === 'video' ? ['▶', 'video'] : item.kind === 'podcast' ? ['♪', 'podcast'] : ['¶', ''];
  return h('span', { class: name ? `kind ${name}` : 'kind', 'aria-label': item.kind }, mark);
}

// A video or an episode waiting for its summary: being summarized, or an
// episode being transcribed (or waiting for that).
function summaryFlag(item) {
  if (item.summary_state !== 'waiting' || !state.summaries.claude) return null;
  if (item.kind === 'podcast' && !item.transcribed) return state.transcripts.whisper ? h('span', { class: 'flag' }, 'transcribing') : null;
  return h('span', { class: 'flag' }, 'summarizing');
}

// "Some Podcast · 12 Dec · 58 min"
function rowMeta(item, at) {
  return [sourceName(item), when(at), item.kind === 'podcast' && item.duration ? `${Math.max(1, Math.round(item.duration / 60))} min` : null].filter(Boolean).join(' · ');
}

function pickRow(item, index) {
  const flag = summaryFlag(item);
  return h(
    'li',
    {
      class: ['item', 'pick', item.read_at ? 'read' : '', index === state.selected ? 'selected' : ''].join(' ').trim(),
      onclick: () => { state.selected = index; openItem(item); },
    },
    h('span', { class: 'rank', 'aria-label': `Number ${item.rank}` }, String(item.rank)),
    kindIcon(item),
    h('span', { class: 'title' }, item.title),
    item.wildcard ? h('span', { class: 'flag wild', title: 'From a source not among the nine and outside the profile (or else among its lowest scores), so Discover does not narrow down to it' }, 'Wildcard') : null,
    flag,
    h('span', { class: 'meta' }, rowMeta(item, item.published || item.added_at)),
    reactionButtons(item),
    h('span', { class: 'reason' },
      h('span', { class: 'score', title: 'How well it fits the profile, 0 to 100 (Claude)' }, String(item.score)), ' ', item.reason),
  );
}

function feedRow(item, index) {
  // A link added by hand shows when it was added, as it is sorted by that.
  const added = sourceOf(item)?.kind === 'added';
  const flag = item.kind === 'article' && item.state === 'failed' ? h('span', { class: 'flag bad', title: item.error || '' }, 'not saved')
    : item.kind === 'article' && item.state !== 'ready' ? h('span', { class: 'flag' }, 'saving')
    : summaryFlag(item);
  return h(
    'li',
    {
      class: ['item', item.read_at ? 'read' : '', index === state.selected ? 'selected' : ''].join(' ').trim(),
      onclick: () => { state.selected = index; openItem(item); },
    },
    kindIcon(item),
    h('span', { class: 'title' }, item.title),
    flag,
    h('span', { class: 'meta' }, rowMeta(item, added ? item.added_at : item.published || item.added_at)),
    reactionButtons(item),
  );
}

// 👍, 👎 and Save, or where the item was saved.
function reactionButtons(item) {
  const press = (fn) => (event) => {
    event.stopPropagation(); // not a click on the row
    fn();
  };
  const reactButton = (reaction, emoji, label, key) => h('button', {
    type: 'button',
    class: item.reaction === reaction ? 'react on' : 'react',
    title: `${label} (${key})`,
    'aria-label': label,
    'aria-pressed': item.reaction === reaction ? 'true' : 'false',
    onclick: press(() => react(item, reaction)),
  }, emoji);
  return h('span', { class: 'reactions' },
    reactButton('like', '👍', 'More like this', '+'),
    reactButton('dislike', '👎', 'Less like this', '-'),
    saveState(item, press));
}

function saveState(item, press) {
  switch (item.save_state) {
    case 'saved':
      return h('span', { class: 'saved', title: item.save_path ? `In knowledge: ${item.save_path}` : 'In knowledge' }, `Saved · ${item.save_topic || ''}`);
    case 'waiting':
    case 'saving':
      return h('span', { class: 'saving', title: savingText(item) }, 'Saving…');
    case 'failed':
      return h('button', { type: 'button', class: 'save bad', title: failedText(item), onclick: press(() => askNote(item)) }, 'Save failed');
    default:
      return h('button', { type: 'button', class: 'save', title: 'Save to knowledge (b)', onclick: press(() => askNote(item)) }, 'Save');
  }
}

function savingText(item) {
  if (item.save_state === 'saving' || state.saves.working === item.id) return 'Saving to knowledge: Claude picks the topic and tags, then Feed commits and pushes the file.';
  if (!state.summaries.claude) return NO_CLAUDE_SAVE;
  if (item.kind === 'podcast' && !item.transcript && !item.transcribed) return 'Saving to knowledge once the episode is transcribed and summarized.';
  if (isMedia(item) && item.summary_state === 'waiting') return `Saving to knowledge once Claude has summarized the ${what(item)}.`;
  if (isMedia(item) && !item.summary_state) return `Saving to knowledge once the ${what(item)} has its transcript and summary.`;
  if (item.kind === 'article' && item.state !== 'ready') return 'Saving to knowledge once the article is saved here.';
  return 'Saving to knowledge after the items before it.';
}

function failedText(item) {
  const next = item.save_attempts >= MAX_SAVE_ATTEMPTS ? 'Press Save to try again.' : 'Feed tries again after the next sync; press Save to try now.';
  return `Saving to knowledge failed: ${item.save_error || 'unknown error'}. ${next}`;
}

const MAX_SAVE_ATTEMPTS = 3; // as the server's MAX_ATTEMPTS
const NO_CLAUDE_SAVE = 'Saving needs Claude Code on the server, which Feed did not find. Install it there and log in by running claude once.';

// The note written when saving: why it matters. Empty is fine.
function noteForm(item) {
  const input = h('input', {
    type: 'text', name: 'note', placeholder: 'Why it matters (optional)', 'aria-label': 'Note', maxlength: '500', autocomplete: 'off',
    onkeydown: (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        cancelNote();
      }
    },
  });
  return h('form', {
    class: 'note-form',
    onclick: (event) => event.stopPropagation(),
    onsubmit: (event) => {
      event.preventDefault();
      saveItem(item, input.value.trim());
    },
  },
    input,
    h('button', { type: 'submit' }, 'Save'),
    h('button', { type: 'button', onclick: cancelNote }, 'Cancel'),
    h('span', { class: 'muted small' }, 'Enter saves · Esc cancels'));
}

function renderReader() {
  const item = state.reader;
  const bar = h('div', { class: 'toolbar reader-bar' },
    h('button', { onclick: () => show('feed'), title: 'Esc' }, '← Feed'),
    h('span', { class: 'grow' }),
    reactionButtons(item),
    h('button', { onclick: () => setRead(item, !item.read_at), title: 'm' }, item.read_at ? 'Mark unread' : 'Mark read'),
    link(item.url, { class: 'button', title: 'o' }, item.kind === 'video' ? 'Watch on YouTube' : item.kind === 'podcast' ? 'Episode page' : 'Open original'),
  );
  const note = state.noting === item.id ? h('div', { class: 'reader-note' }, noteForm(item)) : null;
  if (isMedia(item)) {
    const article = videoReader(item);
    article.querySelector('.meta')?.after(...[discoverNote(item), saveLine(item)].filter(Boolean));
    main.replaceChildren(...[bar, note, article].filter(Boolean));
    return;
  }
  const words = item.content ? item.content.replace(/<[^>]+>/g, ' ').split(/\s+/).filter(Boolean).length : 0;
  const meta = [sourceName(item), when(item.published || item.added_at, true), words ? `${Math.max(1, Math.round(words / 230))} min read` : null].filter(Boolean).join(' · ');
  const article = h('article', { class: 'reader' },
    h('h1', {}, item.title),
    h('p', { class: 'meta' }, meta),
    removedLine(item.removed),
    discoverNote(item),
    saveLine(item),
    articleSummary(item));
  if (item.state === 'ready') {
    const content = h('div', { class: 'content' });
    content.innerHTML = item.content; // cleaned by clean.mjs on the server; images are local copies
    prepareLinks(content, state.openInApps);
    article.append(content);
  } else if (item.state === 'failed') {
    article.append(h('p', { class: 'notice bad' }, `This article could not be saved: ${item.error || 'unknown error'}.`));
  } else {
    article.append(h('p', { class: 'notice' }, 'This article is saved during the next sync (r).'));
  }
  main.replaceChildren(...[bar, note, article].filter(Boolean));
}

// A Discover item: its place in today's list, its score and Claude's reason.
function discoverNote(item) {
  if (item.tier !== 'discover' || item.score == null) return null;
  const pick = state.discover.picks.find((i) => i.id === item.id);
  const where = pick ? `Discover #${pick.rank}${pick.wildcard ? ', the wildcard' : ''}` : 'Discover';
  return h('p', { class: 'discover-note' }, `${where} · ${item.score}: ${item.reason ?? ''}`);
}

// Where the item was saved in knowledge, or why not yet.
function saveLine(item) {
  if (item.save_state === 'saved') {
    return h('p', { class: 'save-line' }, `Saved to knowledge: ${item.save_path || item.save_topic}`,
      item.save_note ? h('span', { class: 'muted' }, ` · “${item.save_note}”`) : null);
  }
  if (item.save_state === 'failed') return h('p', { class: 'save-line bad' }, failedText(item));
  if (item.save_state) return h('p', { class: 'save-line muted' }, savingText(item));
  return null;
}

// An article's summary: asked for when it was added as a link, or made to
// save it. null for an article without one.
function articleSummary(item) {
  if (!item.summary && !item.summary_state) return null;
  const section = h('section', { class: 'summary' },
    h('div', { class: 'section-head' }, h('h2', {}, 'Summary'), item.summary && item.summary_template ? h('span', { class: 'about' }, item.summary_template) : null),
    summaryNotice(item, 'article'));
  if (item.summary) section.append(h('div', { class: 'content' }, markdownNodes(parseMarkdown(item.summary), item)));
  return section;
}

// Where a summary waiting or failed is; null for any other.
function summaryNotice(item, what) {
  if (item.kind === 'podcast' && !item.transcript) return transcriptNotice(item);
  const { claude, running, working } = state.summaries;
  if (item.summary_state === 'waiting') {
    if (!claude) return h('p', { class: 'notice' }, NO_CLAUDE);
    if (working === item.id) return h('p', { class: 'notice' }, item.summary ? `Claude is summarizing the ${what} again…` : `Claude is summarizing the ${what}…`);
    if (item.summary_error) return h('p', { class: 'notice bad' }, `The last try failed: ${item.summary_error}. Feed tries again after the next sync.`);
    return h('p', { class: 'notice' }, running ? `Claude summarizes the ${what} after the ones before it.` : `Claude summarizes the ${what} after the next sync.`);
  }
  if (item.summary_state === 'failed') return h('p', { class: 'notice bad' }, `The summary failed: ${item.summary_error || 'unknown error'}.`);
  return null;
}

// Where an episode's transcript is, when it has none: Whisper makes it
// on the server, as its summary needs it.
function transcriptNotice(item) {
  const { whisper, running, working, progress, model } = state.transcripts;
  const notice = (text, bad = false) => h('p', { class: bad ? 'notice bad' : 'notice' }, text);
  if (item.summary_state === 'failed') {
    return notice(`The episode could not be transcribed: ${item.transcribe_error || 'unknown error'}. Summarize tries again.`, true);
  }
  if (item.summary_state !== 'waiting') return null;
  if (!whisper) return notice(NO_UV);
  if (working === item.id) {
    return notice(`Whisper (${model}) is transcribing the episode on the server${progress ? `: ${Math.round(progress * 100)}%` : '…'} Claude summarizes it next.`);
  }
  if (item.transcribe_error) return notice(`The last try failed: ${item.transcribe_error}. Feed tries again after the next sync.`, true);
  return notice(running ? 'Whisper transcribes the episode after the ones before it; Claude then summarizes it.'
    : 'Whisper transcribes the episode after the next sync (r); Claude then summarizes it.');
}

const NO_UV = 'Transcripts of podcasts need uv on the server, which Feed did not find. Install it there (curl -LsSf https://astral.sh/uv/install.sh | sh).';

// "video" or "episode", as the reader speaks of the item.
const what = (item) => (item.kind === 'podcast' ? 'episode' : 'video');

// The open episode's player, kept across renders (so it plays on while the
// reader shows what comes in) until another episode opens. It loads the
// audio from the podcast's host only once Play is pressed.
let player = null; // {id, el}

function audioPlayer(item) {
  if (player?.id !== item.id) {
    player?.el.pause();
    player = { id: item.id, el: h('audio', { class: 'player', controls: true, preload: 'none', src: item.audio_url, 'aria-label': 'Play the episode' }) };
  }
  return player.el;
}

// Plays the open episode from a moment.
function playFrom(item, seconds) {
  const el = audioPlayer(item);
  el.currentTime = seconds;
  el.play().catch((error) => toast(`The episode can't be played here: ${error.message}`, 6000));
}

// A video or an episode: its summary, then its transcript; an episode with
// its player and show notes above.
function videoReader(item) {
  const transcript = item.transcript;
  const podcast = item.kind === 'podcast';
  const length = podcast && item.duration ? item.duration : transcript ? transcript.paragraphs.at(-1)[0] : 0;
  const meta = [sourceName(item), when(item.published || item.added_at, true), length ? `${Math.max(1, Math.round(length / 60))} min ${podcast ? 'episode' : 'video'}` : null];
  const article = h('article', { class: podcast ? 'reader video podcast' : 'reader video' },
    h('h1', {}, item.title),
    h('p', { class: 'meta' }, meta.filter(Boolean).join(' · ')));
  if (podcast) {
    article.append(audioPlayer(item));
    if (item.notes) article.append(h('details', { class: 'show-notes' }, h('summary', {}, 'Show notes'), h('p', {}, item.notes)));
  }
  if (!transcript && podcast) {
    article.append(summarySection(item));
    return article;
  }
  if (!transcript) {
    // A try that did not count (YouTube refusing this network) starts no two days.
    const again = item.first_failed ? 'Feed tries again during the next syncs, for two days.' : 'Feed tries again at each sync until YouTube answers.';
    article.append(h('p', { class: 'notice' }, item.transcript_error
      ? `No transcript: ${item.transcript_error}. ${again}`
      : 'The transcript is fetched during the next sync (r).'));
    return article;
  }
  const about = transcript.from === 'whisper' ? `Whisper${transcript.language ? `, ${transcript.language}` : ''}`
    : transcript.from === 'podcast' ? 'The podcast’s transcript'
    : (transcript.auto ? 'Auto-generated captions' : 'Captions') + (transcript.language ? `, ${transcript.language}` : '');
  article.append(
    summarySection(item),
    h('section', { class: 'transcript' },
      h('div', { class: 'section-head' }, h('h2', {}, 'Transcript'), h('span', { class: 'about' }, about)),
      h('div', { class: 'content' }, transcript.paragraphs.map(([start, text]) => h('p', {}, timeLink(item, start, clock(start)), ' ', text)))),
  );
  return article;
}

function summarySection(item) {
  const { claude } = state.summaries;
  const head = h('div', { class: 'section-head' }, h('h2', {}, 'Summary'),
    item.summary_template && item.summary ? h('span', { class: 'about' }, item.summary_template) : null);
  if (claude && state.templates.length) {
    const picked = state.pickedTemplate ?? state.summaries.template;
    head.append(
      h('span', { class: 'grow' }),
      h('select', { 'aria-label': 'Template', onchange: (e) => { state.pickedTemplate = Number(e.target.value); } },
        state.templates.map((t) => h('option', { value: String(t.id), selected: t.id === picked }, t.name))),
      h('button', { onclick: () => summarize(item), disabled: !canSummarize(item), title: 's' }, item.summary ? 'Summarize again' : 'Summarize'),
    );
  }
  const section = h('section', { class: 'summary' }, head);
  const notice = summaryNotice(item, what(item));
  if (notice) {
    section.append(notice);
  } else if (!item.summary) {
    section.append(h('p', { class: 'notice' }, !claude ? NO_CLAUDE
      : !state.templates.length ? `Add a template in Settings to summarize ${what(item)}s.`
      : item.kind === 'podcast' && !item.transcript && !state.transcripts.whisper ? NO_UV
      : `Only new ${what(item)}s in Following are summarized by themselves; this one is older, read or in Discover. Summarize it with the template picked above${item.kind === 'podcast' && !item.transcript ? ': Whisper transcribes it first, on the server' : ''}.`));
  }
  if (item.summary) {
    section.append(h('div', { class: 'content' }, markdownNodes(parseMarkdown(item.summary), item)));
  }
  return section;
}

const NO_CLAUDE = 'Summaries need Claude Code on the server, which Feed did not find. Install it there and log in by running claude once.';

// A summary's Markdown, built from text nodes (markdown.mjs).
function markdownNodes(blocks, item) {
  return blocks.map((block) => {
    if (block.type === 'h') return h('h3', {}, inlineNodes(block.inline, item));
    if (block.type === 'hr') return h('hr');
    if (block.type === 'ul' || block.type === 'ol') {
      return h(block.type, {}, block.items.map((li) => h('li', {}, inlineNodes(li.inline, item), markdownNodes(li.children, item))));
    }
    return h('p', {}, inlineNodes(block.inline, item));
  });
}

function inlineNodes(parts, item) {
  return parts.map((part) => part.type === 'text' ? part.text
    : part.type === 'strong' ? h('strong', {}, inlineNodes(part.children, item))
    : part.type === 'em' ? h('em', {}, inlineNodes(part.children, item))
    : part.type === 'code' ? h('code', {}, part.text)
    : isMedia(item) ? timeLink(item, part.seconds, part.text)
    : part.text);
}

// A moment in the video or the episode, which plays it from there: a video
// on YouTube, an episode in the reader's player.
function timeLink(item, seconds, text) {
  if (item.kind === 'podcast') {
    return h('a', { href: '#', class: 'time', title: `Play from ${clock(seconds)}`, onclick: (event) => { event.preventDefault(); playFrom(item, seconds); } }, text);
  }
  return link(atTime(item.url, seconds), { class: 'time', title: `Watch from ${clock(seconds)}` }, text);
}

const REMOVED_NAMES = {
  ads: ['ad', 'ads'],
  promos: ['promotion', 'promotions'],
  polls: ['poll', 'polls'],
  embeds: ['embed', 'embeds'],
  'header image': ['header image', 'header images'],
};

function removedLine(removed) {
  const parts = Object.entries(removed || {}).filter(([, n]) => n > 0)
    .map(([what, n]) => { const [one, many] = REMOVED_NAMES[what] || [what, what]; return n === 1 && what === 'header image' ? one : `${n} ${n === 1 ? one : many}`; });
  return parts.length ? h('p', { class: 'removed' }, `Removed: ${parts.join(', ')}`) : null;
}

function renderSettings() {
  const input = h('input', { type: 'text', name: 'url', placeholder: 'https://… a YouTube channel, a podcast, a Substack or a site with an RSS feed', 'aria-label': 'Address', disabled: state.adding, autocomplete: 'off', spellcheck: 'false' });
  const form = h('form', { class: 'add', onsubmit: async (e) => {
    e.preventDefault();
    const value = input.value.trim();
    if (value && (await addSource(value))) input.value = '';
  } },
    input,
    tierSelect(state.addTier, (tier) => { state.addTier = tier; }, state.adding),
    h('button', { type: 'submit', disabled: state.adding }, state.adding ? 'Adding…' : 'Add'));

  // Following first, then Discover; Added, the built-in source of links
  // added by hand, ends Following: it is not synced and cannot be removed.
  const row = (s) => h('li', {},
    h('div', { class: 'grow' },
      h('div', { class: 'name' }, s.title),
      h('div', { class: s.error ? 'meta bad' : 'meta' },
        s.kind === 'added' ? 'Built in: the links added in the Feed (a) or shared from a phone · not synced'
          : [s.kind === 'youtube' ? 'YouTube' : s.site, KIND_NAMES[s.kind],
            s.error ? `failed: ${s.error}` : s.synced_at ? `synced ${when(s.synced_at, true)}` : 'not synced yet'].join(' · '))),
    s.kind === 'added' ? null : tierSelect(s.tier, (tier) => setTier(s, tier)),
    h('label', { class: 'toggle auto-save', title: 'Save each new item of this source to knowledge' },
      h('input', { type: 'checkbox', checked: s.auto_save, onchange: (e) => setAutoSave(s, e.target.checked) }),
      h('span', {}, 'Auto-save')),
    s.kind === 'added' ? null : h('button', { onclick: () => removeSource(s) }, 'Remove'));
  const following = state.sources.filter((s) => s.tier !== 'discover');
  const discovering = state.sources.filter((s) => s.tier === 'discover');
  const sources = h('div', {},
    h('h3', {}, 'Following', h('span', { class: 'muted' }, ' · every item, newest first')),
    h('ul', { class: 'sources' }, following.map(row)),
    h('h3', {}, 'Discover', h('span', { class: 'muted' }, ' · the best ten a day, with Claude’s reasons')),
    discovering.length ? h('ul', { class: 'sources' }, discovering.map(row)) : h('p', { class: 'muted small' }, 'None yet: pick Discover when adding a source, or move one here with its menu.'));

  const every = state.syncMinutes ? `every ${state.syncMinutes === 60 ? 'hour' : `${state.syncMinutes} minutes`}` : 'only when it starts';
  main.replaceChildren(h('div', { class: 'settings' },
    h('h2', {}, 'Sources'),
    sources,
    form,
    h('p', { class: 'muted small' }, `A new source starts with its three newest items. The server syncs ${every} and when Sync is pressed. Articles are saved with their images and read here, without ads; videos and podcast episodes open here with their transcript and summary. A podcast is added by its RSS address, its page on Apple Podcasts, or its website. A single link goes in the Add link field of the Feed instead, and is listed under Added. Auto-save saves each new item of the source to knowledge, once it has its summary; the items there before are not saved.`),
    h('h2', { id: 'discover-heading' }, 'Discover'),
    h('div', { id: 'discover-settings' }, discoverSettings()),
    h('h2', {}, 'Summaries'),
    summarySettings(),
    h('h2', {}, 'Knowledge'),
    knowledgeSettings(),
    h('h2', { id: 'reader-style' }, 'Reader'),
    h('div', { class: 'choices reader-styles', role: 'radiogroup', 'aria-labelledby': 'reader-style' },
      READER_STYLES.map(([value, name, about]) => h('label', {},
        h('input', { type: 'radio', name: 'reader-style', value, checked: value === state.readerStyle, onchange: () => setReaderStyle(value) }),
        h('span', { class: `name ${value}` }, name),
        h('span', { class: 'meta' }, about)))),
    h('h2', {}, 'Links'),
    h('label', { class: 'toggle' },
      h('input', { type: 'checkbox', checked: state.openInApps, onchange: (e) => setOpenInApps(e.target.checked) }),
      h('span', {}, 'Open videos and X links in Omarchy apps on this device')),
    h('p', { class: 'muted small' }, 'On an Omarchy laptop set up with laptop/install, videos then play in the YouTube app and links to X open in the X app, in place of what the app showed. Other links, and all links with this off, open in a new browser tab. This is kept in this browser only.'),
    h('h2', {}, 'Update'),
    h('div', { id: 'update-settings' }, updateSettings()),
    h('h2', {}, 'Data'),
    h('p', {}, 'Saved on the server in ', h('code', {}, state.dataDir), `. Read items are deleted ${state.keepReadDays} days after they were marked read; Discover items not opened, reacted to or saved, ${state.discover.keepDays} days after they came.`),
    h('h2', {}, 'Keys'),
    h('table', { class: 'keys' }, KEYS.map(([key, what]) => h('tr', {}, h('td', {}, h('kbd', {}, key)), h('td', {}, what)))),
  ));
  if (!feedSources().length && !state.adding) input.focus();
}

// Settings > Update: the version that runs, what is new on main, and the
// Update button, which runs deploy/deploy on the server.
function updateSettings() {
  const u = state.update;
  const run = u.running;
  const busy = Boolean(state.updateWait) || u.updating;
  const n = u.behind ?? 0;
  const checked = u.checkedAt ? `, checked ${new Date(u.checkedAt * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : '';
  const line = !u.enabled ? null
    : busy ? h('p', {}, state.updateWait || 'Updating…', h('span', { class: 'muted' }, ' Feed restarts; this page reloads by itself once the new version runs.'))
    : u.checking ? h('p', { class: 'muted' }, 'Looking for changes on main…')
    : u.behind === 0 ? h('p', {}, `Up to date with main${checked}.`)
    : n > 0 ? h('div', {},
      h('p', {}, `${n} new ${n === 1 ? 'change' : 'changes'} on main${checked}:`),
      h('ul', { class: 'changes' }, u.changes.map((c) => h('li', {}, h('code', {}, c.short), ' ', c.subject))),
      n > u.changes.length ? h('p', { class: 'muted small' }, `and ${n - u.changes.length} more`) : null)
    : null;
  return h('div', { class: 'update' },
    h('p', {}, run ? ['Running ', h('code', {}, run.short), ` · ${run.subject}`, h('span', { class: 'muted' }, ` · ${when(run.at, true)}`)] : 'Feed does not run from a git checkout here; its version is unknown.'),
    line,
    u.enabled && u.blocked && !busy ? h('p', { class: 'small bad' }, u.blocked) : null,
    u.error && !busy ? h('p', { class: 'small bad' }, u.error) : null,
    u.output && !busy ? h('details', { class: 'output' }, h('summary', { class: 'small' }, 'Its output'), h('pre', {}, u.output)) : null,
    u.enabled ? h('div', { class: 'row' },
      n > 0 && !u.blocked ? h('button', { class: 'primary', disabled: busy || u.checking, onclick: runUpdate }, busy ? 'Updating…' : 'Update') : null,
      h('button', { disabled: busy || u.checking, onclick: checkUpdate }, u.checking ? 'Checking…' : 'Check again'))
      : h('p', { class: 'muted small' }, 'The Update button is on only on the server run as its service (FEED_UPDATES=1). Here, update by hand: deploy/deploy.'),
    u.enabled ? h('p', { class: 'muted small' }, 'Update runs deploy/deploy on the server: it pulls main, installs the packages and restarts Feed, which takes a few seconds.') : null,
  );
}

function renderUpdateSettings() {
  $('update-settings')?.replaceChildren(updateSettings());
}

// Settings opened: the version that runs, and whether main has something
// new, looked up each time (a git fetch, a second or so), so a change just
// merged shows. An update already running (pressed on another device, or
// before a reload) is waited for.
async function loadUpdate() {
  try {
    state.update = await api('GET', '/api/update');
  } catch {
    return; // api() says so
  }
  renderUpdateSettings();
  if (state.update.updating) return void waitForUpdate(state.update.running?.sha);
  if (state.update.enabled) await checkUpdate();
}

async function checkUpdate() {
  if (state.update.checking) return;
  state.update = { ...state.update, checking: true };
  renderUpdateSettings();
  try {
    state.update = await api('POST', '/api/update/check');
  } catch (error) {
    state.update = { ...state.update, checking: false, error: error.message };
  }
  renderUpdateSettings();
}

// Update pressed: the server checks main once more, then runs the update.
async function runUpdate() {
  if (state.updateWait) return;
  const from = state.update.running?.sha;
  state.updateWait = 'Updating…';
  renderUpdateSettings();
  let started;
  try {
    started = await api('POST', '/api/update');
  } catch (error) {
    state.updateWait = '';
    try {
      state.update = await api('GET', '/api/update');
    } catch {
      // what it had
    }
    state.update.error = error.message;
    renderUpdateSettings();
    return;
  }
  state.update = started;
  await waitForUpdate(from);
}

// Asks for the version every 2 s until a new one answers, then reloads the
// page, which the new server serves; or shows why the update failed. While
// Feed restarts, it does not answer.
let waitingForUpdate = false;
async function waitForUpdate(from) {
  if (waitingForUpdate) return;
  waitingForUpdate = true;
  state.updateWait = 'Updating…';
  renderUpdateSettings();
  try {
    const end = Date.now() + 10 * 60 * 1000;
    while (Date.now() < end) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      let now;
      try {
        const response = await fetch('/api/update', { signal: AbortSignal.timeout(5000) });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        now = await response.json();
      } catch {
        state.updateWait = 'Restarting…';
        renderUpdateSettings();
        continue;
      }
      if (now.running?.sha && now.running.sha !== from) {
        try {
          sessionStorage.setItem('feed.updated', now.running.short);
        } catch {
          // no toast after the reload
        }
        location.reload();
        return;
      }
      if (!now.updating) {
        state.update = now;
        state.updateWait = '';
        renderUpdateSettings();
        return;
      }
    }
    state.update.error = 'Feed did not come back with the new version within 10 minutes; its log: journalctl --user -u feed';
  } finally {
    waitingForUpdate = false;
  }
  state.updateWait = '';
  renderUpdateSettings();
}

// A source's tier: Following or Discover.
function tierSelect(value, onchange, disabled = false) {
  return h('select', { class: 'tier', 'aria-label': 'Tier', title: 'Following shows every item; Discover the best ten a day', disabled, onchange: (e) => onchange(e.target.value) },
    h('option', { value: 'following', selected: value === 'following' }, 'Following'),
    h('option', { value: 'discover', selected: value === 'discover' }, 'Discover'));
}

// Settings > Discover, shown again by itself when a draft or a suggestion
// comes back, keeping what is typed in the profile and where.
function renderDiscoverSettings() {
  const holder = $('discover-settings');
  if (!holder) return;
  const typing = document.activeElement?.closest?.('#discover-settings textarea') ? [document.activeElement.selectionStart, document.activeElement.selectionEnd] : null;
  holder.replaceChildren(discoverSettings());
  if (typing) {
    const area = holder.querySelector('textarea');
    area.focus({ preventScroll: true });
    area.setSelectionRange(...typing);
  }
}

// Settings > Discover: the interest profile Claude ranks Discover items
// against, Draft, and Claude's suggestion waiting to be accepted.
function discoverSettings() {
  const { claude, drafting, error, profile, suggestion, scoreModel, profileModel, keepDays } = state.discover;
  const text = state.profileEdit ?? profile?.text ?? '';
  const area = h('textarea', {
    rows: '12', class: 'profile', 'aria-label': 'Interest profile', spellcheck: 'true',
    placeholder: '## More of\n- …\n\n## Less of\n- …',
    oninput: (e) => {
      state.profileEdit = e.target.value;
      save.disabled = state.profileEdit === (profile?.text ?? '');
    },
  }, text);
  const save = h('button', { type: 'submit', disabled: state.profileEdit === null || state.profileEdit === (profile?.text ?? '') }, 'Save');
  const form = h('form', { class: 'profile-editor', onsubmit: (e) => { e.preventDefault(); saveProfile(); } },
    area,
    h('div', { class: 'row' },
      save,
      h('button', { type: 'button', onclick: draftProfile, disabled: drafting || !claude, title: `Claude (${profileModel}) drafts a profile; it comes back here to accept` }, drafting ? 'Drafting…' : 'Draft profile'),
      h('span', { class: 'muted small' }, profile ? `Saved ${when(profile.updated_at, true)}` : 'No profile yet: Discover scores nothing')));
  return h('div', {},
    h('p', { class: 'muted small' }, `Discover shows the ten best items a day from the Discover sources: the nine Claude (${scoreModel}) scores highest against this profile, each with its reason, and a wildcard from another source, outside the profile, so the list does not narrow down (none when no other source has one). Items not opened, reacted to or saved are deleted ${keepDays} days after they came. Discover items are summarized only when opened or saved.`),
    suggestion ? suggestionBox(suggestion, profile) : null,
    drafting ? h('p', { class: 'small notice' }, `Claude (${profileModel}) drafts a profile from the knowledge repo, the names of the Following sources and the reactions. It comes back here as a suggestion, in a minute or two.`) : null,
    !claude ? h('p', { class: 'small bad' }, NO_CLAUDE_DISCOVER) : null,
    error ? h('p', { class: 'small bad' }, error) : null,
    form,
    h('p', { class: 'muted small' }, `What Discover sends to Anthropic, through Claude Code on the server's subscription (it counts toward its limits): to score, the profile and each new item's title, source, date and first 1,500 characters; for Draft, the titles, topics and tags of the newest 200 files in the knowledge repo, the names of the Following sources, and the titles of the items reacted to; after every 10 new reactions (once a day at most), the profile and those reactions, with the start of each item's summary or text, for Claude (${profileModel}) to suggest a change. Notes stay here. Nothing changes the profile until it is accepted.`));
}

// A suggestion of Claude's for the profile: why, and what it changes, line
// by line, against the profile now; for profiles too long to compare, the
// whole new text.
function suggestionBox(suggestion, profile) {
  const now = profile?.text ?? '';
  // Made from another profile than this one (changed or removed since): the
  // revisions differ, also when there is none now.
  const stale = suggestion.base_revision !== state.discover.profileRevision;
  const diff = lineDiff(now, suggestion.text);
  const warning = !stale ? null
    : profile ? `The profile changed after this was suggested: accepting replaces those changes too${diff ? ', as marked below' : ''}.`
    : 'The profile was removed after this was suggested: accepting makes this the profile.';
  return h('div', { class: 'suggestion' },
    h('p', { class: 'head' },
      h('strong', {}, suggestion.kind === 'draft' ? 'Claude drafted a profile' : 'Claude suggests a change'),
      h('span', { class: 'muted' }, ` · ${when(suggestion.created_at, true)} · ${suggestion.reason}`)),
    warning ? h('p', { class: 'small bad' }, warning) : null,
    diff
      ? h('pre', { class: 'diff', 'aria-label': 'Changes to the profile' }, diff.map(([mark, line]) =>
        h('span', { class: mark === '+' ? 'added' : mark === '-' ? 'removed' : 'same' }, `${mark === '+' ? '+ ' : mark === '-' ? '− ' : '  '}${line}\n`)))
      : [h('p', { class: 'small muted' }, 'Too long to compare line by line: the whole profile suggested.'),
        h('pre', { class: 'diff', 'aria-label': 'The profile suggested' }, h('span', { class: 'same' }, suggestion.text))],
    h('div', { class: 'row' },
      h('button', { type: 'button', class: 'primary', onclick: () => decideSuggestion(suggestion, 'accept') }, 'Accept'),
      h('button', { type: 'button', onclick: () => decideSuggestion(suggestion, 'dismiss') }, 'Dismiss')));
}

// Settings > Summaries: the default template, the templates, and Whisper,
// which transcribes podcast episodes for their summaries.
function summarySettings() {
  const { claude, error, model } = state.summaries;
  const preset = state.summaries.template;
  const heard = state.transcripts;
  const defaultPicker = state.templates.length
    ? h('label', { class: 'default-template' },
        h('span', { class: 'name' }, 'Default template'),
        h('select', { 'aria-label': 'Default template', onchange: (e) => saveSettings({ summaryTemplate: Number(e.target.value) }) },
          state.templates.map((t) => h('option', { value: String(t.id), selected: t.id === preset }, t.name))),
        h('span', { class: 'muted small' }, 'New videos and episodes, links added and saved articles follow it; the reader can pick another for one item.'))
    : null;
  const templates = state.templates.length
    ? h('ul', { class: 'sources templates' }, state.templates.map((t) => h('li', {},
        h('div', { class: 'grow' },
          h('span', { class: 'name' }, t.name, t.id === preset ? h('span', { class: 'flag' }, 'Default') : null),
          h('span', { class: 'meta' }, t.prompt.split('\n')[0])),
        t.id === preset ? null : h('button', { onclick: () => saveSettings({ summaryTemplate: t.id }), title: 'New summaries follow this template' }, 'Make default'),
        h('button', { onclick: () => editTemplate({ ...t }) }, 'Edit'),
        h('button', { onclick: () => removeTemplate(t) }, 'Remove'))))
    : h('p', { class: 'muted' }, 'No templates. Add one to summarize videos and episodes.');
  return h('div', {},
    h('p', { class: claude ? 'small' : 'small bad' }, claude
      ? `Claude (${model}) summarizes each new video and podcast episode in Following by itself: those unread and added in the last week, through Claude Code on the server's Claude subscription. Feed sends it the transcript, the title and the channel or podcast, and the template. Discover items are summarized when opened; any video or episode can be summarized in the reader.`
      : NO_CLAUDE),
    error ? h('p', { class: 'small bad' }, `The last summary failed: ${error}`) : null,
    h('p', { class: heard.whisper ? 'muted small' : 'small bad' }, heard.whisper
      ? `A podcast episode without a transcript of its own is transcribed first on the server, by Whisper (${heard.model}), one at a time, at a low priority: it takes about a quarter of the episode's length. The audio is downloaded to the server for it and deleted after; it goes to no other service.`
      : NO_UV),
    heard.error ? h('p', { class: 'small bad' }, `The last transcription failed: ${heard.error}`) : null,
    defaultPicker,
    h('p', { class: 'small' }, 'Templates say what a summary is to say.'),
    templates,
    state.editing ? templateEditor() : h('button', { onclick: () => editTemplate({ id: null, name: '', prompt: '' }) }, 'New template'),
  );
}

// Settings > Knowledge: where Save puts items, and what Claude does for it.
function knowledgeSettings() {
  const { dir, remote, model, error } = state.saves;
  return h('div', {},
    h('p', {}, 'Save keeps an item in the knowledge repo', remote ? [' ', h('code', {}, remote)] : null, ', cloned on the server in ', h('code', {}, dir || '…'),
      ': one Markdown file with the summary, the text or transcript, and the note. It counts as 👍.'),
    h('p', { class: 'muted small' }, `To save it, Claude (${state.summaries.model || 'Opus'}) summarizes an article with the default template, or Feed waits for a video's summary, and Claude (${model || 'Haiku'}) picks the topic folder and tags from the title, source and summary. Saved items can't be taken out here yet.`),
    !remote ? h('p', { class: 'small' }, 'No repo to clone is set (FEED_KNOWLEDGE_REMOTE); saves go to the clone named above, if it is one.') : null,
    error ? h('p', { class: 'small bad' }, `The last save failed: ${error}`) : null,
  );
}

function editTemplate(template) {
  state.editing = template;
  render();
  main.querySelector(template.id ? '.template-editor textarea' : '.template-editor input')?.focus();
}

function templateEditor() {
  const editing = state.editing;
  const name = h('input', { type: 'text', value: editing.name, placeholder: 'Name', 'aria-label': 'Name', maxlength: '100', autocomplete: 'off', oninput: (e) => { editing.name = e.target.value; } });
  const prompt = h('textarea', { rows: '9', 'aria-label': 'What the summary is to say', placeholder: 'What the summary is to say, for example: "List the key points with the time each starts. Write in English."', oninput: (e) => { editing.prompt = e.target.value; } }, editing.prompt);
  const form = h('form', { class: 'template-editor', onsubmit: (e) => { e.preventDefault(); saveTemplate(); } },
    name,
    prompt,
    h('div', { class: 'row' },
      h('button', { type: 'submit' }, editing.id ? 'Save' : 'Add'),
      h('button', { type: 'button', onclick: () => { state.editing = null; render(); } }, 'Cancel'),
      h('span', { class: 'muted small' }, 'Feed gives Claude the transcript with times; Claude answers in Markdown, with moments as [4:05].')));
  return form;
}

// The reader's styles, as store.ts's READER_STYLES; style.css sets each.
const READER_STYLES = [
  ['editorial', 'Editorial serif', 'Source Serif text with Inter headings, as on Medium (default)'],
  ['modern', 'Modern sans', 'Inter throughout'],
  ['book', 'Book serif', 'Literata throughout, with small-caps section labels'],
  ['system', 'System sans', 'Noto Sans or the system font'],
];

const KIND_NAMES = { feed: 'RSS feed', youtube: 'channel feed', sitemap: 'site map (no feed)', podcast: 'podcast' };
const KEYS = [
  ['Ctrl+1 / Ctrl+2', 'Feed / Settings'],
  ['f / d', 'Following / Discover (the Feed’s tabs)'],
  ['j / k', 'Next / previous item (also ↓ / ↑)'],
  ['Enter / o', 'Open the item: an article, or a video or an episode with its summary'],
  ['a', 'Add a link: a video or an article (Enter adds, Esc leaves the field)'],
  ['m', 'Mark read or unread'],
  ['+ / -', 'More / less like this (👍 / 👎); again: neither'],
  ['b', 'Save to knowledge, with a note (Enter saves, Esc cancels)'],
  ['u', 'Unread or all items'],
  ['r', 'Sync'],
  ['Esc', 'Back to the feed'],
  ['o (reader)', 'Open the original: an article or an episode’s page in a new tab, a video in YouTube'],
  ['s (reader)', 'Summarize the video or the episode (again) with the template picked'],
];

function when(seconds, long = false) {
  if (!seconds) return '';
  const date = new Date(seconds * 1000);
  const ago = (Date.now() - date) / 1000;
  if (ago >= 0 && ago < 3600) return `${Math.max(1, Math.round(ago / 60))} min${long ? ' ago' : ''}`;
  if (ago >= 0 && ago < 86400) return `${Math.round(ago / 3600)} h${long ? ' ago' : ''}`;
  if (ago >= 0 && ago < 7 * 86400) return `${Math.round(ago / 86400)} d${long ? ' ago' : ''}`;
  const sameYear = date.getFullYear() === new Date().getFullYear();
  return date.toLocaleDateString([], { day: 'numeric', month: 'short', year: sameYear ? undefined : 'numeric' });
}

let toastTimer;
function toast(text, ms = 2500) {
  const el = $('toast');
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, ms);
}

function banner(text) {
  $('banner').textContent = text;
  $('banner').hidden = false;
}

// --- keys -----------------------------------------------------------------------------

addEventListener('keydown', (event) => {
  if (event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey && (event.key === '1' || event.key === '2')) {
    event.preventDefault();
    show(event.key === '1' ? 'feed' : 'settings');
    return;
  }
  // Keys typed into a field stay there; a radio or checkbox (Settings) has no use for them.
  if (event.ctrlKey || event.altKey || event.metaKey || event.target.closest('input:not([type="radio"], [type="checkbox"]), select, textarea')) return;
  // Enter and Space press the focused button or link.
  if ((event.key === 'Enter' || event.key === ' ') && event.target.closest('button, a[href], summary, [role="button"]')) return;
  const key = event.key;
  if (key === 'r') return void sync();
  if (state.view === 'feed') {
    const items = visible();
    const item = items[state.selected];
    if (key === 'j' || key === 'ArrowDown') moveSelection(1, items.length);
    else if (key === 'k' || key === 'ArrowUp') moveSelection(-1, items.length);
    else if (key === 'Home') moveSelection(-Infinity, items.length);
    else if (key === 'End') moveSelection(Infinity, items.length);
    else if ((key === 'Enter' || key === 'o') && item) openItem(item);
    else if (key === 'm' && item) setRead(item, !item.read_at);
    else if (key === '+' && item) react(item, 'like');
    else if (key === '-' && item) react(item, 'dislike');
    else if (key === 'b' && item) askNote(item);
    else if (key === 'a') focusLinkField();
    else if (key === 'f') setTab('following');
    else if (key === 'd') setTab('discover');
    else if (key === 'u') { state.show = state.show === 'unread' ? 'all' : 'unread'; render(); }
    else return;
    event.preventDefault();
  } else if (state.view === 'reader') {
    const item = state.reader;
    if (key === 'Escape') show('feed');
    else if (key === 'a') focusLinkField();
    else if (key === 'm') setRead(item, !item.read_at);
    else if (key === '+') react(item, 'like');
    else if (key === '-') react(item, 'dislike');
    else if (key === 'b') askNote(item);
    else if (key === 'o') openUrl(item.url);
    else if (key === 's' && isMedia(item)) summarize(item);
    else if (key === 'j') scrollBy({ top: 120 });
    else if (key === 'k') scrollBy({ top: -120 });
    else return;
    event.preventDefault();
  } else if (key === 'Escape') {
    show('feed');
  }
});

function moveSelection(step, length) {
  if (!length) return;
  state.selected = Math.max(0, Math.min(length - 1, state.selected + step));
  render();
}

$('sync').addEventListener('click', () => sync());

// --- start ----------------------------------------------------------------------------

state.openInApps = loadOpenInApps(storage());
try {
  const updated = sessionStorage.getItem('feed.updated');
  if (updated) {
    sessionStorage.removeItem('feed.updated');
    toast(`Feed updated: now running ${updated}`, 5000);
  }
} catch {
  // no toast
}
try {
  if (storage()?.getItem('feed.tab') === 'discover') state.tab = 'discover';
} catch {
  // Following
}

// The start: loads the state, then shows a shared item or link the address
// names (#item=, #add=), also one that comes while the state loads. Until it
// shows, nothing makes today's Discover list, not this load nor a refresh or
// sync that comes meanwhile (sharing); then the Discover feed does, if it
// shows. A start that failed (the server restarting, say) is made again by
// the next refresh or Sync, the share with it. Once the state loaded, a
// refresh loads it again (loaded); once the share shows, the address
// changing to a shared item or link shows it (started, hashchange).
let loaded = false;
let started = false;
let starting = null;
function start() {
  starting ??= whileSharing(async () => {
    await load();
    loaded = true;
    setStatus(updated());
    render();
    try {
      while (location.hash) await showShared(); // also one that came meanwhile
    } finally {
      started = true;
    }
  }).then(() => {
    showDiscover();
    watch();
  }).finally(() => {
    starting = null;
  });
  return starting;
}

addEventListener('hashchange', () => {
  if (started) fromShare().then(showDiscover);
});

start().catch((error) => main.replaceChildren(h('p', { class: 'pad bad' }, error.message)));
