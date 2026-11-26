# Backfile

Backfile is a web app for researching a public X (Twitter) account's posts over a past date range. It uses the [Sorsa API v3](https://api.sorsa.io/v3/static/sorsa_api_v3_documentation_en.txt) and runs on Netlify. It also builds a documented username history from X's account metadata and Internet Archive captures.

## What it does

- Takes a username with or without `@`; a profile URL also works.
- Takes your Sorsa API key in a masked field. The key is never saved.
- Retrieves public posts for a date range. The default is 1 January 2015 to 31 December 2016 (UTC, inclusive).
- Stops at a hard limit of 100 Sorsa requests per run, retries included.
- Pages through results automatically and removes duplicate posts by ID.
- Shows live progress:
  - requests used and left
  - posts collected
  - periods searched
  - a per-month progress strip
- Shows results in a searchable, filterable, sortable table with UTC timestamps, post text and links to the original posts.
- Exports CSV (UTF-8 with BOM; Excel formula injection neutralised) and JSON (with run metadata and username history).
- Builds a username history with source links and a verification status for each handle.
- Has Start, Pause, Resume and Stop controls. Pause takes effect after the current request; Stop aborts it.
- Keeps everything collected so far when an error happens. Progress is saved in the browser (never the key), so a session can be restored after a reload.

## Verified API usage

All endpoints, methods, header names and pagination fields were checked against Sorsa's official LLM-readable documentation (last updated 2026-11-18).

| Purpose | Call | Notes |
|---|---|---|
| Resolve account | `GET /info?username=` | Returns the numeric ID, `protected` flag, `created_at` and `pinned_tweet_ids`. |
| Username change metadata | `GET /about?user_id=` | Returns `username_change_count` and `last_username_change_at`. |
| Historical posts (default) | `POST /search-tweets` `{query, order:"latest", next_cursor}` | Query is `from:HANDLE since:YYYY-MM-DD until:YYYY-MM-DD`. Up to 20 posts per page. |
| Timeline scan (optional) | `POST /user-tweets` `{user_id, type:"posts", with_replies, next_cursor}` | Newest first; stops after passing the start date. |

The remaining API details:

- **Authentication:** the key goes in the `ApiKey` header. Other spellings are rejected by Sorsa.
- **Pagination:** the received `next_cursor` is passed back unchanged. An absent, null or empty cursor means there are no more pages.
- **Exclusive end date:** X's `until:` excludes its date, so each window uses the last day + 1.
- **Retries:** only 429 and 5xx responses are retried, with 1 s, 2 s and 4 s backoff. 400, 401, 403 and 404 are not retried, as the docs advise.
- **Billing:** every call costs one request, so every attempt counts toward the limit.
- **Dates:** X dates (`"Tue Nov 17 20:23:27 +0000 2026"`) are parsed explicitly rather than relying on browser date parsing.
- **IDs:** all IDs are kept as strings.

### Why a proxy?

Sorsa's documentation does not state CORS support, and the build environment could not reach `api.sorsa.io` to test it. To be safe, all requests go through same-origin Netlify Functions, which work whether or not CORS is enabled:

- `/api/sorsa` → `netlify/functions/sorsa.mjs`. This is an allowlist proxy for the 5 endpoints the app uses. It reads the key from the `X-Sorsa-Api-Key` request header and forwards it as `ApiKey`. It never logs, stores or returns the key.
- `/api/wayback` → `netlify/functions/wayback.mjs`. This is a read-only lookup on the Wayback Machine CDX index and archived captures, restricted to twitter.com and x.com URLs.

No credentials are hardcoded anywhere and no environment variables are needed.

## Deploy to Netlify

**Option A: Git (recommended)**
1. Unzip, then push the folder to a GitHub, GitLab or Bitbucket repository.
2. In Netlify, choose **Add new site → Import an existing project** and pick the repository.
3. Leave the build settings as detected; `netlify.toml` sets them:
   - Build command: `npm test` (the mocked test suite; a failing test blocks the deploy)
   - Publish directory: `public`
   - Functions directory: `netlify/functions`
   - Node 20
4. Deploy, open the site URL, enter a handle and your Sorsa key, and press **Start**.

**Option B: Netlify CLI**
```bash
npm install -g netlify-cli
netlify login
netlify init      # or: netlify link
netlify deploy --build --prod
```

Drag-and-drop deploys of only the `public` folder will **not** include the functions. Use Git or the CLI.

## Run locally

Requires Node 18.17 or later. There are no npm dependencies.

```bash
npm test          # 50 tests against mocked Sorsa and Wayback responses
npm run demo      # http://localhost:8888, mock account @archive_demo, key: demo-key
netlify dev       # real functions locally, calling the live Sorsa API with your key
```

`npm run demo` serves the real frontend and runs the real function handlers. Only their outbound requests are answered by deterministic mocks. Use `DELAY_MS=0` for speed or a larger value to watch pause and resume.

## Using the app

1. Enter the account's **current** handle. Former handles may now belong to someone else or nobody.
2. Enter your Sorsa API key. Get one from the [Sorsa dashboard](https://api.sorsa.io/overview/keys); new accounts include 100 free requests.
3. Adjust the dates and request limit if needed.
4. Optionally adjust the **retrieval options**:
   - **Search, one month at a time** (default) gives the most complete coverage. Each month is searched separately, so a stalled cursor in one month does not end the whole run. Months before the account was created are skipped at no cost.
   - **Search the whole range at once** uses fewer requests on sparse accounts.
   - **Scan the timeline** pages back from today; it only suits recent ranges.
   - **Include replies** is on by default. **Include reposts** is off by default and adds `include:nativeretweets` to the search.
5. Press **Start**.

### Request budget

The limit is shared across the run:

- 1 request for `/info`
- 1 request for `/about`
- 1 request per results page, plus any retries

Wayback lookups do not use Sorsa requests. With 100 requests, a run can return at most about 1,960 posts (98 pages × 20). The JSON export records whether the run was `complete` or ended at the limit.

### When a window ends

A search window is finished when any of these happens:

- Sorsa returns no cursor.
- The cursor stops advancing.
- Two pages in a row come back empty.
- Three pages in a row contain no new posts.

### Errors

Errors pause the run and keep all results; the message says what to fix.

- **401 (bad key):** correct the key, then press **Resume**.
- **403:** the quota is used up, the subscription has expired, or the account is protected.
- **Network or 5xx after retries:** press **Resume** to retry from the same cursor.
- **404 at lookup, or a protected account:** the run fails, because there is nothing to resume.

## Username history and verification status

The lookup runs automatically once the account is found.

1. **X's own record:** `GET /about` reports how many times the username changed and when it last changed.
2. **ID-linked archive captures:** the app searches the Wayback Machine for URLs that contain the account's numeric user ID, which never changes:
   - `twitter.com/intent/user?user_id=…`
   - `twitter.com/i/user/…`
   - `account/redirect_by_id`

   Up to 16 captures, spread across time, are read. Archived redirects and page markup reveal which handle that ID had on that date.
3. **Profile page captures:** for each handle found, the app checks archived `twitter.com/<handle>` pages for corroboration.

Each handle gets one of these statuses:

| Status | Meaning |
|---|---|
| Verified: current handle | Confirmed live by Sorsa `/info` for this user ID. |
| Verified: archived capture tied to the user ID | An archived capture of a user-ID URL resolved to this handle. |
| Unverified | Only profile-page captures under the handle exist; the handle may have belonged to another account. |

Every entry links to the archived captures it is based on. Notes point out disagreements, for example when X reports more username changes than the archive documents. Handles that were never archived cannot be documented.

## Project layout

```
public/                  static site (publish directory)
  index.html
  css/styles.css
  js/app.js              UI controller
  js/harvester.js        run engine: windows, pagination, dedup, pause/resume/stop, snapshots
  js/sorsa-client.js     API client, request budget, retries, error messages
  js/history.js          username history (Sorsa /about + Wayback)
  js/exporters.js        CSV / JSON
  js/utils.js            handle normalisation, X date parsing, windows
netlify/functions/
  sorsa.mjs              Sorsa allowlist proxy
  wayback.mjs            Wayback Machine lookup
tests/                   node:test suites + upstream mocks
scripts/mock-server.mjs  local demo with mocked APIs
netlify.toml             build, redirects, security headers (CSP)
```

## Limits and notes

- **Function timeouts:** Netlify Functions time out after 10 s by default, so each upstream call is capped at 9 s.
  - A slow Sorsa response returns 504, which the client retries.
  - A slow archive response appears as an error note in the username history; the run continues.
- **Search coverage:** results depend on what X search returns for the account. Deleted posts and posts from suspended or protected accounts are not available.
- **Live testing:** the live Sorsa API was not reachable from the build environment. Behaviour was verified against mocks built from the documented response shapes. Run one small test (for example, a single month with a limit of 5) after deploying.
- **Responsible use:** use this tool for research on public accounts, in line with Sorsa's terms and applicable law.
