## Context

bro is replacing Hermes web search with real-browser search and AI-answer collection (#42 search,
#43 ask, #44 track). Every request leaves from one household IP, and engines push back fast: Brave
shows a proof-of-work "Verifying you're not a bot" page after about 5 quick loads, and DDG blocks the IP for
7-30 min. Callers include several agents, isolated workers with their own `BRO_HOME`, and
restarted processes, so pacing and suspension must be shared by the whole host. A bot check must
stop the engine. bro never tries to get past it.

## Decision

- **Host-wide state outside BRO_HOME.** `engines.json`, `config.json` and `search-log/` live in
  `$BRO_STATE_DIR`, else `%LOCALAPPDATA%\bro\state` (Windows), else `$XDG_STATE_HOME/bro`, else
  `~/.local/share/bro/state`.
- **One JSON file, a lock file and an atomic rename.** The lock is created exclusively
  (`open(..., 'wx')`). It holds `{pid, host, token}` and is held for milliseconds (read, modify, write). A lock
  whose holder pid is dead on this host, or whose mtime is older than 30 s, is moved aside with a
  rename (only one breaker wins) and re-checked. Writes go to a temp file, then fsync, then rename,
  with retries on Windows `EPERM/EACCES/EBUSY`. There are no native deps and no `node:sqlite`, which
  may be flagged on CI's Node 22.
- **Grant under the lock.** `acquireSlot` grants a slot only when `now >= nextAllowedAt` and the
  rolling budget has room. It records the grant time inside the lock, so any two grants for one
  engine are at least `minGapMs` apart across processes. The caller waits outside the lock, up to
  `maxWaitMs`. If no slot is free by then, it gets `rate_limited_local` with `retryAfterMs`.
  Defaults: 10 s gap + 0-3 s jitter, 10 per 10 min. Overrides come from `config.json`, then
  `BRO_ENGINE_<KEY>`, then `BRO_ENGINE_<ENGINE>_<KEY>`.
- **Suspension taxonomy.** This re-implements the idea of SearXNG's engine suspension: consecutive
  errors, a suspend time per cause, and a reset on success. It is not SearXNG code (AGPL). The rules:
  - captcha: 1 h, doubling up to 24 h
  - 429: 3 min, doubling up to 15 min
  - access denied: 5 min, doubling up to 15 min
  - timeout, parse_empty, http_error, error: 5 s x n, capped at 2 min
  - first success: resets everything

  Captcha and block suspensions are never waited out. Short soft-error backoffs are, when they fit
  in `maxWaitMs`.
- **Block detection is a pure function** over `{url, status, html, title}` and runs before parsing.
  Structural markers count anywhere: Google `/sorry` and `captcha-form`, a visible reCAPTCHA or
  hCaptcha, DDG `anomaly.js`, Cloudflare `_cf_chl_opt` and the Turnstile iframe, and AWS WAF
  `gokuProps` / `AwsWafCaptcha`. Phrase markers only count on short pages (<= 1500 visible chars) or in the title,
  so a results page that quotes "Just a moment" is not a block. Google's invisible reCAPTCHA badge
  is not a block. Some markers are adapted from Crawlee's `blocked.ts` (Apache-2.0, credited in the
  source). There is no code that interacts with a challenge. The caller takes the screenshot.
- **Search log.** Each call appends one JSONL row to `search-log/YYYY-MM.jsonl` (UTC month), using
  O_APPEND so each row is a single write.

## Consequences

- Throughput per engine is deliberately low by default. Raise it per engine in `config.json`.
- State is per host, not per IP. Two machines behind one NAT do not share it.
- A crash mid-write leaves at most a stale lock, which is recovered by pid or age, and a stray
  `*.tmp` file. A corrupt `engines.json` is moved aside, which drops any active suspensions.
- The challenge fixtures are hand-written from the vendors' known markers, not live captures. When a
  vendor changes its page, add a fixture and a marker.
- No log retention yet. Monthly files accumulate until a later PR adds pruning.
