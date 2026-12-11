import { parseHtml, querySelectorAll, querySelector, closest, textOf, attr } from '../html.ts';
import { absolute, isHttp, onHost, unwrapGoogleUrl, isGoogleGoto } from '../urls.ts';
import type { EngineAdapter, RawResult } from '../types.ts';

/**
 * Google (signed-out JS SERP). Rows are found the way open-webSearch (Apache-2.0) and the bro
 * prototype do it: every `#search a h3` title, its enclosing <a> as the link. The row block is the
 * nearest div.MjjYud / [data-rpos] / [data-hveid]; the snippet is .VwiC3b / [data-sncf] / a
 * line-clamped div; the displayed URL is the row's <cite>.
 *
 * Signed-out result hrefs are opaque /goto?url=CAES... redirects (the target is NOT in the token;
 * only the 302 Location reveals it). `isOpaque` + `resolveInPage` mark them for a bounded, paced
 * redirect-manual resolution in the same browser tab (see cdpPage.resolveRedirects); /url?q= is
 * unwrapped locally.
 */
const GOOGLE_HOST = /(^|\.)google\.[a-z.]+$/;

function displayUrl(cite: string): string | undefined {
  // video rows put "7 views · 3 weeks ago" in <cite>; keep only URL-looking breadcrumbs
  return /^(https?:\/\/)?[a-z0-9-]+(\.[a-z0-9-]+)+(\s|$|\u203a|\/)/i.test(cite) ? cite : undefined;
}

export const google: EngineAdapter = {
  id: 'google',
  homeUrl: 'https://www.google.com/',
  inputSelector: 'textarea[name=q], input[name=q]',
  isResultsUrl: (url) => {
    try {
      const u = new URL(url);
      return GOOGLE_HOST.test(u.hostname) && u.pathname === '/search' && u.searchParams.has('q');
    } catch {
      return false;
    }
  },
  unwrapUrl: unwrapGoogleUrl,
  isOpaque: isGoogleGoto,
  resolveInPage: true,
  parse(html, pageUrl) {
    const doc = parseHtml(html);
    const out: RawResult[] = [];
    const seen = new Set<string>();
    for (const h3 of querySelectorAll(doc, '#search a h3, #rso a h3')) {
      const a = closest(h3, 'a');
      const href = absolute(attr(a, 'href') ?? '', pageUrl);
      const title = textOf(h3);
      if (!a || !isHttp(href) || !title || seen.has(href)) continue;
      // in-engine links (related searches, image/maps verticals) are not results; redirects are
      if (onHost(href, 'google.com') && !unwrapGoogleUrl(href) && !isGoogleGoto(href)) continue;
      seen.add(href);
      const block = closest(a, 'div.MjjYud') ?? closest(a, '[data-rpos]') ?? closest(a, '[data-hveid]');
      const snippet = textOf(block && querySelector(block, '.VwiC3b, [data-sncf], div[style*="-webkit-line-clamp"]'));
      const cite = displayUrl(textOf(block && querySelector(block, 'cite')));
      out.push({ title, href, snippet, ...(cite ? { display_url: cite } : {}) });
    }
    return out;
  },
};
