import {
  normalizeHandle, parseISODateUTC, monthsInRange, formatUTC, toISODate,
} from './utils.js';
import { SorsaClient, RequestBudget } from './sorsa-client.js';
import { Harvester, STATUS } from './harvester.js';
import { lookupUsernameHistory, WaybackClient } from './history.js';
import { toCSV, buildJSONExport, exportFilename } from './exporters.js';

const STORAGE_KEY = 'backfile:session:v1';
const PAGE_SIZE = 100;
const MAX_REQUESTS = 100;
const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const TYPE_LABELS = { post: 'Post', reply: 'Reply', quote: 'Quote', retweet: 'Repost' };

const $ = (id) => document.getElementById(id);
const el = {
  form: $('run-form'), handle: $('handle'), key: $('api-key'), toggleKey: $('toggle-key'),
  start: $('start-date'), end: $('end-date'), max: $('max-requests'), mode: $('mode'),
  replies: $('include-replies'), retweets: $('include-retweets'),
  btnStart: $('btn-start'), btnPause: $('btn-pause'), btnResume: $('btn-resume'), btnStop: $('btn-stop'),
  handleErr: $('handle-error'), keyErr: $('key-error'), dateErr: $('date-error'),
  status: $('status-line'), profile: $('profile-line'),
  cUsed: $('c-used'), cLeft: $('c-left'), cPosts: $('c-posts'), cWindows: $('c-windows'),
  progress: $('progress'), progressFill: $('progress-fill'), reel: $('reel'),
  errorBox: $('error-box'), log: $('log'),
  filter: $('filter-text'), filterType: $('filter-type'), sort: $('btn-sort'),
  count: $('result-count'), rows: $('rows'), more: $('btn-more'),
  csv: $('btn-csv'), json: $('btn-json'),
  restoreBanner: $('restore-banner'), restoreText: $('restore-text'),
  btnRestore: $('btn-restore'), btnDiscard: $('btn-discard'),
  historyStatus: $('history-status'), historyTable: $('history-table'),
  historyRows: $('history-rows'), historyNotes: $('history-notes'),
};

const app = {
  harvester: null,
  budget: null,
  client: null,
  history: null,
  historyRunning: false,
  historyAbort: null,
  sortDesc: true,
  shown: PAGE_SIZE,
  renderQueued: false,
  saveTimer: null,
};

/* ---------- Form ---------- */

function readSettings() {
  const modeValue = el.mode.value;
  return {
    handle: normalizeHandle(el.handle.value),
    startDate: el.start.value,
    endDate: el.end.value,
    mode: modeValue === 'timeline' ? 'timeline' : 'search',
    monthly: modeValue === 'search-monthly',
    includeReplies: el.replies.checked,
    includeRetweets: el.retweets.checked,
  };
}

function modeValueFromSettings(s) {
  if (s.mode === 'timeline') return 'timeline';
  return s.monthly ? 'search-monthly' : 'search-single';
}

function setFieldError(input, errEl, message) {
  errEl.textContent = message || '';
  errEl.hidden = !message;
  if (input) input.setAttribute('aria-invalid', message ? 'true' : 'false');
}

function validate({ requireKey = true } = {}) {
  let ok = true;
  const s = readSettings();
  if (!s.handle) {
    setFieldError(el.handle, el.handleErr, 'Enter a valid handle: 1 to 15 letters, numbers or underscores.');
    ok = false;
  } else setFieldError(el.handle, el.handleErr, '');

  if (requireKey && !el.key.value.trim()) {
    setFieldError(el.key, el.keyErr, 'Enter your Sorsa API key.');
    ok = false;
  } else setFieldError(el.key, el.keyErr, '');

  const start = parseISODateUTC(s.startDate);
  const end = parseISODateUTC(s.endDate);
  const today = toISODate(new Date());
  let dateMsg = '';
  if (!start || !end) dateMsg = 'Enter both dates.';
  else if (s.startDate < '2006-03-21') dateMsg = 'X posts start on 21 March 2006.';
  else if (s.startDate > s.endDate) dateMsg = 'The start date must be on or before the end date.';
  else if (s.startDate > today) dateMsg = 'The start date is in the future.';
  setFieldError(null, el.dateErr, dateMsg);
  [el.start, el.end].forEach((i) => i.setAttribute('aria-invalid', dateMsg ? 'true' : 'false'));
  if (dateMsg) ok = false;

  const max = Number(el.max.value);
  if (!Number.isInteger(max) || max < 1 || max > MAX_REQUESTS) {
    el.max.value = String(Math.min(MAX_REQUESTS, Math.max(1, Math.floor(max) || MAX_REQUESTS)));
  }
  return ok ? s : null;
}

function lockForm(locked) {
  [el.handle, el.start, el.end, el.max, el.mode, el.replies, el.retweets].forEach((i) => { i.disabled = locked; });
}

/* ---------- Run lifecycle ---------- */

function createClient(budget) {
  return new SorsaClient({
    apiKey: el.key.value.trim(),
    budget,
    onRetry: ({ endpoint, reason, attempt, waitMs }) =>
      addLog(`Retrying ${endpoint} after ${reason} (attempt ${attempt}, waiting ${waitMs / 1000}s).`, 'warn'),
  });
}

function startRun(event) {
  event.preventDefault();
  const settings = validate();
  if (!settings) { el.form.querySelector('[aria-invalid="true"]')?.focus(); return; }
  if (app.harvester && app.harvester.tweets.size && !window.confirm('Start a new run? Posts from the current run will be cleared. Download them first if you need them.')) return;

  if (app.historyAbort) app.historyAbort.abort();
  clearSession();
  el.restoreBanner.hidden = true;
  el.handle.value = settings.handle;
  app.history = null;
  app.shown = PAGE_SIZE;
  el.log.textContent = '';
  hideError();
  renderHistory();

  app.budget = new RequestBudget(Number(el.max.value) || MAX_REQUESTS);
  app.budget.onChange = renderCounters;
  app.client = createClient(app.budget);
  app.harvester = new Harvester({ client: app.client, budget: app.budget, settings, onEvent });
  renderAll();
  app.harvester.run();
}

function pauseRun() { app.harvester?.pause(); }

function resumeRun() {
  const h = app.harvester;
  if (!h) return;
  if (!el.key.value.trim()) {
    setFieldError(el.key, el.keyErr, 'Enter your Sorsa API key to resume.');
    el.key.focus();
    return;
  }
  setFieldError(el.key, el.keyErr, '');
  if (!app.budget) {
    const snap = loadSession();
    app.budget = new RequestBudget(snap?.budgetMax || MAX_REQUESTS, snap?.budgetUsed || 0);
    app.budget.onChange = renderCounters;
  }
  if (!app.client) app.client = createClient(app.budget);
  app.client.setApiKey(el.key.value.trim());
  h.attach({ client: app.client, budget: app.budget });
  if (app.budget.remaining <= 0) {
    addLog('No requests left in this run’s limit. Start a new run to continue.', 'error');
    return;
  }
  hideError();
  h.run();
  if (h.profile && !app.historyRunning && !(app.history && app.history.complete)) runHistory(h.profile);
}

function stopRun() {
  app.harvester?.stop();
}

function onEvent(type, payload) {
  switch (type) {
    case 'status':
      renderControls();
      renderStatus();
      scheduleSave();
      break;
    case 'profile':
      renderProfile();
      if (!app.history || !app.history.complete) runHistory(payload.profile);
      break;
    case 'progress':
      scheduleRender();
      scheduleSave();
      break;
    case 'log':
      addLog(payload.message, payload.level);
      break;
    case 'error':
      showError(payload.error, payload.fatal);
      break;
    case 'finished':
      scheduleRender();
      saveSessionNow();
      break;
    default:
  }
}

async function runHistory(profile) {
  if (app.historyRunning || !app.client) return;
  app.historyRunning = true;
  app.historyAbort = new AbortController();
  el.historyStatus.textContent = 'Looking up username history.';
  try {
    app.history = await lookupUsernameHistory({
      client: app.client,
      wayback: new WaybackClient(),
      profile,
      signal: app.historyAbort.signal,
      onProgress: ({ message }) => { el.historyStatus.textContent = message; },
    });
    renderHistory();
    saveSessionNow();
  } catch (e) {
    if (e.name !== 'AbortError') el.historyStatus.textContent = `Username history lookup failed: ${e.message}`;
  } finally {
    app.historyRunning = false;
    renderControls();
  }
}

/* ---------- Rendering ---------- */

function scheduleRender() {
  if (app.renderQueued) return;
  app.renderQueued = true;
  requestAnimationFrame(() => { app.renderQueued = false; renderAll(); });
}

function renderAll() {
  renderControls();
  renderStatus();
  renderProfile();
  renderCounters();
  renderReel();
  renderTable();
}

function renderControls() {
  const s = app.harvester?.status || STATUS.IDLE;
  const active = [STATUS.RUNNING, STATUS.PAUSING, STATUS.STOPPING].includes(s);
  el.btnStart.disabled = active || s === STATUS.PAUSED;
  el.btnPause.disabled = s !== STATUS.RUNNING;
  el.btnResume.disabled = s !== STATUS.PAUSED;
  el.btnStop.disabled = !(s === STATUS.RUNNING || s === STATUS.PAUSING || s === STATUS.PAUSED);
  lockForm(active || s === STATUS.PAUSED);
  const has = !!(app.harvester && app.harvester.tweets.size);
  el.csv.disabled = !has;
  el.json.disabled = !app.harvester;
}

function currentWindow(h) {
  return h.windows[h.windowIndex] || null;
}

function renderStatus() {
  const h = app.harvester;
  let text = 'Ready. Enter a handle and an API key to begin.';
  const s = h?.status || STATUS.IDLE;
  if (h) {
    const w = currentWindow(h);
    if (s === STATUS.RUNNING) {
      if (!h.profile) text = `Looking up @${h.settings.handle}.`;
      else if (w && h.settings.mode === 'timeline') text = `Scanning the timeline, page ${w.pages + 1}.`;
      else if (w) text = `Searching ${w.label}, page ${w.pages + 1}.`;
      else text = 'Working.';
    } else if (s === STATUS.PAUSING) text = 'Pausing after the current request.';
    else if (s === STATUS.STOPPING) text = 'Stopping.';
    else if (s === STATUS.PAUSED) text = h.lastError ? 'Paused after an error. Fix the problem, then resume.' : 'Paused. Resume to continue from the same page.';
    else if (s === STATUS.STOPPED) text = `Stopped. ${h.tweets.size} posts kept.`;
    else if (s === STATUS.FAILED) text = 'Could not start this run.';
    else if (s === STATUS.FINISHED) {
      text = h.finishReason === 'budget'
        ? `Request limit reached with ${h.tweets.size} posts. Some periods may be incomplete.`
        : `Finished. ${h.tweets.size} posts found in the range.`;
    }
  }
  el.status.textContent = text;
  el.status.dataset.status = s;
}

function renderProfile() {
  const p = app.harvester?.profile;
  if (!p) { el.profile.hidden = true; return; }
  el.profile.hidden = false;
  el.profile.textContent = '';
  const name = document.createElement('strong');
  name.textContent = p.display_name ? `${p.display_name} ` : '';
  const link = document.createElement('a');
  link.href = `https://x.com/${p.username}`;
  link.rel = 'noopener';
  link.target = '_blank';
  link.textContent = `@${p.username}`;
  const meta = document.createElement('span');
  meta.textContent = `, user ID ${p.id}${p.created_at ? `, joined ${p.created_at.slice(0, 10)}` : ''}`;
  el.profile.append(name, link, meta);
}

function renderCounters() {
  const b = app.budget;
  const h = app.harvester;
  const max = b ? b.max : (Number(el.max.value) || MAX_REQUESTS);
  const used = b ? b.used : 0;
  el.cUsed.textContent = String(used);
  el.cLeft.textContent = String(Math.max(0, max - used));
  el.cPosts.textContent = String(h ? h.tweets.size : 0);
  if (h) {
    const total = h.windows.length;
    el.cWindows.textContent = h.settings.mode === 'timeline'
      ? (h.windows[0].done ? 'Done' : `${h.windows[0].pages} pages`)
      : `${h.windowsDone} of ${total}`;
  } else {
    const months = monthsInRange(el.start.value || '2015-01-01', el.end.value || '2016-12-31').length;
    el.cWindows.textContent = `0 of ${el.mode.value === 'search-monthly' ? months : 1}`;
  }
  const pct = max ? Math.round((used / max) * 100) : 0;
  el.progressFill.style.width = `${pct}%`;
  el.progress.setAttribute('aria-valuenow', String(pct));
  el.progress.setAttribute('aria-valuetext', `${used} of ${max} requests used`);
}

function renderReel() {
  const h = app.harvester;
  const startISO = h ? h.settings.startDate : (el.start.value || '2015-01-01');
  const endISO = h ? h.settings.endDate : (el.end.value || '2016-12-31');
  if (!parseISODateUTC(startISO) || !parseISODateUTC(endISO) || startISO > endISO) { el.reel.textContent = ''; return; }
  const months = monthsInRange(startISO, endISO);
  const counts = new Map();
  if (h) for (const t of h.tweets.values()) {
    const k = t.created_at.slice(0, 7);
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  const maxCount = Math.max(1, ...counts.values());
  const byKey = new Map(h ? h.windows.filter((w) => w.monthKey).map((w) => [w.monthKey, w]) : []);
  const active = h ? currentWindow(h) : null;
  const running = h && [STATUS.RUNNING, STATUS.PAUSING].includes(h.status);
  const ended = h && [STATUS.FINISHED, STATUS.STOPPED].includes(h.status);

  const frag = document.createDocumentFragment();
  months.forEach(({ key, year, month }, i) => {
    let state = 'pending';
    if (h) {
      const w = byKey.get(key);
      if (w) {
        if (w.done) state = w.note === 'before account creation' ? 'skipped' : 'done';
        else if (running && active === w) state = 'active';
        else if (ended && w.pages > 0) state = 'cut';
      } else if (h.windows[0]?.done && h.finishReason === 'complete') state = 'done';
      else if (h.frontier) {
        const frontierKey = h.frontier.slice(0, 7);
        if (key > frontierKey) state = 'done';
        else if (key === frontierKey) state = running ? 'active' : (ended ? 'cut' : 'pending');
      } else if (running && h.profile) state = (h.settings.mode === 'timeline') ? 'pending' : 'active';
    }
    const n = counts.get(key) || 0;
    const li = document.createElement('li');
    li.className = 'frame';
    li.dataset.state = state;
    const fill = n / maxCount;
    li.style.setProperty('--fill', fill.toFixed(3));
    li.dataset.fillhigh = String(fill > 0.2);
    const stateWords = { pending: 'not searched yet', active: 'searching now', done: 'searched', cut: 'cut short', skipped: 'before the account existed' };
    li.title = `${MONTH_SHORT[month]} ${year}: ${n} posts, ${stateWords[state]}`;
    li.setAttribute('aria-label', li.title);
    const m = document.createElement('span'); m.className = 'f-month'; m.textContent = MONTH_SHORT[month].slice(0, 3);
    const y = document.createElement('span'); y.className = 'f-year';
    y.textContent = (month === 0 || i === 0) ? `’${String(year).slice(2)}` : '';
    const c = document.createElement('span'); c.className = 'f-count'; c.textContent = n ? String(n) : '';
    li.append(m, y, c);
    frag.append(li);
  });
  el.reel.replaceChildren(frag);
}

function filteredTweets() {
  const h = app.harvester;
  if (!h) return [];
  const q = el.filter.value.trim().toLowerCase();
  const type = el.filterType.value;
  let list = h.tweetList;
  if (!app.sortDesc) list = list.reverse();
  return list.filter((t) => {
    if (type && t.type !== type) return false;
    if (!q) return true;
    return t.text.toLowerCase().includes(q)
      || t.id.includes(q)
      || t.url.toLowerCase().includes(q)
      || t.created_at.includes(q)
      || (t.referenced_text || '').toLowerCase().includes(q);
  });
}

function highlight(text, q) {
  const frag = document.createDocumentFragment();
  if (!q) { frag.append(text); return frag; }
  const lower = text.toLowerCase();
  let i = 0;
  for (;;) {
    const at = lower.indexOf(q, i);
    if (at === -1) { frag.append(text.slice(i)); break; }
    frag.append(text.slice(i, at));
    const mark = document.createElement('mark');
    mark.textContent = text.slice(at, at + q.length);
    frag.append(mark);
    i = at + q.length;
  }
  return frag;
}

function renderTable() {
  const h = app.harvester;
  const all = h ? h.tweets.size : 0;
  const list = filteredTweets();
  const q = el.filter.value.trim().toLowerCase();
  const visible = list.slice(0, app.shown);
  const frag = document.createDocumentFragment();

  if (!visible.length) {
    const tr = document.createElement('tr');
    tr.className = 'empty-row';
    const td = document.createElement('td');
    td.colSpan = 4;
    td.textContent = all ? 'No posts match this search.' : 'Posts appear here as they are found.';
    tr.append(td);
    frag.append(tr);
  }
  for (const t of visible) {
    const tr = document.createElement('tr');
    const tdDate = document.createElement('td');
    const time = document.createElement('time');
    time.dateTime = t.created_at;
    time.textContent = formatUTC(t.created_at);
    tdDate.append(time);

    const tdType = document.createElement('td');
    const tag = document.createElement('span');
    tag.className = 'type-tag';
    tag.dataset.type = t.type;
    tag.textContent = TYPE_LABELS[t.type] || t.type;
    tdType.append(tag);

    const tdText = document.createElement('td');
    tdText.append(highlight(t.text, q));
    if (t.referenced_url) {
      const ref = document.createElement('a');
      ref.className = 'ref';
      ref.href = t.referenced_url;
      ref.target = '_blank';
      ref.rel = 'noopener';
      ref.textContent = t.type === 'retweet' ? 'Reposted post' : 'Quoted post';
      tdText.append(ref);
    }

    const tdLink = document.createElement('td');
    const a = document.createElement('a');
    a.href = t.url;
    a.target = '_blank';
    a.rel = 'noopener';
    a.textContent = 'Open on X';
    a.setAttribute('aria-label', `Open post from ${formatUTC(t.created_at)} on X`);
    tdLink.append(a);

    tr.append(tdDate, tdType, tdText, tdLink);
    frag.append(tr);
  }
  el.rows.replaceChildren(frag);

  if (!all) el.count.textContent = 'No posts yet.';
  else if (list.length === all) el.count.textContent = `Showing ${visible.length} of ${all} posts.`;
  else el.count.textContent = `${list.length} of ${all} posts match. Showing ${visible.length}.`;
  el.more.hidden = list.length <= visible.length;
  el.more.textContent = `Show ${Math.min(PAGE_SIZE, list.length - visible.length)} more`;
  el.csv.textContent = all ? `Download CSV (${all})` : 'Download CSV';
}

function renderHistory() {
  const r = app.history;
  el.historyRows.textContent = '';
  el.historyNotes.textContent = '';
  if (!r) {
    el.historyTable.hidden = true;
    el.historyStatus.textContent = 'Runs automatically once the account is found.';
    return;
  }
  const frag = document.createDocumentFragment();
  for (const e of r.entries) {
    const tr = document.createElement('tr');
    const tdH = document.createElement('td');
    tdH.textContent = `@${e.handle}`;
    const role = document.createElement('span');
    role.className = 'role';
    role.textContent = e.role === 'current' ? 'Current handle' : 'Former handle';
    tdH.append(role);

    const tdSeen = document.createElement('td');
    tdSeen.textContent = e.firstSeen
      ? (e.firstSeen === e.lastSeen ? e.firstSeen : `${e.firstSeen} to ${e.lastSeen}`)
      : 'No archived captures';

    const tdStatus = document.createElement('td');
    const badge = document.createElement('span');
    badge.className = 'verify';
    badge.dataset.status = e.status;
    badge.textContent = e.statusLabel;
    const detail = document.createElement('span');
    detail.className = 'verify-detail';
    detail.textContent = e.statusDetail;
    tdStatus.append(badge, detail);

    const tdSrc = document.createElement('td');
    const ul = document.createElement('ul');
    ul.className = 'sources';
    for (const ev of e.evidence) {
      const li = document.createElement('li');
      const a = document.createElement('a');
      a.href = ev.url;
      a.target = '_blank';
      a.rel = 'noopener';
      a.textContent = ev.label;
      li.append(a);
      ul.append(li);
    }
    tdSrc.append(ul);
    tr.append(tdH, tdSeen, tdStatus, tdSrc);
    frag.append(tr);
  }
  el.historyRows.append(frag);
  el.historyTable.hidden = !r.entries.length;

  const notes = [...r.notes];
  if (r.about) {
    const c = r.about.username_change_count;
    notes.unshift(`X account metadata (Sorsa GET /about): ${c === null ? 'change count not reported' : `${c} username change(s) reported`}.`);
  } else if (r.aboutError) {
    notes.unshift(`X account metadata unavailable: ${r.aboutError}`);
  }
  notes.push(...r.archiveErrors);
  for (const n of notes) {
    const li = document.createElement('li');
    li.textContent = n;
    el.historyNotes.append(li);
  }
  el.historyStatus.textContent = r.complete
    ? `Checked ${r.capturesChecked} archived capture(s) on ${r.checkedAt.slice(0, 10)}.`
    : 'Username history is incomplete.';
}

/* ---------- Errors and log ---------- */

function showError(error, fatal) {
  el.errorBox.textContent = '';
  const p1 = document.createElement('p');
  p1.textContent = error.message;
  const p2 = document.createElement('p');
  const n = app.harvester ? app.harvester.tweets.size : 0;
  p2.textContent = fatal
    ? 'Nothing was collected for this account.'
    : `${n} posts collected so far are kept. Resume continues from the same page${error.status === 401 ? ' once the key is corrected' : ''}.`;
  el.errorBox.append(p1, p2);
  el.errorBox.hidden = false;
}

function hideError() { el.errorBox.hidden = true; el.errorBox.textContent = ''; }

function addLog(message, level = 'info') {
  const li = document.createElement('li');
  li.dataset.level = level;
  const time = document.createElement('time');
  const now = new Date();
  time.dateTime = now.toISOString();
  time.textContent = now.toTimeString().slice(0, 8);
  const span = document.createElement('span');
  span.textContent = message;
  li.append(time, span);
  el.log.prepend(li);
  while (el.log.children.length > 200) el.log.lastChild.remove();
}

/* ---------- Downloads ---------- */

function download(content, filename, type) {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function downloadCSV() {
  const h = app.harvester;
  if (!h) return;
  const name = exportFilename(h.profile?.username || h.settings.handle, h.settings.startDate, h.settings.endDate, 'csv');
  download(toCSV(h.tweetList), name, 'text/csv;charset=utf-8');
}

function downloadJSON() {
  const h = app.harvester;
  if (!h) return;
  const data = buildJSONExport({
    tweets: h.tweetList, profile: h.profile, settings: h.settings, history: app.history,
    requestsUsed: app.budget ? app.budget.used : (loadSession()?.budgetUsed ?? null),
    requestLimit: app.budget ? app.budget.max : (loadSession()?.budgetMax ?? null),
    finishReason: h.finishReason, status: h.status,
  });
  const name = exportFilename(h.profile?.username || h.settings.handle, h.settings.startDate, h.settings.endDate, 'json');
  download(JSON.stringify(data, null, 2), name, 'application/json');
}

/* ---------- Session persistence (results only, never the key) ---------- */

function scheduleSave() {
  if (app.saveTimer) return;
  app.saveTimer = setTimeout(() => { app.saveTimer = null; saveSessionNow(); }, 800);
}

function saveSessionNow() {
  if (!app.harvester) return;
  try {
    const snap = app.harvester.snapshot();
    if (app.budget) { snap.budgetUsed = app.budget.used; snap.budgetMax = app.budget.max; }
    snap.history = app.history;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(snap));
  } catch (e) {
    addLog('Could not save progress in this browser (storage full or blocked). Download your results to keep them.', 'warn');
  }
}

function loadSession() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}

function clearSession() {
  try { localStorage.removeItem(STORAGE_KEY); } catch { /* ignore */ }
}

function offerRestore() {
  const snap = loadSession();
  if (!snap || !snap.settings) return;
  const n = (snap.tweets || []).length;
  const when = snap.savedAt ? snap.savedAt.slice(0, 16).replace('T', ' ') : 'earlier';
  el.restoreText.textContent = `A saved session for @${snap.settings.handle} (${snap.settings.startDate} to ${snap.settings.endDate}) has ${n} posts, saved ${when} UTC.`;
  el.restoreBanner.hidden = false;
}

function restoreSession() {
  const snap = loadSession();
  el.restoreBanner.hidden = true;
  if (!snap) return;
  try {
    app.harvester = Harvester.fromSnapshot(snap, { onEvent });
  } catch (e) {
    addLog(`Could not restore the saved session: ${e.message}`, 'error');
    clearSession();
    return;
  }
  app.budget = new RequestBudget(snap.budgetMax || MAX_REQUESTS, snap.budgetUsed || 0);
  app.budget.onChange = renderCounters;
  app.client = null;
  app.history = snap.history || null;
  const s = snap.settings;
  el.handle.value = s.handle;
  el.start.value = s.startDate;
  el.end.value = s.endDate;
  el.max.value = String(snap.budgetMax || MAX_REQUESTS);
  el.mode.value = modeValueFromSettings(s);
  el.replies.checked = !!s.includeReplies;
  el.retweets.checked = !!s.includeRetweets;
  addLog(`Restored ${app.harvester.tweets.size} posts from the saved session.`);
  if (app.harvester.lastError) showError(app.harvester.lastError, false);
  renderAll();
  renderHistory();
  if (app.harvester.status === STATUS.PAUSED) {
    el.status.textContent = 'Restored. Enter your API key and resume to continue.';
  }
}

/* ---------- Wiring ---------- */

el.form.addEventListener('submit', startRun);
el.btnPause.addEventListener('click', pauseRun);
el.btnResume.addEventListener('click', resumeRun);
el.btnStop.addEventListener('click', stopRun);
el.toggleKey.addEventListener('click', () => {
  const show = el.key.type === 'password';
  el.key.type = show ? 'text' : 'password';
  el.toggleKey.textContent = show ? 'Hide' : 'Show';
  el.toggleKey.setAttribute('aria-pressed', String(show));
});
el.handle.addEventListener('blur', () => {
  const h = normalizeHandle(el.handle.value);
  if (h) { el.handle.value = h; setFieldError(el.handle, el.handleErr, ''); }
});
[el.start, el.end, el.mode, el.max].forEach((i) => i.addEventListener('change', () => {
  if (!app.harvester) { renderReel(); renderCounters(); }
}));
el.filter.addEventListener('input', () => { app.shown = PAGE_SIZE; renderTable(); });
el.filterType.addEventListener('change', () => { app.shown = PAGE_SIZE; renderTable(); });
el.sort.addEventListener('click', () => {
  app.sortDesc = !app.sortDesc;
  el.sort.textContent = app.sortDesc ? 'Newest first' : 'Oldest first';
  el.sort.setAttribute('aria-label', `Sort order: ${el.sort.textContent.toLowerCase()}`);
  renderTable();
});
el.more.addEventListener('click', () => { app.shown += PAGE_SIZE; renderTable(); });
el.csv.addEventListener('click', downloadCSV);
el.json.addEventListener('click', downloadJSON);
el.btnRestore.addEventListener('click', restoreSession);
el.btnDiscard.addEventListener('click', () => { clearSession(); el.restoreBanner.hidden = true; });
window.addEventListener('beforeunload', (e) => {
  const s = app.harvester?.status;
  if (s === STATUS.RUNNING || s === STATUS.PAUSING) { saveSessionNow(); e.preventDefault(); e.returnValue = ''; }
});

renderAll();
offerRestore();
