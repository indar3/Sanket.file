// Username history from publicly documented sources:
//  1. Sorsa GET /about (X's own username_change_count and last_username_change_at)
//  2. Internet Archive Wayback Machine captures of user-ID URLs (ID-linked, so they belong to this account)
//  3. Wayback captures of profile pages under each handle (corroboration only; a handle can be reused)
import { isAbortError, sleep, waybackDate } from './utils.js';
import { BudgetExhaustedError } from './sorsa-client.js';

export const VERIFICATION = {
  LIVE: 'verified-live',
  ARCHIVE_ID: 'verified-archive',
  UNVERIFIED: 'unverified',
};

export const VERIFICATION_LABELS = {
  [VERIFICATION.LIVE]: 'Verified: current handle (live X data via Sorsa)',
  [VERIFICATION.ARCHIVE_ID]: 'Verified: archived capture tied to the user ID',
  [VERIFICATION.UNVERIFIED]: 'Unverified: handle page archived, not tied to the user ID',
};

export class WaybackClient {
  constructor({ proxyUrl = '/api/wayback', fetchImpl = (...a) => fetch(...a), sleepImpl = sleep, spacingMs = 300 } = {}) {
    this.proxyUrl = proxyUrl;
    this.fetchImpl = fetchImpl;
    this.sleepImpl = sleepImpl;
    this.spacingMs = spacingMs;
  }

  async _post(payload, signal) {
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const res = await this.fetchImpl(this.proxyUrl, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload), signal,
        });
        const data = await res.json().catch(() => null);
        if (res.ok && data) {
          if (this.spacingMs) await this.sleepImpl(this.spacingMs, signal);
          return data;
        }
        lastErr = new Error((data && data.error) || `Archive proxy returned ${res.status}`);
        if (res.status < 500) break;
      } catch (e) {
        if (isAbortError(e)) throw e;
        lastErr = e;
      }
      await this.sleepImpl(1500, signal);
    }
    throw lastErr || new Error('Archive lookup failed.');
  }

  /** Returns [{timestamp, original, statuscode, mimetype}] */
  async cdx(params, signal) {
    const data = await this._post({ action: 'cdx', params }, signal);
    return Array.isArray(data.rows) ? data.rows : [];
  }

  /** Returns {kind, handle, method, target} for one archived capture. */
  async resolve(timestamp, url, signal) {
    return this._post({ action: 'resolve', timestamp, url }, signal);
  }
}

export function idLinkedUrls(userId) {
  const id = String(userId);
  return [
    { url: `twitter.com/intent/user?user_id=${id}`, test: new RegExp(`intent/user\\?(?:.*&)?user_id=${id}(?:&|$)`, 'i') },
    { url: `twitter.com/i/user/${id}`, test: new RegExp(`/i/user/${id}(?:[/?#]|$)`, 'i') },
    { url: `twitter.com/account/redirect_by_id?id=${id}`, test: new RegExp(`redirect_by_id\\?(?:.*&)?id=${id}(?:&|$)`, 'i') },
    { url: `twitter.com/account/redirect_by_id/${id}`, test: new RegExp(`redirect_by_id/${id}(?:[/?#]|$)`, 'i') },
  ];
}

/** Picks up to n captures spread evenly over time, always keeping the first and last. */
export function sampleEvenly(items, n) {
  if (items.length <= n) return items.slice();
  const out = [];
  const step = (items.length - 1) / (n - 1);
  const seen = new Set();
  for (let i = 0; i < n; i += 1) {
    const idx = Math.round(i * step);
    if (!seen.has(idx)) { seen.add(idx); out.push(items[idx]); }
  }
  return out;
}

export function archiveLink(timestamp, original) {
  const target = /^https?:\/\//i.test(original) ? original : `https://${original}`;
  return `https://web.archive.org/web/${timestamp}/${target}`;
}

/**
 * @returns {Promise<object>} history result (see README for the shape)
 */
export async function lookupUsernameHistory({
  client, wayback, profile, maxSnapshots = 16, signal, onProgress = () => {},
}) {
  const result = {
    userId: profile.id,
    currentHandle: profile.username,
    about: null,
    aboutError: null,
    entries: [],
    notes: [],
    archiveErrors: [],
    capturesChecked: 0,
    checkedAt: null,
    complete: false,
  };
  const step = (message) => onProgress({ message, result });

  // 1. X's About metadata via Sorsa (1 request)
  step('Reading X account metadata.');
  try {
    const about = await client.about({ user_id: profile.id }, { signal });
    result.about = {
      username_change_count: typeof about.username_change_count === 'number' ? about.username_change_count : null,
      last_username_change_at: about.last_username_change_at ?? null,
      country: about.country ?? null,
      source: 'Sorsa API GET /about (X account About section)',
    };
  } catch (e) {
    if (isAbortError(e)) throw e;
    result.aboutError = e instanceof BudgetExhaustedError
      ? 'Skipped: no requests left in the limit for this run.'
      : (e.message || String(e));
  }

  // 2. ID-linked archive captures
  const handles = new Map(); // lower -> entry
  const ensure = (h) => {
    const key = h.toLowerCase();
    if (!handles.has(key)) {
      handles.set(key, { handle: h, idCaptures: [], profileCaptures: null, evidence: [] });
    }
    return handles.get(key);
  };
  ensure(profile.username);

  const captures = [];
  for (const { url, test } of idLinkedUrls(profile.id)) {
    step(`Searching the Wayback Machine for ${url}.`);
    try {
      const rows = await wayback.cdx({
        url, matchType: 'prefix', fl: 'timestamp,original,statuscode,mimetype',
        filter: 'statuscode:[23]..', collapse: 'timestamp:6', limit: '500',
      }, signal);
      for (const r of rows) if (test.test(r.original)) captures.push(r);
    } catch (e) {
      if (isAbortError(e)) throw e;
      result.archiveErrors.push(`Archive index lookup failed for ${url}: ${e.message}`);
    }
  }
  captures.sort((a, b) => (a.timestamp < b.timestamp ? -1 : 1));
  const sample = sampleEvenly(captures, maxSnapshots);

  for (let i = 0; i < sample.length; i += 1) {
    const c = sample[i];
    step(`Reading archived capture ${i + 1} of ${sample.length} (${waybackDate(c.timestamp)}).`);
    try {
      const r = await wayback.resolve(c.timestamp, c.original, signal);
      result.capturesChecked += 1;
      if (r && r.handle) {
        const entry = ensure(r.handle);
        if (r.handle !== entry.handle && c.timestamp > (entry.idCaptures.at(-1)?.timestamp || '')) entry.handle = r.handle;
        entry.idCaptures.push({ timestamp: c.timestamp, original: c.original, method: r.method || r.kind });
      }
    } catch (e) {
      if (isAbortError(e)) throw e;
      result.archiveErrors.push(`Could not read the capture from ${waybackDate(c.timestamp)}: ${e.message}`);
    }
  }

  // 3. Profile-page captures for each documented handle (corroboration)
  for (const entry of handles.values()) {
    step(`Checking archived profile pages for @${entry.handle}.`);
    try {
      const rows = await wayback.cdx({
        url: `twitter.com/${entry.handle}`, fl: 'timestamp,original,statuscode',
        filter: 'statuscode:200', collapse: 'timestamp:6', limit: '1000',
      }, signal);
      rows.sort((a, b) => (a.timestamp < b.timestamp ? -1 : 1));
      entry.profileCaptures = rows.length
        ? { count: rows.length, first: rows[0], last: rows[rows.length - 1] }
        : { count: 0, first: null, last: null };
    } catch (e) {
      if (isAbortError(e)) throw e;
      result.archiveErrors.push(`Profile page lookup failed for @${entry.handle}: ${e.message}`);
    }
  }

  // 4. Build entries
  const currentKey = profile.username.toLowerCase();
  for (const [key, e] of handles) {
    const isCurrent = key === currentKey;
    const idFirst = e.idCaptures[0]?.timestamp || null;
    const idLast = e.idCaptures.at(-1)?.timestamp || null;
    const evidence = [];
    if (isCurrent) {
      evidence.push({ label: 'Live profile on X', url: `https://x.com/${e.handle}`, timestamp: null });
    }
    if (e.idCaptures.length) {
      const first = e.idCaptures[0];
      evidence.push({ label: `ID-linked capture, ${waybackDate(first.timestamp)}`, url: archiveLink(first.timestamp, first.original), timestamp: first.timestamp });
      if (e.idCaptures.length > 1) {
        const last = e.idCaptures.at(-1);
        evidence.push({ label: `ID-linked capture, ${waybackDate(last.timestamp)}`, url: archiveLink(last.timestamp, last.original), timestamp: last.timestamp });
      }
    }
    const pc = e.profileCaptures;
    if (pc && pc.count) {
      evidence.push({ label: `Profile page, earliest capture ${waybackDate(pc.first.timestamp)}`, url: archiveLink(pc.first.timestamp, pc.first.original), timestamp: pc.first.timestamp });
      if (pc.count > 1) evidence.push({ label: `Profile page, latest capture ${waybackDate(pc.last.timestamp)}`, url: archiveLink(pc.last.timestamp, pc.last.original), timestamp: pc.last.timestamp });
    }

    let status;
    let detail;
    if (isCurrent) {
      status = VERIFICATION.LIVE;
      detail = e.idCaptures.length
        ? `Confirmed by Sorsa /info and by ${e.idCaptures.length} archived capture(s) tied to user ID ${profile.id}.`
        : `Confirmed by Sorsa /info for user ID ${profile.id}. Archived profile pages under this handle may predate the account's use of it.`;
    } else if (e.idCaptures.length) {
      status = VERIFICATION.ARCHIVE_ID;
      detail = `${e.idCaptures.length} archived capture(s) of a user-ID URL for ${profile.id} resolved to @${e.handle}.`
        + (pc && pc.count ? ` ${pc.count} profile-page capture month(s) under this handle corroborate it.` : '');
    } else {
      status = VERIFICATION.UNVERIFIED;
      detail = 'Only profile-page captures exist; they cannot prove the handle belonged to this account.';
    }
    const dates = [idFirst, idLast].filter(Boolean);
    result.entries.push({
      handle: e.handle,
      role: isCurrent ? 'current' : 'former',
      firstSeen: dates.length ? waybackDate(dates[0]) : (pc?.first ? waybackDate(pc.first.timestamp) : null),
      lastSeen: dates.length ? waybackDate(dates.at(-1)) : (pc?.last ? waybackDate(pc.last.timestamp) : null),
      idLinkedCaptures: e.idCaptures.length,
      profileCaptureMonths: pc ? pc.count : null,
      evidence,
      status,
      statusLabel: VERIFICATION_LABELS[status],
      statusDetail: detail,
    });
  }
  result.entries.sort((a, b) => {
    if (a.role !== b.role) return a.role === 'current' ? -1 : 1;
    return (b.lastSeen || '').localeCompare(a.lastSeen || '');
  });

  // 5. Notes comparing sources
  const former = result.entries.filter((x) => x.role === 'former');
  if (!captures.length) {
    result.notes.push(`The Wayback Machine has no captures of URLs tied to user ID ${profile.id}, so former handles cannot be documented from the archive.`);
  }
  const count = result.about?.username_change_count;
  if (typeof count === 'number') {
    if (count === 0 && former.length) {
      result.notes.push('X reports no username changes, but archived captures tied to the user ID show another handle. X may only count recent changes; review the linked captures.');
    } else if (count > former.length) {
      result.notes.push(`X reports ${count} username change(s); ${former.length} former handle(s) are documented in archived records. The rest are not publicly documented here.`);
    } else if (count > 0) {
      result.notes.push(`X reports ${count} username change(s); archived records document ${former.length} former handle(s).`);
    }
  }
  if (result.about?.last_username_change_at) {
    result.notes.push(`X reports the most recent username change on ${result.about.last_username_change_at.slice(0, 10)}.`);
  }

  result.checkedAt = new Date().toISOString();
  result.complete = true;
  step('Username history lookup finished.');
  return result;
}
