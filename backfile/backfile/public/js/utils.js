// Shared, DOM-free helpers. Imported by the browser app and by the Node test suite.

// Paths on twitter.com / x.com that are not user handles.
export const RESERVED_PATHS = new Set([
  'i', 'intent', 'account', 'home', 'login', 'logout', 'signup', 'search', 'explore',
  'hashtag', 'settings', 'share', 'messages', 'notifications', 'compose', 'tos',
  'privacy', 'about', 'download', 'oauth', 'web', 'status', 'statuses', 'mobile',
  'who_to_follow', 'welcome', 'help', 'jobs', 'following', 'followers', 'lists',
]);

const HANDLE_RE = /^[A-Za-z0-9_]{1,15}$/;
const PROFILE_URL_RE =
  /^(?:https?:\/\/)?(?:www\.|mobile\.)?(?:twitter|x)\.com\/(?:#!\/)?@?([A-Za-z0-9_]{1,15})\/?(?:[?#].*)?$/i;

/**
 * Accepts "@handle", "handle" or a profile URL and returns the bare handle,
 * or null when the input is not a valid X handle.
 */
export function normalizeHandle(input) {
  if (typeof input !== 'string') return null;
  let s = input.trim();
  if (!s) return null;
  const m = s.match(PROFILE_URL_RE);
  if (m) s = m[1];
  else s = s.replace(/^@+/, '');
  if (!HANDLE_RE.test(s)) return null;
  if (RESERVED_PATHS.has(s.toLowerCase())) return null;
  return s;
}

const MONTHS = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
const X_DATE_RE = /^[A-Za-z]{3} ([A-Za-z]{3}) (\d{1,2}) (\d{2}):(\d{2}):(\d{2}) ([+-])(\d{2})(\d{2}) (\d{4})$/;

/**
 * Parses X's date format ("Tue Nov 17 20:23:27 +0000 2026", as documented by Sorsa)
 * without relying on engine-specific Date parsing. Falls back to ISO 8601.
 */
export function parseXDate(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number') {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const s = String(value).trim();
  const m = s.match(X_DATE_RE);
  if (m) {
    const month = MONTHS[m[1]];
    if (month === undefined) return null;
    const sign = m[6] === '-' ? -1 : 1;
    const offsetMin = sign * (Number(m[7]) * 60 + Number(m[8]));
    const utc = Date.UTC(Number(m[9]), month, Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]));
    return new Date(utc - offsetMin * 60000);
  }
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) {
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}

/** "YYYY-MM-DD" -> Date at 00:00:00 UTC, or null. */
export function parseISODateUTC(iso) {
  if (typeof iso !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
  const [y, mo, d] = iso.split('-').map(Number);
  const date = new Date(Date.UTC(y, mo - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d) return null;
  return date;
}

/** Date -> "YYYY-MM-DD" in UTC. */
export function toISODate(date) {
  return date.toISOString().slice(0, 10);
}

export function addDaysISO(iso, days) {
  const d = parseISODateUTC(iso);
  d.setUTCDate(d.getUTCDate() + days);
  return toISODate(d);
}

/** Inclusive range bounds as Date objects. */
export function rangeBounds(startISO, endISO) {
  const start = parseISODateUTC(startISO);
  const endDay = parseISODateUTC(endISO);
  const end = new Date(endDay.getTime() + 86400000 - 1); // 23:59:59.999 UTC
  return { start, end };
}

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July',
  'August', 'September', 'October', 'November', 'December'];

export function monthLabel(year, monthIndex) {
  return `${MONTH_NAMES[monthIndex]} ${year}`;
}

/** Calendar months touched by the range, as [{key:"2015-01", year, month}] */
export function monthsInRange(startISO, endISO) {
  const start = parseISODateUTC(startISO);
  const end = parseISODateUTC(endISO);
  const out = [];
  let y = start.getUTCFullYear();
  let m = start.getUTCMonth();
  while (y < end.getUTCFullYear() || (y === end.getUTCFullYear() && m <= end.getUTCMonth())) {
    out.push({ key: `${y}-${String(m + 1).padStart(2, '0')}`, year: y, month: m });
    m += 1;
    if (m > 11) { m = 0; y += 1; }
  }
  return out;
}

/**
 * Splits the inclusive date range into search windows.
 * X's `until:` operator is exclusive, so each window carries untilExclusive = last day + 1.
 */
export function buildWindows(startISO, endISO, monthly = true) {
  if (!monthly) {
    return [{
      id: `${startISO}_${endISO}`, label: 'Full range', monthKey: null,
      since: startISO, until: endISO, untilExclusive: addDaysISO(endISO, 1),
    }];
  }
  return monthsInRange(startISO, endISO).map(({ key, year, month }) => {
    const monthStart = toISODate(new Date(Date.UTC(year, month, 1)));
    const monthEnd = toISODate(new Date(Date.UTC(year, month + 1, 0)));
    const since = monthStart < startISO ? startISO : monthStart;
    const until = monthEnd > endISO ? endISO : monthEnd;
    return {
      id: key, label: monthLabel(year, month), monthKey: key,
      since, until, untilExclusive: addDaysISO(until, 1),
    };
  });
}

export function buildSearchQuery(handle, window, { includeReplies = true, includeRetweets = false } = {}) {
  const parts = [`from:${handle}`, `since:${window.since}`, `until:${window.untilExclusive}`];
  if (!includeReplies) parts.push('-filter:replies');
  if (includeRetweets) parts.push('include:nativeretweets');
  return parts.join(' ');
}

/** Promise-based sleep that rejects with AbortError when the signal aborts. */
export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(abortError()); return; }
    const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    function onAbort() { clearTimeout(t); reject(abortError()); }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function abortError() {
  const e = new Error('The operation was aborted.');
  e.name = 'AbortError';
  return e;
}

export function isAbortError(e) {
  return e && (e.name === 'AbortError');
}

/** "2015-03-04 18:22 UTC" */
export function formatUTC(iso) {
  if (!iso) return '';
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

/** Wayback "20150304182200" -> "2015-03-04" */
export function waybackDate(ts) {
  if (!ts || ts.length < 8) return '';
  return `${ts.slice(0, 4)}-${ts.slice(4, 6)}-${ts.slice(6, 8)}`;
}
