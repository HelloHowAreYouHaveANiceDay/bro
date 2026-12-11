import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ADAPTERS, DEFAULT_ORDER } from './engines/index.ts';
import { detectBingBlock } from './engines/bing.ts';
import { blockOf } from './search.ts';
import { unwrapDdg, unwrapGoogleUrl, isGoogleGoto, unwrapBing } from './urls.ts';
import { detectBlock } from '../blockDetect.ts';

// ddg/google/brave fixtures are REAL pages captured in the live smoke (trimmed: scripts, styles and
// svg bodies dropped). The Bing results fixture is synthetic (Bing challenged before a real one
// could be saved); its challenge page is real.
const FIX = join(process.cwd(), 'src', 'lib', 'search', 'fixtures');
const html = (name: string) => readFileSync(join(FIX, name), 'utf8');

const ENGINE_HOSTS = /(^|\.)(duckduckgo\.com|bing\.com|google\.[a-z.]+|brave\.com)$/;
const hostOf = (u: string) => new URL(u).hostname;

describe('engine adapters', () => {
  it('default fallback order is ddg -> bing -> google -> brave', () => {
    expect(DEFAULT_ORDER).toEqual(['ddg', 'bing', 'google', 'brave']);
  });

  it('ddg: real SERP parses to direct target URLs with titles, snippets and breadcrumbs', () => {
    const rows = ADAPTERS.ddg.parse(html('ddg-results.html'), 'https://duckduckgo.com/?q=best+espresso+grinder+2026&ia=web');
    expect(rows.length).toBe(10);
    expect(rows[0]).toMatchObject({
      title: 'The 7 Best Espresso Grinders of 2026, Tested & Reviewed',
      href: 'https://www.seriouseats.com/best-espresso-grinders-7377134',
    });
    expect(rows[0]!.snippet).toMatch(/espresso grinders/i);
    expect(rows[0]!.display_url).toMatch(/^https:\/\/www\.seriouseats\.com \u203a/);
    for (const r of rows) expect(ENGINE_HOSTS.test(hostOf(r.href))).toBe(false);
    expect(new Set(rows.map((r) => r.href)).size).toBe(rows.length);
    for (const r of rows) expect(r.snippet.length).toBeGreaterThan(20);
  });

  it('ddg: not blocked by the shared detector', () => {
    expect(detectBlock({ url: 'https://duckduckgo.com/?q=x', status: 200, html: html('ddg-results.html') })).toBeNull();
  });

  it('google: real signed-out SERP parses 10 rows whose hrefs are opaque /goto redirects', () => {
    const rows = ADAPTERS.google.parse(html('google-results.html'), 'https://www.google.com/search?q=best+espresso+grinder+2026');
    expect(rows.length).toBe(10);
    for (const r of rows) {
      expect(isGoogleGoto(r.href)).toBe(true);
      expect(ADAPTERS.google.isOpaque!(r.href)).toBe(true);
      expect(ADAPTERS.google.unwrapUrl(r.href)).toBeNull(); // the token does not carry the target
      expect(r.title.length).toBeGreaterThan(5);
    }
    expect(rows[2]).toMatchObject({ title: 'The Best Home Coffee Grinders of 2026: Every Budget ...', display_url: 'https://pureearthcoffee.com \u203a blogs \u203a equipment-gear' });
    expect(rows[2]!.snippet).toMatch(/DF64 Gen 2/);
    // video rows put view counts in <cite>: never reported as a display URL
    for (const r of rows) if (r.display_url) expect(r.display_url).toMatch(/^https?:\/\//);
    expect(ADAPTERS.google.resolveInPage).toBe(true);
  });

  it('google: /url?q= and /url?url= are unwrapped locally', () => {
    expect(unwrapGoogleUrl('https://www.google.com/url?q=https://example.com/a%3Fb%3D1&sa=U')).toBe('https://example.com/a?b=1');
    expect(unwrapGoogleUrl('https://www.google.co.uk/url?sa=t&url=https%3A%2F%2Fexample.org%2F')).toBe('https://example.org/');
    expect(unwrapGoogleUrl('https://www.google.com/url?q=/search%3Fq%3Dx')).toBeNull();
    expect(unwrapGoogleUrl('https://example.com/url?q=https://x.y/')).toBeNull();
    expect(ADAPTERS.google.unwrapUrl('https://www.google.com/url?q=https://example.com/')).toBe('https://example.com/');
  });

  it('google: in-engine links (related searches) are not results', () => {
    const page = `<div id="search"><div class="MjjYud"><a href="/search?q=related"><h3>Related</h3></a></div>
      <div class="MjjYud"><a href="/url?q=https://ok.example/&amp;sa=U"><h3>Ok</h3></a><div class="VwiC3b">snip</div><cite>https://ok.example</cite></div></div>`;
    const rows = ADAPTERS.google.parse(page, 'https://www.google.com/search?q=x');
    expect(rows.map((r) => r.title)).toEqual(['Ok']);
    expect(rows[0]).toMatchObject({ snippet: 'snip', display_url: 'https://ok.example' });
  });

  it('brave: real SERP parses web rows; /go/v1 links are opaque and not resolved', () => {
    const rows = ADAPTERS.brave.parse(html('brave-results.html'), 'https://search.brave.com/search?q=best+espresso+grinder+2026&source=web');
    expect(rows.length).toBe(20);
    expect(rows[0]).toMatchObject({ title: 'The 7 Best Espresso Grinders of 2026, Tested & Reviewed' });
    expect(rows[0]!.display_url).toMatch(/^https:\/\/seriouseats\.com/);
    expect(rows[0]!.snippet).toMatch(/Baratza Encore ESP/);
    for (const r of rows) expect(ADAPTERS.brave.isOpaque!(r.href)).toBe(true);
    expect(ADAPTERS.brave.resolveInPage).toBeFalsy();
  });

  it('bing (synthetic fixture): b_algo rows, /ck/a u=a1<base64> unwrapped, ads and related links skipped', () => {
    const rows = ADAPTERS.bing.parse(html('bing-results.synthetic.html'), 'https://www.bing.com/search?q=best+espresso+grinder+2026');
    expect(rows.map((r) => ADAPTERS.bing.unwrapUrl(r.href) ?? r.href)).toEqual([
      'https://www.seriouseats.com/best-espresso-grinders-7377134',
      'https://thecoffeefolk.com/best-espresso-grinder/',
      'https://espressoatlas.com/articles/best-espresso-grinders-2026',
      'https://www.cafegrade.com/guides/best-espresso-grinder',
      'https://timeforespresso.com/best-espresso-grinders-2026/',
    ]);
    expect(rows[0]!.snippet).toMatch(/After testing 12 espresso grinders/);
    expect(rows[1]!.display_url).toBe('https://thecoffeefolk.com \u203a best-espresso-grinder');
  });

  it('unwrap helpers reject foreign hosts and junk', () => {
    expect(unwrapDdg('https://duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fp&rut=x')).toBe('https://example.com/p');
    expect(unwrapDdg('https://evil.example/l/?uddg=https%3A%2F%2Fexample.com')).toBeNull();
    expect(unwrapBing('https://www.bing.com/ck/a?u=a1aHR0cHM6Ly9leGFtcGxlLmNvbS8&ntb=1')).toBe('https://example.com/');
    expect(unwrapBing('https://www.bing.com/ck/a?u=zz')).toBeNull();
    expect(unwrapBing('https://notbing.com/ck/a?u=a1aHR0cHM6Ly9leGFtcGxlLmNvbS8')).toBeNull();
  });

  it('results URLs vs homepages', () => {
    expect(ADAPTERS.ddg.isResultsUrl('https://duckduckgo.com/?ia=web&q=x')).toBe(true);
    expect(ADAPTERS.ddg.isResultsUrl('https://duckduckgo.com/')).toBe(false);
    expect(ADAPTERS.google.isResultsUrl('https://www.google.com/search?q=x&sca_esv=1')).toBe(true);
    expect(ADAPTERS.google.isResultsUrl('https://www.google.com/sorry/index?continue=x')).toBe(false);
    expect(ADAPTERS.bing.isResultsUrl('https://www.bing.com/search?q=x&form=QBLH')).toBe(true);
    expect(ADAPTERS.brave.isResultsUrl('https://search.brave.com/search?q=x&source=web')).toBe(true);
    expect(ADAPTERS.brave.isResultsUrl('https://search.brave.com/')).toBe(false);
  });
});

describe('block detection on real pages met during the live smoke', () => {
  it("bing 'One last step' Turnstile challenge: missed by the shared detector, caught by the bing adapter", () => {
    const page = html('bing-turnstile-challenge.html');
    const facts = { url: 'https://www.bing.com/search?q=best+espresso+grinder+2026&form=QBLH', status: 200, title: 'best espresso grinder 2026 - Search', html: page };
    expect(detectBlock(facts)).toBeNull(); // documents the gap in src/lib/blockDetect.ts
    expect(detectBingBlock(page)).toEqual({ reason: 'captcha', marker: 'bing-turnstile' });
    expect(blockOf(ADAPTERS.bing, facts)).toEqual({ reason: 'captcha', marker: 'bing-turnstile' });
    // and it never parses as results
    expect(ADAPTERS.bing.parse(page, facts.url)).toEqual([]);
  });

  it('google /sorry met on the 2nd search of the live smoke: caught by the shared detector, with and without the URL', () => {
    const page = html('google-sorry-live.html');
    expect(detectBlock({ url: 'https://www.google.com/sorry/index?continue=x', status: 429, html: page })).toEqual({ reason: 'captcha', marker: 'google-sorry' });
    expect(detectBlock({ url: 'https://www.google.com/search?q=x', status: 200, html: page })).toMatchObject({ reason: 'captcha' });
    expect(ADAPTERS.google.parse(page, 'https://www.google.com/search?q=x')).toEqual([]);
  });

  it('no adapter flags the real results pages', () => {
    expect(detectBingBlock(html('ddg-results.html'))).toBeNull();
    expect(blockOf(ADAPTERS.google, { url: 'https://www.google.com/search?q=x', title: '', html: html('google-results.html') })).toBeNull();
    expect(blockOf(ADAPTERS.brave, { url: 'https://search.brave.com/search?q=x', title: '', html: html('brave-results.html') })).toBeNull();
  });
});
