import { parseHtml, querySelectorAll, querySelector, textOf, attr } from '../html.ts';
import { absolute, isHttp, onHost, unwrapBing } from '../urls.ts';
import type { EngineAdapter, RawResult } from '../types.ts';
import type { BlockHit } from '../../blockDetect.ts';

/**
 * Bing. Rows `#b_results > li.b_algo`, title link `h2 a`, snippet the row's `.b_caption p` /
 * `p` (the structure ddgs' bing engine (MIT) uses); displayed URL `cite`. Result hrefs may be
 * /ck/a click-tracking links whose `u=a1<base64url>` param carries the target (decoded locally).
 *
 * Bing drops most of a long query loaded by URL, so the query is always typed on the homepage.
 */

/**
 * Bing's own interstitial: "One last step / Please solve the challenge below to continue" with a
 * Cloudflare Turnstile widget (#turnstile-widget, input[name=cf-turnstile-response]) rendered
 * INSIDE the normal SERP chrome. The Turnstile iframe lives in a closed shadow root, so the shared
 * detectBlock (which looks for the challenges.cloudflare.com iframe) misses it. Seen live 2026-12-11.
 */
export function detectBingBlock(html: string): BlockHit | null {
  const h = html.toLowerCase();
  if (/\bid=["']turnstile-widget["']/.test(h) || /\bname=["']cf-turnstile-response["']/.test(h)) {
    return { reason: 'captcha', marker: 'bing-turnstile' };
  }
  if (/class=["']captcha_header["']/.test(h)) return { reason: 'captcha', marker: 'bing-captcha' };
  return null;
}

export const bing: EngineAdapter = {
  id: 'bing',
  homeUrl: 'https://www.bing.com/',
  inputSelector: '#sb_form_q, textarea[name=q], input[name=q]',
  isResultsUrl: (url) => onHost(url, 'bing.com') && /\/search\?/.test(url) && /[?&]q=/.test(url),
  unwrapUrl: unwrapBing,
  detectBlock: (facts) => detectBingBlock(facts.html),
  parse(html, pageUrl) {
    const doc = parseHtml(html);
    const out: RawResult[] = [];
    const seen = new Set<string>();
    for (const row of querySelectorAll(doc, '#b_results > li.b_algo')) {
      const a = querySelector(row, 'h2 a[href]');
      const href = absolute(attr(a, 'href') ?? '', pageUrl);
      const title = textOf(a);
      if (!a || !isHttp(href) || !title || seen.has(href)) continue;
      // in-engine links (related searches) are not results; /ck/ redirects are
      if (onHost(href, 'bing.com') && !unwrapBing(href)) continue;
      seen.add(href);
      const snippet = textOf(querySelector(row, '.b_caption p, p.b_lineclamp2, p.b_lineclamp3, p.b_lineclamp4, p'));
      const cite = textOf(querySelector(row, 'cite'));
      out.push({ title, href, snippet, ...(cite ? { display_url: cite } : {}) });
    }
    return out;
  },
};
