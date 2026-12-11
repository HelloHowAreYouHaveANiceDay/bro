/**
 * Search-engine block / bot-check detection over page facts the caller gathered over CDP
 * (final URL, HTTP status, outer HTML, title). Pure: no browser, no I/O, so it is unit-tested
 * against saved HTML fixtures. Run it BEFORE parsing results: a hit means stop and suspend the
 * engine (recordOutcome). bro never interacts with a challenge -- there is no solve/click path.
 *
 * Some markers are adapted from Crawlee's blocked-page selectors
 * (apify/crawlee packages/utils/src/internals/blocked.ts, Apache-2.0, Copyright Apify):
 * the Cloudflare Turnstile iframe, Google's /sorry terms link (div#infoDiv0), the Incapsula
 * resource iframe and Akamai's sec-if-cpt-container. Here they are re-expressed as HTML string
 * tests because callers hand us serialized HTML, not a DOM.
 */

export type BlockReason = 'captcha' | 'rate_limited' | 'access_denied';

export interface PageFacts {
  /** final URL after redirects */
  url?: string;
  /** main-document HTTP status, when known */
  status?: number;
  /** document.documentElement.outerHTML */
  html?: string;
  /** document.title */
  title?: string;
}

export interface BlockHit {
  reason: BlockReason;
  /** stable id of the rule that fired (log + tests key on it) */
  marker: string;
}

/**
 * Phrase rules only fire on SHORT pages (or in the title): challenge interstitials carry a few
 * hundred characters of text, while a results page that merely MENTIONS "Just a moment" or
 * "verifying you're not a bot" in a snippet is far longer.
 */
export const SHORT_PAGE_TEXT_CHARS = 1500;

/** Cap the scanned HTML; block pages are small and markers sit near the top. */
const MAX_HTML_CHARS = 2_000_000;

interface Rule {
  marker: string;
  reason: BlockReason;
  test: (p: Prepared) => boolean;
}

interface Prepared {
  url: URL | null;
  html: string; // lowercased
  title: string; // lowercased, trimmed
  text: string; // visible-ish text, lowercased, whitespace-collapsed
}

function decodeEntities(s: string): string {
  return s
    .replace(/&nbsp;/g, ' ')
    .replace(/&(rsquo|lsquo|#8217|#8216|#x2019|#x2018);/g, "'")
    .replace(/&(#39|#x27|apos);/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');
}

function visibleText(html: string): string {
  return decodeEntities(
    html
      .replace(/<script\b[\s\S]*?<\/script>/g, ' ')
      .replace(/<style\b[\s\S]*?<\/style>/g, ' ')
      .replace(/<noscript\b[\s\S]*?<\/noscript>/g, ' ')
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function prepare(f: PageFacts): Prepared {
  let url: URL | null = null;
  try { url = f.url ? new URL(f.url) : null; } catch { url = null; }
  const html = (f.html ?? '').slice(0, MAX_HTML_CHARS).toLowerCase();
  const title = decodeEntities((f.title ?? /<title[^>]*>([\s\S]*?)<\/title>/.exec(html)?.[1] ?? '').toLowerCase())
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
  return { url, html, title, text: visibleText(html) };
}

/** all opening tags whose name matches, as lowercased strings */
function tags(html: string, name: string): string[] {
  return html.match(new RegExp(`<${name}\\b[^>]*>`, 'g')) ?? [];
}

function iframeSrcMatches(p: Prepared, re: RegExp): boolean {
  return tags(p.html, 'iframe').some((t) => re.test(/\bsrc\s*=\s*["']([^"']*)["']/.exec(t)?.[1] ?? ''));
}

/** true when the tag's class attribute holds exactly this class token (not e.g. g-recaptcha-response) */
function hasClass(tag: string, cls: string): boolean {
  const m = /\bclass\s*=\s*["']([^"']*)["']/.exec(tag);
  return !!m && m[1]!.split(/\s+/).includes(cls);
}

const isShort = (p: Prepared) => p.text.length <= SHORT_PAGE_TEXT_CHARS;
/** phrase in the title, or anywhere in the text of a short page */
const phrase = (p: Prepared, re: RegExp) => re.test(p.title) || (isShort(p) && re.test(p.text));

const GOOGLE_HOST = /(^|\.)google\.[a-z.]+$/;

/** Ordered: the first matching rule wins. Structural markers first, phrases after, status last. */
const RULES: Rule[] = [
  // --- Google ---------------------------------------------------------------------------------
  {
    marker: 'google-sorry',
    reason: 'captcha',
    test: (p) =>
      (!!p.url && GOOGLE_HOST.test(p.url.hostname) && p.url.pathname.startsWith('/sorry')) ||
      /<form\b[^>]*\bid=["']captcha-form["']/.test(p.html) ||
      // Crawlee: div#infoDiv0 a[href*="//www.google.com/policies/terms/"]
      /<div\b[^>]*\bid=["']infodiv0["'][^>]*>[\s\S]{0,2000}?href=["'][^"']*\/\/www\.google\.com\/policies\/terms\//.test(p.html),
  },
  {
    marker: 'google-unusual-traffic',
    reason: 'captcha',
    test: (p) => phrase(p, /our systems have detected unusual traffic/),
  },
  // --- generic CAPTCHA widgets ------------------------------------------------------------------
  {
    // A VISIBLE reCAPTCHA: checkbox anchor (size=normal|compact) or a .g-recaptcha widget that is
    // not data-size="invisible". The invisible badge (.grecaptcha-badge, size=invisible) that
    // Google and many normal pages carry is NOT a block.
    marker: 'recaptcha',
    reason: 'captcha',
    test: (p) =>
      iframeSrcMatches(p, /\/recaptcha\/(api2|enterprise)\/anchor\?[^"']*\bsize=(normal|compact)\b/) ||
      tags(p.html, '[a-z]+').some((t) => hasClass(t, 'g-recaptcha') && !/\bdata-size=["']invisible["']/.test(t)),
  },
  {
    marker: 'hcaptcha',
    reason: 'captcha',
    test: (p) =>
      iframeSrcMatches(p, /(^|\/\/)([a-z0-9-]+\.)*hcaptcha\.com\/captcha/) ||
      tags(p.html, '[a-z]+').some((t) => hasClass(t, 'h-captcha')),
  },
  // --- DuckDuckGo -----------------------------------------------------------------------------
  {
    marker: 'ddg-anomaly',
    reason: 'captcha',
    test: (p) =>
      /\/anomaly\.js\b/.test(p.html) ||
      /\banomaly-modal\b/.test(p.html) ||
      phrase(p, /bots use duckduckgo too/),
  },
  // --- Brave ------------------------------------------------------------------------------------
  {
    // Brave's proof-of-work interstitial ("Verifying you're not a bot") after a burst of loads.
    marker: 'brave-pow',
    reason: 'captcha',
    test: (p) => phrase(p, /verifying you'?re not a bot/) || /\bpow-captcha\b/.test(p.html),
  },
  // --- Cloudflare -------------------------------------------------------------------------------
  {
    marker: 'cloudflare-blocked',
    reason: 'access_denied',
    test: (p) =>
      /\bid=["']cf-error-details["']/.test(p.html) && /you have been blocked|error code:? ?10(0[0-9]|1[0-9]|20)/.test(p.text),
  },
  {
    // Crawlee: #turnstile-wrapper iframe[src^="https://challenges.cloudflare.com"]
    marker: 'cloudflare-turnstile',
    reason: 'captcha',
    test: (p) => iframeSrcMatches(p, /^https:\/\/challenges\.cloudflare\.com\//),
  },
  {
    // the "Just a moment..." managed/JS challenge interstitial. NB: a bare
    // /cdn-cgi/challenge-platform/scripts/jsd/main.js include is on many NORMAL Cloudflare pages.
    marker: 'cloudflare-challenge',
    reason: 'captcha',
    test: (p) =>
      /\b_cf_chl_opt\b/.test(p.html) ||
      /^just a moment\b/.test(p.title) ||
      /^attention required! \| cloudflare/.test(p.title) ||
      (!!p.url && /[?&]__cf_chl_(rt|tk|f|jschl)/.test(p.url.search)),
  },
  // --- AWS WAF / CloudFront -----------------------------------------------------------------------
  {
    // challenge interstitial (window.gokuProps + challenge.js) or the CAPTCHA action.
    // A token.awswaf.com integration SDK alone (normal SPA pages) is not a block.
    marker: 'aws-waf',
    reason: 'captcha',
    test: (p) => /\bgokuprops\b/.test(p.html) || /\bawswafcaptcha\b/.test(p.html) || /captcha(-sdk)?\.awswaf\.com/.test(p.html),
  },
  {
    marker: 'cloudfront-blocked',
    reason: 'access_denied',
    test: (p) => /generated by cloudfront/.test(p.text) && /request (could not be satisfied|blocked)/.test(p.text),
  },
  // --- other bot managers (Crawlee + common vendors) ----------------------------------------------
  {
    marker: 'incapsula',
    reason: 'captcha',
    test: (p) => iframeSrcMatches(p, /_incapsula_resource/), // Crawlee: iframe[src*="_Incapsula_Resource"]
  },
  {
    marker: 'akamai-captcha',
    reason: 'captcha',
    test: (p) => /\bid=["']sec-if-cpt-container/.test(p.html), // Crawlee: div[id^="sec-if-cpt-container"]
  },
  {
    marker: 'datadome',
    reason: 'captcha',
    test: (p) => iframeSrcMatches(p, /captcha-delivery\.com/),
  },
  {
    marker: 'perimeterx',
    reason: 'captcha',
    test: (p) => /\bid=["']px-captcha["']/.test(p.html),
  },
  // --- generic phrases (short pages / title only) ----------------------------------------------
  {
    marker: 'generic-captcha-text',
    reason: 'captcha',
    test: (p) => phrase(p, /\b(are you a robot|verify you are (a )?human|confirm you are (a )?human|complete the security check|press (&|and) hold)\b/),
  },
  {
    marker: 'access-denied-text',
    reason: 'access_denied',
    test: (p) => phrase(p, /^access denied\b|you don't have permission to access/),
  },
  {
    marker: 'rate-limited-text',
    reason: 'rate_limited',
    test: (p) => phrase(p, /\btoo many requests\b/),
  },
];

/**
 * Detect a bot check / block. Returns null for a normal page (including one carrying Google's
 * invisible reCAPTCHA badge). Never interacts with anything.
 */
export function detectBlock(facts: PageFacts): BlockHit | null {
  const p = prepare(facts);
  for (const r of RULES) {
    if (r.test(p)) return { reason: r.reason, marker: r.marker };
  }
  // HTTP status last: a 403/429 that carries a recognizable challenge reports the challenge.
  if (facts.status === 429) return { reason: 'rate_limited', marker: 'http-429' };
  if (facts.status === 403 || facts.status === 401) return { reason: 'access_denied', marker: `http-${facts.status}` };
  return null;
}

/** Marker ids, for docs / tests. */
export const BLOCK_MARKERS: readonly string[] = [...RULES.map((r) => r.marker), 'http-429', 'http-403', 'http-401'];
