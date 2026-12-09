// Feed: the three views (Feed, Reader, Settings). The server syncs by itself
// (on start, then every hour) and when Sync is pressed; it saves articles
// cleaned up, summarizes videos, adds links typed in the Add link field or
// shared from a phone, and saves items to the knowledge repo when Save is
// pressed. This page shows what it has.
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
  // Claude Code's summaries: on (for new videos), claude (found), template
  // (the default's id), waiting (videos), running, working (a video's id),
  // error (of the last one), model.
  summaries: { on: false, claude: false, template: null, waiting: 0, running: false, working: null, error: '', model: '' },
  // Saves to the knowledge repo: running, working (an item's id), error (of
  // the last one), waiting (items), dir (the clone), remote, model (topics).
  saves: { running: false, working: null, error: '', waiting: 0, dir: '', remote: null, model: '' },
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

async function api(method, path, body) {
  let response;
  try {
    response = await fetch(path, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    banner("Feed's server can't be reached. It may be restarting; this page tries again in a minute.");
    throw new Error("The server can't be reached");
  }
  $('banner').hidden = true;
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}

async function load() {
  const data = await api('GET', '/api/state');
  state.sources = data.sources;
  state.items = data.items;
  state.dataDir = data.dataDir;
  state.keepReadDays = data.keepReadDays;
  state.syncMinutes = data.syncMinutes;
  state.lastSync = data.lastSync;
  state.serverSyncing = data.syncing;
  state.templates = data.templates;
  state.summaries = data.summaries;
  state.saves = data.saves;
  if (!state.templates.some((t) => t.id === state.pickedTemplate)) state.pickedTemplate = null;
  // Only this page changes the style, so the server's copy is read once.
  if (!state.readerStyle) {
    state.readerStyle = savedStyle = data.readerStyle;
    applyReaderStyle();
  }
  if (state.source && !state.sources.some((s) => s.id === state.source)) state.source = 0;
}

// --- sync -----------------------------------------------------------------------------

async function sync() {
  if (state.syncing) return;
  state.syncing = true;
  setStatus('Syncing…');
  render();
  try {
    await api('POST', '/api/sync');
    await load();
    await refreshReader();
    state.syncing = false;
    setStatus(updated());
  } catch (error) {
    setStatus(error.message);
  } finally {
    state.syncing = false;
    render();
  }
  watch();
}

// An article opened while it was still being saved shows its text once
// the sync has saved it; a video, its transcript and summary once they
// come. True when the reader has something new to show.
async function refreshReader() {
  if (state.view !== 'reader') return false;
  const open = state.reader;
  const item = state.items.find((i) => i.id === open.id);
  if (!item) return false;
  // Marked read or unread on another device.
  const readChanged = Boolean(item.read_at) !== Boolean(open.read_at);
  if (readChanged) open.read_at = item.read_at;
  let fresh;
  if (open.kind === 'video') {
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

const VIDEO_FIELDS = ['transcript', 'transcript_error', 'summary', 'summary_template', 'summary_error', 'summary_state'];
const SAVE_FIELDS = ['reaction', 'save_state', 'save_error', 'save_attempts', 'save_topic', 'save_path'];

// While the server syncs, Claude Code summarizes videos or items are saved
// to knowledge, the status line says so, the feed shows which wait, and the
// reader shows a summary once it is made.
let watching = false;
async function watch() {
  if (watching) return;
  watching = true;
  try {
    while (state.summaries.running || state.serverSyncing || state.saves.running) {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      if (state.syncing || state.adding || state.link.adding) continue; // they load and render themselves
      await refresh();
    }
  } catch {
    // The server can't be reached; api() says so.
  } finally {
    watching = false;
  }
}

// Loads what is new on the server and shows it, unless Settings is open or
// a note is being written, which would lose what is typed.
async function refresh() {
  const before = signature();
  await load();
  const changed = (await refreshReader()) || signature() !== before;
  setStatus(updated());
  if (changed && state.view !== 'settings' && state.noting === null) render();
  else $('sync').disabled = state.syncing || state.serverSyncing;
}

function signature() {
  return `${state.summaries.working}:${state.saves.working}:${state.serverSyncing}:` +
    state.items.map((i) => `${i.id}.${i.state}.${i.summary_state}.${i.read_at ? 1 : 0}.${i.reaction}.${i.save_state}`).join();
}

// The server syncs every hour; a window left open shows what it found.
setInterval(() => {
  if (!document.hidden && !state.syncing && !state.adding && !state.link.adding) refresh().then(() => watch(), () => {});
}, 60_000);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && !state.syncing && !state.adding && !state.link.adding) refresh().then(() => watch(), () => {});
});

// --- actions --------------------------------------------------------------------------

function visible() {
  return state.items.filter((i) => (state.show === 'all' || !i.read_at) && (!state.source || i.source_id === state.source));
}

function sourceOf(item) {
  return state.sources.find((s) => s.id === item.source_id);
}

// The sources that are synced: all but the built-in Added.
function feedSources() {
  return state.sources.filter((s) => s.kind !== 'added');
}

// Where an item comes from: a link added by hand names its channel or site.
function sourceName(item) {
  return item.source_name || sourceOf(item)?.title || '';
}

// Shows an item in the feed, selected, turning off the filters that hide it.
function reveal(id) {
  const item = state.items.find((i) => i.id === id);
  if (!item) return null;
  if (state.source && item.source_id !== state.source) state.source = 0;
  if (item.read_at && state.show === 'unread') state.show = 'all';
  state.view = 'feed';
  state.noting = null;
  state.selected = Math.max(0, visible().findIndex((i) => i.id === id));
  return item;
}

async function openItem(item) {
  if (!item) return;
  state.feedScroll = scrollY;
  let full = item;
  if (item.state === 'ready' || item.kind === 'video') {
    try {
      full = await api('GET', `/api/items/${item.id}`);
    } catch (error) {
      toast(error.message);
      return;
    }
  }
  state.reader = full;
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

// Asks for a summary of the open video with the template picked in the
// reader; it is made next.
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
  return item?.kind === 'video' && item.transcript && item.summary_state !== 'waiting'
    && state.summaries.claude && state.templates.length > 0;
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
  for (const i of [item, state.items.find((x) => x.id === item.id), state.reader?.id === item.id && state.reader]) {
    if (i) i.read_at = stamp;
  }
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
  for (const i of [item, state.items.find((x) => x.id === item.id), state.reader?.id === item.id && state.reader]) {
    if (i) i.reaction = next;
  }
  render();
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
    const result = await api('POST', '/api/sources', { url: address });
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
    reveal(added.id);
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

// Opened from /share (the server added what a phone shared): opens the
// item, or puts the link in the field with why it could not be added, or
// waiting for Enter when another site sent it.
function fromShare() {
  if (!location.hash) return;
  const params = new URLSearchParams(location.hash.slice(1));
  history.replaceState(null, '', location.pathname + location.search);
  const id = Number(params.get('item'));
  if (id) {
    const item = reveal(id);
    if (item) openItem(item);
    else toast('The shared item is no longer in Feed', 5000);
    return;
  }
  if (!params.has('add') && !params.has('error')) return;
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
    return;
  }
  state.view = view;
  render();
  scrollTo(0, 0);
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
  const unread = state.items.filter((i) => !i.read_at).length;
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
  const kinds = new Set(state.items.filter((i) => i.summary_state === 'waiting').map((i) => i.kind));
  const [one, many] = !kinds.has('article') ? ['video', 'videos'] : kinds.has('video') ? ['item', 'items'] : ['article', 'articles'];
  const more = claude && running && waiting ? `summarizing ${waiting} ${waiting === 1 ? one : many}`
    : claude && error && waiting ? 'a summary failed' : '';
  const saves = state.saves;
  const saving = saves.working !== null ? 'saving to knowledge' : saves.error && saves.waiting ? 'a save failed' : '';
  return [line, more, saving].filter(Boolean).join(' · ');
}

function setStatus(text) {
  state.status = text;
  $('status').textContent = text;
}

function renderFeed() {
  const items = visible();
  state.selected = Math.max(0, Math.min(state.selected, items.length - 1));
  const unreadHere = items.filter((i) => !i.read_at).length;
  linkInput.readOnly = state.link.adding;
  const toolbar = h(
    'div',
    { class: 'toolbar' },
    h('div', { class: 'switch' },
      h('button', { class: state.show === 'unread' ? 'on' : '', onclick: () => { state.show = 'unread'; render(); }, title: 'u' }, 'Unread'),
      h('button', { class: state.show === 'all' ? 'on' : '', onclick: () => { state.show = 'all'; render(); }, title: 'u' }, 'All'),
    ),
    state.sources.length > 1
      ? h('select', { 'aria-label': 'Source', onchange: (e) => { state.source = Number(e.target.value); state.selected = 0; render(); } },
          h('option', { value: '0' }, 'All sources'),
          state.sources.map((s) => h('option', { value: String(s.id), selected: s.id === state.source }, s.title)))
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
  main.replaceChildren(...[toolbar, linkLine, body, h('p', { class: 'hint' }, 'j/k move · enter open · a add link · m read · +/- like/dislike · b save · u unread/all · r sync')].filter(Boolean));
  main.querySelector('.items .selected')?.scrollIntoView({ block: 'nearest' });
}

function feedRow(item, index) {
  // A link added by hand shows when it was added, as it is sorted by that.
  const added = sourceOf(item)?.kind === 'added';
  const flag = item.kind === 'article' && item.state === 'failed' ? h('span', { class: 'flag bad', title: item.error || '' }, 'not saved')
    : item.kind === 'article' && item.state !== 'ready' ? h('span', { class: 'flag' }, 'saving')
    : item.summary_state === 'waiting' && state.summaries.claude ? h('span', { class: 'flag' }, 'summarizing')
    : null;
  return h(
    'li',
    {
      class: ['item', item.read_at ? 'read' : '', index === state.selected ? 'selected' : ''].join(' ').trim(),
      onclick: () => { state.selected = index; openItem(item); },
    },
    h('span', { class: item.kind === 'video' ? 'kind video' : 'kind', 'aria-label': item.kind }, item.kind === 'video' ? '▶' : '¶'),
    h('span', { class: 'title' }, item.title),
    flag,
    h('span', { class: 'meta' }, `${sourceName(item)} · ${when(added ? item.added_at : item.published || item.added_at)}`),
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
  if (item.kind === 'video' && item.summary_state === 'waiting') return 'Saving to knowledge once Claude has summarized the video.';
  if (item.kind === 'video' && !item.summary_state) return 'Saving to knowledge once the video has its transcript and summary.';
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
    link(item.url, { class: 'button', title: 'o' }, item.kind === 'video' ? 'Watch on YouTube' : 'Open original'),
  );
  const note = state.noting === item.id ? h('div', { class: 'reader-note' }, noteForm(item)) : null;
  if (item.kind === 'video') {
    const article = videoReader(item);
    article.querySelector('.meta')?.after(...[saveLine(item)].filter(Boolean));
    main.replaceChildren(...[bar, note, article].filter(Boolean));
    return;
  }
  const words = item.content ? item.content.replace(/<[^>]+>/g, ' ').split(/\s+/).filter(Boolean).length : 0;
  const meta = [sourceName(item), when(item.published || item.added_at, true), words ? `${Math.max(1, Math.round(words / 230))} min read` : null].filter(Boolean).join(' · ');
  const article = h('article', { class: 'reader' },
    h('h1', {}, item.title),
    h('p', { class: 'meta' }, meta),
    removedLine(item.removed),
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

// A video: its summary, then its transcript.
function videoReader(item) {
  const transcript = item.transcript;
  const length = transcript ? transcript.paragraphs.at(-1)[0] : 0;
  const meta = [sourceName(item), when(item.published || item.added_at, true), length ? `${Math.max(1, Math.round(length / 60))} min video` : null];
  const article = h('article', { class: 'reader video' },
    h('h1', {}, item.title),
    h('p', { class: 'meta' }, meta.filter(Boolean).join(' · ')));
  if (!transcript) {
    article.append(h('p', { class: 'notice' }, item.transcript_error
      ? `No transcript: ${item.transcript_error}. Feed tries again during the next syncs, for two days.`
      : 'The transcript is fetched during the next sync (r).'));
    return article;
  }
  const about = (transcript.auto ? 'Auto-generated captions' : 'Captions') + (transcript.language ? `, ${transcript.language}` : '');
  article.append(
    summarySection(item),
    h('section', { class: 'transcript' },
      h('div', { class: 'section-head' }, h('h2', {}, 'Transcript'), h('span', { class: 'about' }, about)),
      h('div', { class: 'content' }, transcript.paragraphs.map(([start, text]) => h('p', {}, timeLink(item, start, clock(start)), ' ', text)))),
  );
  return article;
}

function summarySection(item) {
  const { claude, on } = state.summaries;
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
  const notice = summaryNotice(item, 'video');
  if (notice) {
    section.append(notice);
  } else if (!item.summary) {
    section.append(h('p', { class: 'notice' }, !claude ? NO_CLAUDE
      : !state.templates.length ? 'Add a template in Settings to summarize videos.'
      : on ? 'This video is not summarized by itself, as it is older or read. Summarize it with the template picked above.'
      : 'Summarize the video with the template picked above, or turn on summaries of new videos in Settings.'));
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
    : item.kind === 'video' ? timeLink(item, part.seconds, part.text)
    : part.text);
}

// A moment in the video, which plays it from there.
function timeLink(item, seconds, text) {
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
  const input = h('input', { type: 'text', name: 'url', placeholder: 'https://… a YouTube channel, a Substack or a site with an RSS feed', 'aria-label': 'Address', disabled: state.adding, autocomplete: 'off', spellcheck: 'false' });
  const form = h('form', { class: 'add', onsubmit: async (e) => {
    e.preventDefault();
    const value = input.value.trim();
    if (value && (await addSource(value))) input.value = '';
  } },
    input,
    h('button', { type: 'submit', disabled: state.adding }, state.adding ? 'Adding…' : 'Add'));

  // Added, the built-in source of links added by hand, is listed last; it
  // is not synced and cannot be removed.
  const sources = h('ul', { class: 'sources' }, state.sources.map((s) => h('li', {},
    h('div', { class: 'grow' },
      h('div', { class: 'name' }, s.title),
      h('div', { class: s.error ? 'meta bad' : 'meta' },
        s.kind === 'added' ? 'Built in: the links added in the Feed (a) or shared from a phone · not synced'
          : [s.kind === 'youtube' ? 'YouTube' : s.site, KIND_NAMES[s.kind],
            s.error ? `failed: ${s.error}` : s.synced_at ? `synced ${when(s.synced_at, true)}` : 'not synced yet'].join(' · '))),
    h('label', { class: 'toggle auto-save', title: 'Save each new item of this source to knowledge' },
      h('input', { type: 'checkbox', checked: s.auto_save, onchange: (e) => setAutoSave(s, e.target.checked) }),
      h('span', {}, 'Auto-save')),
    s.kind === 'added' ? null : h('button', { onclick: () => removeSource(s) }, 'Remove'))));

  const every = state.syncMinutes ? `every ${state.syncMinutes === 60 ? 'hour' : `${state.syncMinutes} minutes`}` : 'only when it starts';
  main.replaceChildren(h('div', { class: 'settings' },
    h('h2', {}, 'Sources'),
    sources,
    form,
    h('p', { class: 'muted small' }, `A new source starts with its three newest items. The server syncs ${every} and when Sync is pressed. Articles are saved with their images and read here, without ads; videos open here with their transcript and summary. A single link goes in the Add link field of the Feed instead, and is listed under Added. Auto-save saves each new item of the source to knowledge, once it has its summary; the items there before are not saved.`),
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
    h('h2', {}, 'Data'),
    h('p', {}, 'Saved on the server in ', h('code', {}, state.dataDir), `. Read items are deleted ${state.keepReadDays} days after they were marked read.`),
    h('h2', {}, 'Keys'),
    h('table', { class: 'keys' }, KEYS.map(([key, what]) => h('tr', {}, h('td', {}, h('kbd', {}, key)), h('td', {}, what)))),
  ));
  if (!feedSources().length && !state.adding) input.focus();
}

// Settings > Summaries: summaries of new videos on or off, and the
// templates, the default one picked.
function summarySettings() {
  const { claude, on, error, model } = state.summaries;
  const templates = state.templates.length
    ? h('ul', { class: 'sources templates' }, state.templates.map((t) => h('li', {},
        h('label', { class: 'grow' },
          h('input', { type: 'radio', name: 'summary-template', checked: t.id === state.summaries.template, onchange: () => saveSettings({ summaryTemplate: t.id }) }),
          h('span', { class: 'name' }, t.name),
          h('span', { class: 'meta' }, t.prompt.split('\n')[0])),
        h('button', { onclick: () => editTemplate({ ...t }) }, 'Edit'),
        h('button', { onclick: () => removeTemplate(t) }, 'Remove'))))
    : h('p', { class: 'muted' }, 'No templates. Add one to summarize videos.');
  return h('div', {},
    h('label', { class: 'toggle' },
      h('input', { type: 'checkbox', checked: on, disabled: !claude && !on, onchange: (e) => saveSettings({ summaries: e.target.checked }) }),
      h('span', {}, 'Summarize new videos with Claude Code')),
    h('p', { class: 'muted small' }, claude
      ? `During a sync Feed fetches each new video's captions from YouTube. With this on, Claude (${model}) then summarizes the unread videos of the last week, through Claude Code on the server's Claude subscription: Feed sends it the transcript, the title and the channel, and the template. Any video can be summarized in the reader.`
      : NO_CLAUDE),
    error ? h('p', { class: 'small bad' }, `The last summary failed: ${error}`) : null,
    h('p', { class: 'small' }, 'Templates say what a summary is to say. New videos follow the one picked.'),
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

const KIND_NAMES = { feed: 'RSS feed', youtube: 'channel feed', sitemap: 'site map (no feed)' };
const KEYS = [
  ['Ctrl+1 / Ctrl+2', 'Feed / Settings'],
  ['j / k', 'Next / previous item (also ↓ / ↑)'],
  ['Enter / o', 'Open the item: an article, or a video with its summary'],
  ['a', 'Add a link: a video or an article (Enter adds, Esc leaves the field)'],
  ['m', 'Mark read or unread'],
  ['+ / -', 'More / less like this (👍 / 👎); again: neither'],
  ['b', 'Save to knowledge, with a note (Enter saves, Esc cancels)'],
  ['u', 'Unread or all items'],
  ['r', 'Sync'],
  ['Esc', 'Back to the feed'],
  ['o (reader)', 'Open the original: an article in a new tab, a video in YouTube'],
  ['s (reader)', 'Summarize the video (again) with the template picked'],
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
    else if (key === 's' && item.kind === 'video') summarize(item);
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

(async () => {
  try {
    await load();
  } catch (error) {
    main.replaceChildren(h('p', { class: 'pad bad' }, error.message));
    return;
  }
  setStatus(updated());
  render();
  fromShare();
  addEventListener('hashchange', fromShare);
  watch();
})();
