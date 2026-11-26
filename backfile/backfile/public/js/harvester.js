// Run engine. DOM-free so it can be tested in Node with mocked API responses.
import { BudgetExhaustedError, ApiError } from './sorsa-client.js';
import { buildWindows, buildSearchQuery, parseXDate, rangeBounds, isAbortError } from './utils.js';

export const STATUS = {
  IDLE: 'idle', RUNNING: 'running', PAUSING: 'pausing', PAUSED: 'paused',
  STOPPING: 'stopping', STOPPED: 'stopped', FINISHED: 'finished', FAILED: 'failed',
};

const SNAPSHOT_VERSION = 1;

export function classifyTweet(t) {
  if (t.retweeted_status) return 'retweet';
  if (t.is_reply || t.in_reply_to_tweet_id) return 'reply';
  if (t.is_quote_status) return 'quote';
  return 'post';
}

function statusUrl(username, id) {
  return username ? `https://x.com/${username}/status/${id}` : `https://x.com/i/web/status/${id}`;
}

function numOrNull(v) { return typeof v === 'number' && Number.isFinite(v) ? v : null; }

export function normalizeTweet(t, username, date) {
  const id = String(t.id);
  const type = classifyTweet(t);
  const rt = t.retweeted_status || null;
  const qt = t.quoted_status || null;
  const ref = rt || qt;
  return {
    id,
    created_at: date.toISOString(),
    created_at_raw: t.created_at ?? null,
    username,
    type,
    text: typeof t.full_text === 'string' ? t.full_text : (typeof t.text === 'string' ? t.text : ''),
    url: statusUrl(username, id),
    referenced_url: ref && ref.id != null ? statusUrl(ref.user?.username, String(ref.id)) : null,
    referenced_text: ref && typeof ref.full_text === 'string' ? ref.full_text : null,
    in_reply_to_username: t.in_reply_to_username ?? null,
    in_reply_to_tweet_id: t.in_reply_to_tweet_id != null ? String(t.in_reply_to_tweet_id) : null,
    conversation_id: t.conversation_id_str != null ? String(t.conversation_id_str) : null,
    lang: t.lang ?? null,
    likes: numOrNull(t.likes_count),
    retweets: numOrNull(t.retweet_count),
    replies: numOrNull(t.reply_count),
    quotes: numOrNull(t.quote_count),
    views: numOrNull(t.view_count),
  };
}

function freshWindow(w) {
  return { ...w, cursor: null, done: false, pages: 0, found: 0, emptyPages: 0, stalePages: 0, note: null };
}

export class Harvester {
  /**
   * settings: { handle, startDate, endDate, mode: 'search'|'timeline', monthly, includeReplies, includeRetweets }
   */
  constructor({ client = null, budget = null, settings, onEvent = () => {} }) {
    this.client = client;
    this.budget = budget;
    this.settings = { mode: 'search', monthly: true, includeReplies: true, includeRetweets: false, ...settings };
    this.onEvent = onEvent;

    this.status = STATUS.IDLE;
    this.profile = null;
    this.windows = this.settings.mode === 'timeline'
      ? [freshWindow({ id: 'timeline', label: 'Timeline scan', monthKey: null,
        since: this.settings.startDate, until: this.settings.endDate, untilExclusive: null })]
      : buildWindows(this.settings.startDate, this.settings.endDate, this.settings.monthly).map(freshWindow);
    this.windowIndex = 0;
    this.tweets = new Map();
    this.duplicates = 0;
    this.skippedOutOfRange = 0;
    this.frontier = null; // oldest post date reached (ISO), for timeline / single-window progress
    this.finishReason = null;
    this.lastError = null;
    this.startedAt = null;
    this.updatedAt = null;

    this._running = false;
    this._pauseRequested = false;
    this._stopRequested = false;
    this._abort = null;
    const { start, end } = rangeBounds(this.settings.startDate, this.settings.endDate);
    this._start = start;
    this._end = end;
  }

  attach({ client, budget }) {
    this.client = client;
    this.budget = budget;
  }

  get tweetList() {
    return [...this.tweets.values()].sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0));
  }

  get windowsDone() { return this.windows.filter((w) => w.done).length; }

  get canResume() {
    return this.status === STATUS.PAUSED || this.status === STATUS.IDLE;
  }

  _emit(type, payload = {}) {
    this.updatedAt = new Date().toISOString();
    try { this.onEvent(type, { harvester: this, ...payload }); } catch (e) { /* UI errors must not break the run */ }
  }

  _setStatus(status) {
    this.status = status;
    this._emit('status', { status });
  }

  _log(message, level = 'info') { this._emit('log', { message, level }); }

  /** Starts or resumes the run. Resolves when the run pauses, stops, finishes or fails. */
  async run() {
    if (this._running) return;
    if (![STATUS.IDLE, STATUS.PAUSED].includes(this.status)) return;
    if (!this.client || !this.budget) throw new Error('Harvester has no client attached.');
    this._running = true;
    this._pauseRequested = false;
    this._stopRequested = false;
    this.lastError = null;
    this._abort = new AbortController();
    if (!this.startedAt) this.startedAt = new Date().toISOString();
    this._setStatus(STATUS.RUNNING);
    try {
      if (!this.profile) {
        const ok = await this._guard(() => this._resolveProfile());
        if (!ok) return;
      }
      for (;;) {
        if (this._stopRequested) { this._finish(STATUS.STOPPED, 'stopped'); return; }
        if (this._pauseRequested) { this._setStatus(STATUS.PAUSED); this._log('Paused.'); return; }
        if (this.windowIndex >= this.windows.length) { this._finish(STATUS.FINISHED, 'complete'); return; }
        if (this.budget.remaining <= 0) { this._finish(STATUS.FINISHED, 'budget'); return; }
        const ok = await this._guard(() => this._step());
        if (!ok) return;
      }
    } finally {
      this._running = false;
      this._abort = null;
    }
  }

  /** Runs one unit of work; converts failures into pause/stop/finish states. Returns false to end run(). */
  async _guard(fn) {
    try {
      await fn();
      return true;
    } catch (err) {
      if (isAbortError(err) && this._stopRequested) { this._finish(STATUS.STOPPED, 'stopped'); return false; }
      if (err instanceof BudgetExhaustedError) { this._finish(STATUS.FINISHED, 'budget'); return false; }
      const status = err instanceof ApiError ? err.status : 0;
      const fatal = err instanceof ApiError && err.fatal && !this.profile;
      this.lastError = { message: err.message || String(err), status, endpoint: err.endpoint || '', at: new Date().toISOString() };
      this._log(this.lastError.message, 'error');
      if (fatal) {
        this.finishReason = 'failed';
        this._setStatus(STATUS.FAILED);
      } else {
        this._setStatus(STATUS.PAUSED);
      }
      this._emit('error', { error: this.lastError, fatal });
      return false;
    }
  }

  pause() {
    if (this.status === STATUS.RUNNING) {
      this._pauseRequested = true;
      this._setStatus(STATUS.PAUSING);
      this._log('Pausing after the current request.');
    }
  }

  stop() {
    if (this.status === STATUS.RUNNING || this.status === STATUS.PAUSING) {
      this._stopRequested = true;
      this._setStatus(STATUS.STOPPING);
      if (this._abort) this._abort.abort();
    } else if (this.status === STATUS.PAUSED || this.status === STATUS.IDLE) {
      this._finish(STATUS.STOPPED, 'stopped');
    }
  }

  _finish(status, reason) {
    this.finishReason = reason;
    const messages = {
      complete: `Finished. ${this.tweets.size} posts collected.`,
      budget: `Request limit reached. ${this.tweets.size} posts collected; results are kept.`,
      stopped: `Stopped. ${this.tweets.size} posts kept.`,
    };
    this._log(messages[reason] || `Ended: ${reason}`);
    this._setStatus(status);
    this._emit('finished', { reason });
  }

  async _resolveProfile() {
    this._log(`Looking up @${this.settings.handle}.`);
    const data = await this.client.info({ username: this.settings.handle }, { signal: this._abort.signal });
    if (!data || data.id == null) throw new ApiError('Sorsa returned no profile for this handle.', { status: 404, endpoint: '/info', fatal: true });
    if (data.protected) {
      throw new ApiError('This account is protected. Only public accounts can be researched.', { status: 403, endpoint: '/info', fatal: true });
    }
    this.profile = {
      id: String(data.id),
      username: data.username || this.settings.handle,
      display_name: data.display_name ?? null,
      created_at: parseXDate(data.created_at)?.toISOString() ?? null,
      tweets_count: numOrNull(data.tweets_count),
      pinned_tweet_ids: Array.isArray(data.pinned_tweet_ids) ? data.pinned_tweet_ids.map(String) : [],
    };
    this._log(`Found @${this.profile.username} (user ID ${this.profile.id}).`);

    // Skip windows that end before the account existed: they cannot contain posts.
    if (this.profile.created_at && this.settings.mode !== 'timeline') {
      const created = this.profile.created_at.slice(0, 10);
      let skipped = 0;
      for (const w of this.windows) {
        if (!w.done && w.until < created) { w.done = true; w.note = 'before account creation'; skipped += 1; }
      }
      if (skipped) this._log(`Skipped ${skipped} window(s) before the account was created (${created}).`);
      while (this.windowIndex < this.windows.length && this.windows[this.windowIndex].done) this.windowIndex += 1;
    }
    this._emit('profile', { profile: this.profile });
    this._emit('progress');
  }

  async _step() {
    if (this.settings.mode === 'timeline') return this._timelineStep();
    return this._searchStep();
  }

  async _searchStep() {
    const w = this.windows[this.windowIndex];
    const body = {
      query: buildSearchQuery(this.profile.username, w, this.settings),
      order: 'latest',
    };
    if (w.cursor) body.next_cursor = w.cursor;
    const data = await this.client.searchTweets(body, { signal: this._abort.signal });
    const list = Array.isArray(data.tweets) ? data.tweets : [];
    const { added } = this._ingest(list);
    w.pages += 1;
    w.found += added;
    const next = data.next_cursor == null ? '' : String(data.next_cursor);

    if (list.length === 0) w.emptyPages += 1; else w.emptyPages = 0;
    if (list.length > 0 && added === 0) w.stalePages += 1; else if (added > 0) w.stalePages = 0;

    let endReason = null;
    if (!next) endReason = 'no more pages';
    else if (next === w.cursor) endReason = 'cursor did not advance';
    else if (w.emptyPages >= 2) endReason = 'two empty pages';
    else if (w.stalePages >= 3) endReason = 'three pages with no new posts';

    this._log(`${w.label}: page ${w.pages}, ${list.length} returned, ${added} new.`);
    if (endReason) {
      w.done = true;
      w.cursor = null;
      w.note = endReason;
      this.windowIndex += 1;
      this._log(`${w.label} done (${endReason}): ${w.found} posts.`);
    } else {
      w.cursor = next;
    }
    this._emit('progress');
  }

  async _timelineStep() {
    const w = this.windows[0];
    const body = {
      user_id: this.profile.id,
      type: 'posts',
      with_replies: !!this.settings.includeReplies,
    };
    if (w.cursor) body.next_cursor = w.cursor;
    const data = await this.client.userTweets(body, { signal: this._abort.signal });
    const list = Array.isArray(data.tweets) ? data.tweets : [];
    const { added, oldestNonPinned } = this._ingest(list);
    w.pages += 1;
    w.found += added;
    const next = data.next_cursor == null ? '' : String(data.next_cursor);
    if (list.length === 0) w.emptyPages += 1; else w.emptyPages = 0;

    let endReason = null;
    if (oldestNonPinned && oldestNonPinned < this._start) endReason = 'reached the start date';
    else if (!next) endReason = 'no more pages';
    else if (next === w.cursor) endReason = 'cursor did not advance';
    else if (w.emptyPages >= 2) endReason = 'two empty pages';

    this._log(`Timeline page ${w.pages}: ${list.length} returned, ${added} new in range.`);
    if (endReason) {
      w.done = true;
      w.cursor = null;
      w.note = endReason;
      this.windowIndex = 1;
      this._log(`Timeline scan done (${endReason}).`);
    } else {
      w.cursor = next;
    }
    this._emit('progress');
  }

  _ingest(list) {
    let added = 0;
    let oldestNonPinned = null;
    const pinned = new Set(this.profile?.pinned_tweet_ids || []);
    for (const t of list) {
      if (!t || t.id == null) continue;
      const id = String(t.id);
      const date = parseXDate(t.created_at);
      if (date && !pinned.has(id)) {
        if (!oldestNonPinned || date < oldestNonPinned) oldestNonPinned = date;
        const iso = date.toISOString();
        if (!this.frontier || iso < this.frontier) this.frontier = iso;
      }
      if (this.profile?.id && t.user?.id != null && String(t.user.id) !== this.profile.id) continue;
      if (!date || date < this._start || date > this._end) { this.skippedOutOfRange += 1; continue; }
      const rec = normalizeTweet(t, this.profile?.username || this.settings.handle, date);
      if (!this.settings.includeRetweets && rec.type === 'retweet') continue;
      if (!this.settings.includeReplies && rec.type === 'reply') continue;
      if (this.tweets.has(id)) { this.duplicates += 1; continue; }
      this.tweets.set(id, rec);
      added += 1;
    }
    return { added, oldestNonPinned };
  }

  snapshot() {
    return {
      version: SNAPSHOT_VERSION,
      settings: this.settings,
      status: this.status,
      profile: this.profile,
      windows: this.windows,
      windowIndex: this.windowIndex,
      tweets: [...this.tweets.values()],
      duplicates: this.duplicates,
      skippedOutOfRange: this.skippedOutOfRange,
      frontier: this.frontier,
      finishReason: this.finishReason,
      lastError: this.lastError,
      budgetUsed: this.budget ? this.budget.used : 0,
      budgetMax: this.budget ? this.budget.max : 0,
      startedAt: this.startedAt,
      savedAt: new Date().toISOString(),
    };
  }

  static fromSnapshot(snap, { onEvent } = {}) {
    if (!snap || snap.version !== SNAPSHOT_VERSION) throw new Error('Unsupported saved session.');
    const h = new Harvester({ settings: snap.settings, onEvent });
    h.profile = snap.profile;
    h.windows = snap.windows;
    h.windowIndex = snap.windowIndex;
    h.tweets = new Map((snap.tweets || []).map((t) => [t.id, t]));
    h.duplicates = snap.duplicates || 0;
    h.skippedOutOfRange = snap.skippedOutOfRange || 0;
    h.frontier = snap.frontier || null;
    h.finishReason = snap.finishReason || null;
    h.lastError = snap.lastError || null;
    h.startedAt = snap.startedAt || null;
    const ended = [STATUS.FINISHED, STATUS.STOPPED, STATUS.FAILED].includes(snap.status);
    h.status = ended ? snap.status : STATUS.PAUSED;
    return h;
  }
}
