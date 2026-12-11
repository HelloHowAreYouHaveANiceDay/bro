import { parseHtml, querySelectorAll, querySelector, textOf, attr } from '../html.ts';
import { absolute, isHttp, onHost } from '../urls.ts';
import type { EngineAdapter, RawResult } from '../types.ts';

/**
 * Brave Search (search.brave.com SvelteKit SERP). Web rows are `.snippet[data-type=web]` (the
 * selector ddgs/open-webSearch also key on); the title is `.title`/`.search-snippet-title` inside
 * the row's first link, the snippet `.generic-snippet .content` / `.snippet-description`, the
 * displayed URL `cite.snippet-url`.
 *
 * As of 2026-12 Brave serves result links as opaque `/go/v1#<token>` redirects and strips the target
 * from the page data too (only a display breadcrumb "https://host › path" remains). We do NOT
 * resolve them (each would be one more request to a touchy engine): `url` falls back to the redirect
 * link with `resolved: false` and the breadcrumb in `display_url`. Direct hrefs (older builds) pass
 * through unchanged.
 */
export const brave: EngineAdapter = {
  id: 'brave',
  homeUrl: 'https://search.brave.com/',
  inputSelector: '#searchbox, textarea[name=q], input[name=q]',
  isResultsUrl: (url) => onHost(url, 'search.brave.com') && /\/search\?/.test(url) && /[?&]q=/.test(url),
  unwrapUrl: () => null,
  isOpaque: (href) => /^https:\/\/search\.brave\.com\/go\//.test(href),
  parse(html, pageUrl) {
    const doc = parseHtml(html);
    const out: RawResult[] = [];
    const seen = new Set<string>();
    for (const row of querySelectorAll(doc, '.snippet[data-type=web]')) {
      const a = querySelector(row, 'a[href]');
      const href = absolute(attr(a, 'href') ?? '', pageUrl);
      const titleEl = querySelector(row, '.search-snippet-title, .title, .snippet-title');
      const title = attr(titleEl, 'title') || textOf(titleEl);
      if (!a || !isHttp(href) || !title || seen.has(href)) continue;
      seen.add(href);
      const snippet = textOf(querySelector(row, '.generic-snippet .content, .snippet-description, .generic-snippet'));
      const cite = textOf(querySelector(row, 'cite.snippet-url, cite'));
      out.push({ title, href, snippet, ...(cite ? { display_url: cite } : {}) });
    }
    return out;
  },
};
