import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { detectBlock, SHORT_PAGE_TEXT_CHARS, type PageFacts } from './blockDetect.ts';

// Minimal hand-written snippets modelled on each vendor's challenge page (not live captures).
const FIX = join(process.cwd(), 'src', 'lib', 'fixtures', 'blockDetect');
const html = (name: string) => readFileSync(join(FIX, name), 'utf8');

describe('detectBlock: challenge fixtures', () => {
  const cases: Array<{ name: string; facts: PageFacts; reason: string; marker: string }> = [
    {
      name: 'Google /sorry (URL + captcha-form + reCAPTCHA)',
      facts: { url: 'https://www.google.com/sorry/index?continue=https://www.google.com/search%3Fq%3Dx&q=EgQ', status: 429, html: html('google-sorry.html') },
      reason: 'captcha', marker: 'google-sorry',
    },
    {
      name: 'Google /sorry body alone (no URL)',
      facts: { html: html('google-sorry.html') },
      reason: 'captcha', marker: 'google-sorry',
    },
    {
      name: 'visible reCAPTCHA checkbox',
      facts: { url: 'https://search.example.org/verify', status: 200, html: html('recaptcha-checkbox.html') },
      reason: 'captcha', marker: 'recaptcha',
    },
    {
      name: 'DuckDuckGo anomaly challenge form',
      facts: { url: 'https://html.duckduckgo.com/html/', status: 200, html: html('ddg-anomaly.html') },
      reason: 'captcha', marker: 'ddg-anomaly',
    },
    {
      name: "Brave 'Verifying you're not a bot' proof-of-work",
      facts: { url: 'https://search.brave.com/search?q=best+espresso+grinder', status: 200, html: html('brave-pow.html') },
      reason: 'captcha', marker: 'brave-pow',
    },
    {
      name: "Cloudflare 'Just a moment...' managed challenge",
      facts: { url: 'https://search.example.org/', status: 403, html: html('cloudflare-just-a-moment.html') },
      reason: 'captcha', marker: 'cloudflare-challenge',
    },
    {
      name: 'Cloudflare Turnstile iframe',
      facts: { url: 'https://search.example.org/', status: 403, html: html('cloudflare-turnstile.html') },
      reason: 'captcha', marker: 'cloudflare-turnstile',
    },
    {
      name: 'Cloudflare "Sorry, you have been blocked"',
      facts: { url: 'https://search.example.org/', status: 403, html: html('cloudflare-blocked.html') },
      reason: 'access_denied', marker: 'cloudflare-blocked',
    },
    {
      name: 'AWS WAF challenge interstitial (gokuProps)',
      facts: { url: 'https://search.example.org/', status: 202, html: html('aws-waf-challenge.html') },
      reason: 'captcha', marker: 'aws-waf',
    },
    {
      name: 'AWS WAF CAPTCHA action',
      facts: { url: 'https://search.example.org/', status: 405, html: html('aws-waf-captcha.html') },
      reason: 'captcha', marker: 'aws-waf',
    },
    {
      name: 'CloudFront / WAF 403 block page',
      facts: { url: 'https://search.example.org/', status: 403, html: html('cloudfront-blocked.html') },
      reason: 'access_denied', marker: 'cloudfront-blocked',
    },
    {
      name: 'generic hCaptcha iframe',
      facts: { url: 'https://search.example.org/verify', status: 200, html: html('hcaptcha.html') },
      reason: 'captcha', marker: 'hcaptcha',
    },
  ];
  for (const c of cases) {
    it(c.name, () => {
      expect(detectBlock(c.facts)).toEqual({ reason: c.reason, marker: c.marker });
    });
  }
});

describe('detectBlock: normal result pages are NOT blocks', () => {
  const negatives: Array<{ name: string; facts: PageFacts }> = [
    {
      name: 'Google SERP carrying the invisible reCAPTCHA badge + g-recaptcha-response textarea',
      facts: { url: 'https://www.google.com/search?q=best+espresso+grinder', status: 200, html: html('neg-google-serp-invisible-recaptcha.html') },
    },
    {
      name: 'DDG html results whose snippets mention "Just a moment" / "Verifying you\'re not a bot"',
      facts: { url: 'https://html.duckduckgo.com/html/', status: 200, html: html('neg-ddg-results.html') },
    },
    {
      name: 'Brave results page',
      facts: { url: 'https://search.brave.com/search?q=best+espresso+grinder', status: 200, html: html('neg-brave-results.html') },
    },
    {
      name: 'Bing results with Cloudflare jsd/Turnstile script and AWS WAF SDK includes (no challenge)',
      facts: { url: 'https://www.bing.com/search?q=best+espresso+grinder', status: 200, html: html('neg-bing-results-with-waf-sdks.html') },
    },
  ];
  for (const n of negatives) {
    it(n.name, () => {
      expect(detectBlock(n.facts)).toBeNull();
    });
  }

  it('the phrase-bearing DDG negative is long enough that phrase rules are skipped', () => {
    const text = html('neg-ddg-results.html').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    expect(text.length).toBeGreaterThan(SHORT_PAGE_TEXT_CHARS);
    expect(text).toContain('Just a moment');
  });

  it('an empty page with status 200 / 503 is not a block (caller decides http_error)', () => {
    expect(detectBlock({ url: 'https://x.example/', status: 200, html: '<html><body></body></html>' })).toBeNull();
    expect(detectBlock({ status: 503, html: '' })).toBeNull();
    expect(detectBlock({})).toBeNull();
  });
});

describe('detectBlock: status, title and URL rules', () => {
  it('bare 429 -> rate_limited; 403 / 401 -> access_denied', () => {
    expect(detectBlock({ status: 429, html: '<html></html>' })).toEqual({ reason: 'rate_limited', marker: 'http-429' });
    expect(detectBlock({ status: 403 })).toEqual({ reason: 'access_denied', marker: 'http-403' });
    expect(detectBlock({ status: 401 })).toEqual({ reason: 'access_denied', marker: 'http-401' });
  });

  it('a recognised challenge wins over the status code', () => {
    expect(detectBlock({ status: 429, html: html('google-sorry.html') })?.reason).toBe('captcha');
  });

  it("uses the caller's title when given", () => {
    expect(detectBlock({ title: 'Just a moment...', html: '<html><body>...</body></html>' })).toEqual({ reason: 'captcha', marker: 'cloudflare-challenge' });
  });

  it('Cloudflare challenge tokens in the URL', () => {
    expect(detectBlock({ url: 'https://search.example.org/?__cf_chl_rt_tk=abc' })).toEqual({ reason: 'captcha', marker: 'cloudflare-challenge' });
  });

  it('a /sorry path on a non-Google host is not Google sorry', () => {
    expect(detectBlock({ url: 'https://example.com/sorry/index', status: 200, html: '<p>sorry</p>' })).toBeNull();
  });

  it('a g-recaptcha widget marked invisible is not a block', () => {
    expect(detectBlock({ html: '<div class="g-recaptcha" data-sitekey="k" data-size="invisible"></div>' })).toBeNull();
  });

  it('Crawlee-derived markers: Incapsula iframe, Akamai sec-if-cpt container', () => {
    expect(detectBlock({ html: '<iframe src="/_Incapsula_Resource?SWUDNSAI=31&xinfo=1"></iframe>' })?.marker).toBe('incapsula');
    expect(detectBlock({ html: '<div id="sec-if-cpt-container" class="x"></div>' })?.marker).toBe('akamai-captcha');
  });
});
