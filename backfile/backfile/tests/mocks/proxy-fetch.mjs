// Routes the browser modules' same-origin calls (/api/sorsa, /api/wayback) into the real
// Netlify function handlers, whose own outbound fetch is served by the upstream mock.
import { handler as sorsaHandler } from '../../netlify/functions/sorsa.mjs';
import { handler as waybackHandler } from '../../netlify/functions/wayback.mjs';

export function installUpstream(mock) {
  const original = globalThis.fetch;
  globalThis.fetch = mock.fetch;
  return () => { globalThis.fetch = original; };
}

export function createProxyFetch({ onCall } = {}) {
  return async function proxyFetch(url, init = {}) {
    if (init.signal?.aborted) { const e = new Error('aborted'); e.name = 'AbortError'; throw e; }
    const event = {
      httpMethod: init.method || 'GET',
      headers: Object.fromEntries(Object.entries(init.headers || {}).map(([k, v]) => [k.toLowerCase(), v])),
      body: init.body ?? null,
      isBase64Encoded: false,
    };
    const path = String(url);
    let res;
    if (path === '/api/sorsa') res = await sorsaHandler(event);
    else if (path === '/api/wayback') res = await waybackHandler(event);
    else throw new TypeError(`fetch failed: ${path}`);
    if (onCall) onCall(path, JSON.parse(init.body || '{}'));
    if (init.signal?.aborted) { const e = new Error('aborted'); e.name = 'AbortError'; throw e; }
    return new Response(res.body, { status: res.statusCode, headers: res.headers });
  };
}
