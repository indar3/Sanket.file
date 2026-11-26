// Netlify Function: same-origin proxy to the Sorsa API v3.
// The browser sends the user's key in the X-Sorsa-Api-Key header; it is forwarded as the
// documented `ApiKey` header and never logged, stored or returned.

export const SORSA_BASE = 'https://api.sorsa.io/v3';

// Only the endpoints this app uses, with their documented HTTP methods.
export const ALLOWED_ENDPOINTS = {
  '/info': 'GET',
  '/about': 'GET',
  '/search-tweets': 'POST',
  '/user-tweets': 'POST',
  '/key-usage-info': 'GET',
};

const UPSTREAM_TIMEOUT_MS = 9000; // stay under Netlify's default 10 s function limit

const JSON_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

function reply(statusCode, payload) {
  return { statusCode, headers: JSON_HEADERS, body: typeof payload === 'string' ? payload : JSON.stringify(payload) };
}

function header(headers, name) {
  if (!headers) return undefined;
  const want = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === want) return v;
  return undefined;
}

function buildQuery(query) {
  const params = new URLSearchParams();
  if (query && typeof query === 'object') {
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined || v === null || v === '') continue;
      if (!/^[a-z_]{1,40}$/.test(k)) continue;
      if (Array.isArray(v)) v.forEach((item) => params.append(k, String(item)));
      else params.append(k, String(v));
    }
  }
  const s = params.toString();
  return s ? `?${s}` : '';
}

export async function handler(event) {
  if (event.httpMethod !== 'POST') return reply(405, { message: 'Use POST.' });

  const apiKey = header(event.headers, 'x-sorsa-api-key');
  if (!apiKey || typeof apiKey !== 'string' || apiKey.length > 512 || /[\r\n]/.test(apiKey)) {
    return reply(401, { message: 'Missing or malformed API key.' });
  }

  let payload;
  try {
    const raw = event.isBase64Encoded ? Buffer.from(event.body || '', 'base64').toString('utf8') : (event.body || '');
    if (raw.length > 20000) return reply(413, { message: 'Request too large.' });
    payload = JSON.parse(raw);
  } catch {
    return reply(400, { message: 'Request body must be JSON.' });
  }

  const { endpoint, method, query, body } = payload || {};
  const allowedMethod = ALLOWED_ENDPOINTS[endpoint];
  if (!allowedMethod) return reply(400, { message: 'Endpoint not allowed by this proxy.' });
  if (method && method !== allowedMethod) return reply(400, { message: `${endpoint} requires ${allowedMethod}.` });

  const url = `${SORSA_BASE}${endpoint}${allowedMethod === 'GET' ? buildQuery(query) : ''}`;
  const init = {
    method: allowedMethod,
    headers: { ApiKey: apiKey, Accept: 'application/json' },
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
  };
  if (allowedMethod === 'POST') {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body && typeof body === 'object' ? body : {});
  }

  let upstream;
  try {
    upstream = await fetch(url, init);
  } catch (err) {
    const timedOut = err && (err.name === 'TimeoutError' || err.name === 'AbortError');
    return reply(timedOut ? 504 : 502, { message: timedOut ? 'Sorsa did not respond in time.' : 'Could not reach Sorsa.' });
  }

  const text = await upstream.text();
  try {
    JSON.parse(text);
  } catch {
    return reply(upstream.ok ? 502 : upstream.status,
      { message: `Sorsa returned a non-JSON response (HTTP ${upstream.status}).` });
  }
  return reply(upstream.status, text);
}
