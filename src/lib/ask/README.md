# bro ask -- design notes

`bro ask <prompt> [--engine perplexity|brave-ask|bing-copilot|google-ai-mode[,..]] [--max-wait ms] [--json]`
(driver verb `ask`, so `bim bro ask "q"`). Logged-out AI answer engines with citations (#43), built on
the same seams as `bro search` (#42): host-wide engine state, block detection and the JSONL search
log from #41 (`engineState.ts`, `blockDetect.ts`, `searchLog.ts`), `search/html.ts` for parsing,
`search/urls.ts` for redirect handling, `search/engines/bing.ts` for Bing's Turnstile check and
`search/search.ts` `evidenceBase` for evidence paths.

## Flow per engine call (`ask.ts` `runAskEngine`)

1. Opt-in engines that are not implemented refuse first (`unsupported`): no slot, no tab, no log row.
2. `acquireSlot(engine, {config: askPacing(engine)})`: refused (`suspended` / `rate_limited_local`) ->
   skipped, no tab opened.
3. Open an OWN tab in the scratch session (started detached on demand) on the engine HOMEPAGE.
4. Optional entry click (Google: the "AI Mode" button), wait for the prompt box, `read` pause, human
   click, human typing, verify the prompt landed (value, or innerText for a contenteditable),
   `beforeSubmit` pause, submit: held Enter, or a click on the engine's submit control (Brave: Enter
   would run a plain web search). One more Enter only if the page never reached an answer URL in 8 s.
5. Poll page facts every 1 s. `detectBlock` (shared) then the adapter's own `detectBlock` BEFORE
   extracting. A hit: screenshot + page HTML to `<stateDir>/search-shots/YYYY-MM/`,
   `recordOutcome(captcha|rate_limited|access_denied)`, move to the next engine. Nothing ever clicks,
   solves or waits out a challenge.
6. The answer is done when its text is unchanged for 3 s (`stableMs`) and no busy marker shows;
   bounded at 60 s after submit (`maxAnswerMs`), after which the text so far is returned with
   `answer.complete: false`. An answer URL with no text is `parse_empty` (HTML kept for selector
   repair; soft, not suspended); never reaching an answer URL is `timeout`.
7. If the engine hides its full source list behind a control (Perplexity "N sources", Brave
   "View all"), click it once and re-read until the citation count is stable (<= 4 polls).
8. Extract citations, unwrap/de-dup, `recordOutcome(ok)`, `appendSearchLog` (kind `ask`, answer
   chars + sha256, citation count, tab counts, driver), then close any tab our tab opened
   (`Target.getTargets` `openerId` chain) and our own tab -- before returning, success or not.

A broken local browser (no scratch session, CDP failure before navigation) rethrows and is not
recorded against the engine.

Default order: perplexity -> brave-ask -> bing-copilot -> google-ai-mode. `--engine` (or a comma list;
aliases `pplx`, `brave`, `bing`, `copilot`, `google`, `ai-mode`, `duck.ai`) restricts and orders.

## Pacing

AI engines get their own ids in the engine state (separate budgets from `bro search`'s ddg/bing/
google/brave) and slower defaults: `AI_PACING` = min gap 30 s + up to 15 s jitter, at most 6 per
10 minutes per engine. A key the operator configured (config.json `engines.<id>`, `BRO_ENGINE_*`
env) wins: `askPacing` only replaces values still at the generic #41 default. Default `--max-wait`
is 60 s so a back-to-back ask waits out the gap instead of skipping.

## Output

`{engine, prompt, answer:{text, chars, sha256, complete}, citations:[{ord, url, domain, title, surface,
resolved?, site?}], skipped:[{engine, reason, ms, retry_after?, marker?, screenshot?, message?}],
timing:{queue_ms, nav_ms, answer_ms, total_ms}, tabs:{before, after, closed}}`.

- `surface`: `inline` (a chip/link inside the answer), `sources` (the engine's source list),
  `card` (Brave product cards). Order is page order, inline first; de-duplicated by URL.
- `resolved:false`: `url` is the engine's opaque redirect (Google `/goto?url=CAES...`), same policy as
  `bro search` -- it works in a browser but costs a Google request to resolve, so we do not.
  `domain` then comes from the engine's display text when it shows a host; otherwise `site` carries
  the engine's source label (e.g. "ICC Digital Codes").
- `tabs.before`/`after` count page tabs without ours; equal means nothing leaked.

Failure (`AskError`): CLI `{ok:false, error:{kind, reason, retry_after, screenshot, message, retriable,
hint, attempts}}`; driver error frame `data` carries the same fields. `kind`: `bot-blocked` (a block,
wall or suspension stopped at least one engine), `no-answer` (every engine reached an answer page
with no text: selector rot), `ask-failed` (timeouts / errors), `unsupported` (only opt-in stubs).

## Engine notes (live 2026-12-10, fresh isolated profile, BRO_DRIVER=patchright)

| engine | prompt box / submit | answer | citations |
| --- | --- | --- | --- |
| perplexity | `#ask-input` / `div[role=textbox]` contenteditable, Enter -> `/search/` or `/session/` | every `div.prose` | inline chips are spans with `data-pplx-citation-url` (no anchor); "N sources" button -> list anchors (titles from the 2nd text span) |
| brave-ask | `#searchbox`, CLICK `#submit-llm-button` -> `/ask?q=` | every `.message.assistant` (split around product cards) | inline markers are href-less buttons; "View all" (`button.logo-row-button`) -> `.sidebar-content a.web-item`; product cards `a.enrichment-card-item` (`card`); sponsored `/a/redirect` dropped |
| bing-copilot | `bing.com/copilotsearch`, `textarea[id^=b_copilot_composer]`, Enter -> `/copilotsearch?q=` | `.cht_mdroot` | `a.md_citlink` chips + `.cht_cit` reference list (title `.cht_cit_title_text`); `/ck/a` decoded |
| google-ai-mode | google.com "AI Mode" button, `textarea[name=q]`, Enter -> `/search?...&udm=50` | `[data-container-id=main-col]` (classes are obfuscated) | opaque `/goto` links: inline chips + `[data-container-id=rhs-col] [data-src-id]` cards (title = overlay link aria-label) |

Walls and blocks seen:

- Perplexity answers some prompts logged out and walls others with "Sign up and repeat your
  request." in the normal answer slot (3/3 for the IRC prompt, 0/1 for "best robot vacuum 2026",
  same profile and hour). `detectPerplexityWall` reports it as `rate_limited` (marker
  `perplexity-signup-wall`) so the engine cools down and the router falls back.
- Bing showed no challenge this time; `detectBingBlock` (Turnstile in a closed shadow root) is reused
  from `bro search`. Google served no `/sorry`; the shared `google-sorry` rule covers it.

Opt-in engines (`duck-ai`, `chatgpt`, `gemini`, `kagi`) are clean stubs in `engines/optIn.ts` with the
probe notes for whoever implements them.

## Fixtures (`fixtures/`)

Real, trimmed captures (scripts/styles/svg bodies/comments/img srcs stripped; session ids, cvid/IG,
sxsrf/ei/ved scrubbed): `perplexity-answer.html` (after the "N sources" click),
`perplexity-signup-wall.html`, `brave-ask-answer.html` (after "View all"), `bing-copilot-answer.html`,
`google-ai-mode-answer.html`. Block tests also reuse `search/fixtures/bing-turnstile-challenge.html`
and `google-sorry-live.html`. Capture new pages with `BRO_ASK_SAVE_HTML=<dir>`; block, timeout and
`parse_empty` pages are saved automatically under `<stateDir>/search-shots/`.

## Attribution

Selectors come from bro's own 2026-12-10 logged-out probe (bimcli reference `bro-web-search.md`) and
the live captures above. The issue names oneglanse (MIT) extractors as a possible reference; they
were not consulted and no third-party code is used.
