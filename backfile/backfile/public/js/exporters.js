// CSV / JSON export builders. DOM-free.

export const CSV_COLUMNS = [
  ['id', 'tweet_id'],
  ['created_at', 'created_at_utc'],
  ['username', 'username'],
  ['type', 'type'],
  ['text', 'text'],
  ['url', 'url'],
  ['referenced_url', 'referenced_url'],
  ['referenced_text', 'referenced_text'],
  ['in_reply_to_username', 'in_reply_to_username'],
  ['lang', 'lang'],
  ['likes', 'likes'],
  ['retweets', 'retweets'],
  ['replies', 'replies'],
  ['quotes', 'quotes'],
  ['views', 'views'],
];

// Neutralise spreadsheet formula injection without altering ordinary text such as "@user hi".
const FORMULA_RE = /^(?:[=+\t\r]|[-@][A-Za-z0-9_.]*\()/;

export function csvCell(value) {
  if (value === null || value === undefined) return '';
  let s = String(value);
  if (FORMULA_RE.test(s)) s = `'${s}`;
  if (/[",\r\n]/.test(s)) s = `"${s.replace(/"/g, '""')}"`;
  return s;
}

export function toCSV(tweets) {
  const header = CSV_COLUMNS.map(([, name]) => name).join(',');
  const rows = tweets.map((t) => CSV_COLUMNS.map(([key]) => csvCell(t[key])).join(','));
  return `\uFEFF${[header, ...rows].join('\r\n')}\r\n`;
}

export function buildJSONExport({ tweets, profile, settings, history, requestsUsed, requestLimit, finishReason, status }) {
  return {
    generated_at: new Date().toISOString(),
    source: 'Sorsa API v3 (https://api.sorsa.io/v3) via POST /search-tweets or POST /user-tweets',
    account: profile ? {
      user_id: profile.id, username: profile.username, display_name: profile.display_name,
      created_at: profile.created_at,
    } : { username: settings?.handle ?? null },
    query: settings ? {
      start_date: settings.startDate, end_date: settings.endDate, method: settings.mode,
      monthly_windows: settings.monthly, include_replies: settings.includeReplies,
      include_retweets: settings.includeRetweets,
    } : null,
    run: {
      status, finish_reason: finishReason ?? null,
      complete: finishReason === 'complete',
      requests_used: requestsUsed, request_limit: requestLimit,
      post_count: tweets.length,
    },
    username_history: history ?? null,
    posts: tweets,
  };
}

export function exportFilename(handle, start, end, ext) {
  const safe = String(handle || 'account').replace(/[^A-Za-z0-9_]/g, '');
  return `x-${safe}-${start}_to_${end}.${ext}`;
}
