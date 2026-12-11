# bro search -- design notes

`bro search <query> [--engine ddg|bing|google|brave[,..]] [-n N] [--max-wait ms] [--resolve] [--json]`
(driver verb `search`, so `bim bro search "q"`). Built on the host-wide engine state from #41
(`src/lib/engineState.ts`, `blockDetect.ts`, `searchLog.ts`; ADR
`docs/decisions/2026-12-11-search-engine-state.md`).

## Flow per engine call (`search.ts` `runEngine`)

1. `acquireSlot(engine)`: refused (`suspended` / `rate_limited_local`) -> skipped, no tab opened.
2. Open an OWN tab in the scratch session (started detached on demand) on the engine HOMEPAGE.
3. Wait for the search box; a `read` pause; human click (curved path), human typing, verify the
   value landed, `beforeSubmit` pause, held Enter (one more Enter only if the page never left the
   homepage after 5 s). No engine is deep-linked: Bing garbles long queries loaded by URL and Brave
   challenges bursts of direct SERP loads, so typing is the default everywhere.
4. Poll page facts (url, title, status from the navigation entry, outerHTML) every 0.7 s.
5. `detectBlock` (shared) then the adapter's own `detectBlock` BEFORE parsing. A hit: screenshot +
   page HTML to `<stateDir>/search-shots/YYYY-MM/`, `recordOutcome(captcha|rate_limited|access_denied)`,
   move to the next engine. Nothing ever clicks, solves or waits out a challenge.
6. Parse when the URL is the engine's results URL; done when rows >= n or the row count is stable
   over two polls (hydration). A results page that stays at 0 rows for 6 s is `parse_empty`
   (selector rot or a truly empty query): soft outcome, the engine is NOT suspended (only #41's
   5 s x n backoff, which acquireSlot waits out). Never reaching a results page = `timeout`.
7. Unwrap/resolve URLs, `recordOutcome(ok)`, `appendSearchLog` (one row per call, with the
   driver label), close the tab in `finally`.

A broken local browser (no scratch session, CDP failure before navigation) rethrows and is not
recorded against the engine.

Fallback order: ddg -> bing -> google -> brave. `--engine x` (or a comma list) restricts and orders
the engines; there is no fallback beyond the list.

## Output

Success: `{engine, query, results:[{rank,title,url,snippet,display_url?,resolved?}], skipped:[{engine,reason,ms,retry_after?,marker?,screenshot?,message?}], timing:{queue_ms,nav_ms,total_ms}}`.
`retry_after` is in seconds. `resolved:false` means `url` is the engine's redirect link (it works in a
browser) and `display_url` is the engine's breadcrumb.

Failure (`SearchError`): CLI `{ok:false, error:{kind, reason, retry_after, screenshot, message,
retriable, hint, attempts}}`; driver error frame `data` carries the same fields. `kind`:
`bot-blocked` (a block or suspension stopped at least one engine), `no-results` (every engine
reached a results page with zero rows), `search-failed` (timeouts / errors).

## Engine notes (live, 2026-12-11)

| engine | rows | links | notes |
| --- | --- | --- | --- |
| ddg | `article[data-testid=result]`, `a[data-testid=result-title-a]`, `[data-result=snippet]` | direct (`/l/?uddg=` unwrapped) | home box is now `textarea[name=q]` |
| bing | `#b_results > li.b_algo`, `h2 a`, `.b_caption p` | `/ck/a?u=a1<base64url>` decoded locally | challenged a fresh profile on its 2nd typed query: "One last step" + Turnstile widget; shared detectBlock misses it, `engines/bing.ts` catches it. Results fixture is synthetic. |
| google | `#search a h3` -> closest `a`; block `div.MjjYud`; snippet `.VwiC3b`; `cite` | opaque `/goto?url=CAES...` | the token does NOT contain the target |
| brave | `.snippet[data-type=web]`, `.title`, `.generic-snippet .content`, `cite.snippet-url` | opaque `/go/v1#token` | target stripped from the page data too; not resolved |

### Google /goto: why resolution is opt-in

`/url?q=` / `/url?url=` are unwrapped locally. `/goto?url=` can only be resolved by a request: a
`fetch(link, {redirect:'manual'})` from the results page itself (same origin, same cookies) never
contacts the target site, and its 302 `Location` is visible to CDP
(`Network.responseReceivedExtraInfo`) although JS only sees an opaqueredirect. That works
(verified live), but in the smoke Google served `/sorry` on the very next search after one resolve
attempt. Cause not isolated, so the safe default is: return the redirect + `display_url`, flagged
`resolved:false`. `--resolve` enables it, bounded to 5 links per search with 0.8-2 s gaps and a
15 s budget; it stops at the first non-redirect answer, and a redirect to `/sorry` (or a 429)
keeps the rows but records `captcha` for Google so the next call skips it.

## Attribution

Selectors re-implemented (not copied) from ddgs (MIT) and open-webSearch (Apache-2.0), plus live
probes. SearXNG (AGPL) informed only the suspension idea in #41; no code used.

## Fixtures (`fixtures/`)

Real, trimmed captures (scripts/styles/svg bodies stripped, session params scrubbed, IP and
location replaced): `ddg-results.html`, `google-results.html`, `brave-results.html`,
`bing-turnstile-challenge.html`, `google-sorry-live.html`. Synthetic: `bing-results.synthetic.html`.
Capture new pages with `BRO_SEARCH_SAVE_HTML=<dir>`; block pages and `parse_empty` pages are saved
automatically under `<stateDir>/search-shots/`.
