import { parseHtml, querySelectorAll, querySelector, closest, textOf, attr } from '../html.ts';
import { absolute, isHttp, onHost, unwrapDdg } from '../urls.ts';
import type { EngineAdapter, RawResult } from '../types.ts';

/**
 * DuckDuckGo (JS SERP, duckduckgo.com/?q=...). Selectors verified live 2026-12-11 and match the
 * React SERP that ddgs (MIT) also targets: article[data-testid=result] rows,
 * a[data-testid=result-title-a] title links, [data-result=snippet] snippets. Ads are
 * article[data-testid=ad] and are not matched. Result hrefs are direct; /l/?uddg= is unwrapped.
 */
export const ddg: EngineAdapter = {
  id: 'ddg',
  homeUrl: 'https://duckduckgo.com/',
  // the homepage box is a <textarea name=q> since late 2026; older builds used <input name=q>
  inputSelector: 'textarea[name=q], input[name=q]',
  isResultsUrl: (url) => onHost(url, 'duckduckgo.com') && /[?&]q=/.test(url),
  unwrapUrl: unwrapDdg,
  parse(html, pageUrl) {
    const doc = parseHtml(html);
    const out: RawResult[] = [];
    for (const row of querySelectorAll(doc, 'article[data-testid=result]')) {
      const a = querySelector(row, 'a[data-testid=result-title-a]');
      const href = absolute(attr(a, 'href') ?? '', pageUrl);
      const title = textOf(a);
      if (!a || !isHttp(href) || !title) continue;
      if (onHost(href, 'duckduckgo.com') && !unwrapDdg(href)) continue; // in-engine / ad click links
      if (closest(row, '[data-testid=ad]')) continue;
      const snippet = textOf(querySelector(row, '[data-result=snippet]'));
      const cite = querySelector(row, 'a[data-testid=result-extras-url-link]');
      out.push({ title, href, snippet, ...(cite ? { display_url: textOf(cite) } : {}) });
    }
    return out;
  },
};
