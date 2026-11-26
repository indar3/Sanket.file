// Browser client for the Sorsa API v3, routed through this site's Netlify proxy (/api/sorsa).
// Endpoints, methods and fields follow https://api.sorsa.io/v3/static/sorsa_api_v3_documentation_en.txt
import { sleep as defaultSleep, isAbortError } from './utils.js';

export class BudgetExhaustedError extends Error {
  constructor(max) {
    super(`The request limit of ${max} has been reached.`);
    this.name = 'BudgetExhaustedError';
  }
}

export class ApiError extends Error {
  constructor(message, { status = 0, endpoint = '', retryable = false, fatal = false } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.endpoint = endpoint;
    this.retryable = retryable;
    this.fatal = fatal;
  }
}

/**
 * Counts every Sorsa API attempt (including retries), because Sorsa bills one request
 * per call. take() throws before a call would exceed the limit.
 */
export class RequestBudget {
  constructor(max, used = 0) {
    this.max = Math.max(0, Math.floor(max));
    this.used = Math.max(0, Math.floor(used));
    this.onChange = null;
  }
  get remaining() { return Math.max(0, this.max - this.used); }
  take() {
    if (this.used >= this.max) throw new BudgetExhaustedError(this.max);
    this.used += 1;
    if (this.onChange) this.onChange(this);
  }
}

export function describeHttpError(status, upstreamMessage) {
  const detail = upstreamMessage ? ` (${upstreamMessage})` : '';
  switch (status) {
    case 400: return `Sorsa rejected the request parameters${detail}.`;
    case 401: return `The API key was rejected${detail}. Check the key, then resume.`;
    case 403: return `Sorsa refused the request${detail}. The key's request quota may be used up, the subscription may have expired, or the account is protected.`;
    case 404: return `Not found${detail}. The account may not exist, or it was suspended or deleted.`;
    case 405: return 'The proxy rejected the request method.';
    case 429: return 'Rate limited by Sorsa (more than 20 requests per second).';
    case 502: case 503: case 504: return `The proxy could not get a timely answer from Sorsa${detail}.`;
    default:
      if (status >= 500) return `Sorsa returned a server error ${status}${detail}.`;
      return `Unexpected response ${status}${detail}.`;
  }
}

export class SorsaClient {
  constructor({
    apiKey,
    budget,
    proxyUrl = '/api/sorsa',
    fetchImpl = (...args) => fetch(...args),
    sleepImpl = defaultSleep,
    maxRetries = 3,
    backoffMs = [1000, 2000, 4000],
    onRetry = null,
  }) {
    if (!budget) throw new Error('SorsaClient requires a RequestBudget.');
    this.apiKey = apiKey;
    this.budget = budget;
    this.proxyUrl = proxyUrl;
    this.fetchImpl = fetchImpl;
    this.sleepImpl = sleepImpl;
    this.maxRetries = maxRetries;
    this.backoffMs = backoffMs;
    this.onRetry = onRetry;
  }

  setApiKey(key) { this.apiKey = key; }

  async call(endpoint, { method = 'GET', query = null, body = null, signal } = {}) {
    if (!this.apiKey) throw new ApiError('Enter an API key.', { status: 401, endpoint });
    let attempt = 0;
    for (;;) {
      this.budget.take();
      let res;
      try {
        res = await this.fetchImpl(this.proxyUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Sorsa-Api-Key': this.apiKey },
          body: JSON.stringify({ endpoint, method, query, body }),
          signal,
        });
      } catch (err) {
        if (isAbortError(err)) throw err;
        if (attempt < this.maxRetries && this.budget.remaining > 0) {
          await this._backoff(attempt, endpoint, 'network error', signal);
          attempt += 1;
          continue;
        }
        throw new ApiError('Network error: the proxy could not be reached. Check the connection, then resume.',
          { status: 0, endpoint, retryable: true });
      }

      const text = await res.text();
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch { data = null; }

      if (res.ok) {
        if (data === null || typeof data !== 'object') {
          throw new ApiError('Sorsa returned a response that is not valid JSON.', { status: res.status, endpoint, retryable: true });
        }
        return data;
      }

      const retryable = res.status === 429 || res.status >= 500;
      if (retryable && attempt < this.maxRetries && this.budget.remaining > 0) {
        await this._backoff(attempt, endpoint, `HTTP ${res.status}`, signal);
        attempt += 1;
        continue;
      }
      const msg = data && typeof data.message === 'string' ? data.message : '';
      throw new ApiError(describeHttpError(res.status, msg), {
        status: res.status, endpoint, retryable, fatal: res.status === 404,
      });
    }
  }

  async _backoff(attempt, endpoint, reason, signal) {
    const wait = this.backoffMs[Math.min(attempt, this.backoffMs.length - 1)];
    if (this.onRetry) this.onRetry({ endpoint, reason, attempt: attempt + 1, waitMs: wait });
    await this.sleepImpl(wait, signal);
  }

  // GET /info — exactly one of user_link, username, user_id
  info(identifier, opts) { return this.call('/info', { method: 'GET', query: identifier, ...opts }); }
  // GET /about — exactly one of user_link, username, user_id
  about(identifier, opts) { return this.call('/about', { method: 'GET', query: identifier, ...opts }); }
  // POST /search-tweets — { query, order, next_cursor }
  searchTweets(body, opts) { return this.call('/search-tweets', { method: 'POST', body, ...opts }); }
  // POST /user-tweets — { user_id|username|user_link, type, with_replies, next_cursor }
  userTweets(body, opts) { return this.call('/user-tweets', { method: 'POST', body, ...opts }); }
  // GET /key-usage-info
  keyUsage(opts) { return this.call('/key-usage-info', { method: 'GET', ...opts }); }
}
