import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { detectBlock } from '../blockDetect.ts';
import { ASK_ADAPTERS } from './engines/index.ts';
import { detectPerplexityWall } from './engines/perplexity.ts';
import { askBlockOf } from './ask.ts';
import { finalizeCitations, sha256 } from './extract.ts';
import type { AskAdapter, AskEngineId } from './types.ts';

// Extraction + block tests on REAL trimmed captures from the 2026-12-10 live smoke (see the header
// comment of each fixture). No network, no browser.

const FIX = join(process.cwd(), 'src', 'lib', 'ask', 'fixtures');
const SEARCH_FIX = join(process.cwd(), 'src', 'lib', 'search', 'fixtures');
const fx = (name: string) => readFileSync(join(FIX, name), 'utf8');
const searchFx = (name: string) => readFileSync(join(SEARCH_FIX, name), 'utf8');

function run(id: AskEngineId, file: string, url: string) {
  const a: AskAdapter = ASK_ADAPTERS[id];
  const html = fx(file);
  expect(askBlockOf(a, { url, html, title: '' })).toBeNull();
  expect(a.isAnswerUrl(url)).toBe(true);
  const e = a.extract(html, url);
  return { e, cites: finalizeCitations(a, e.citations) };
}

describe('perplexity (real capture: answer + "N sources" list)', () => {
  const { e, cites } = run('perplexity', 'perplexity-answer.html', 'https://www.perplexity.ai/search/SCRUBBED');

  it('answer text is the .prose blocks, chips stripped', () => {
    expect(e.text).toMatch(/^The best robot vacuum of 2026 so far is the Dreame X60 Max Ultra Complete/);
    expect(e.text).toMatch(/PCMag and RTINGS also publish updated 2026 rankings\.$/);
    expect(e.text).not.toMatch(/mashable\s*\+1/); // inline chip label
    expect(e.text.split('\n\n')).toHaveLength(2);
  });

  it('inline chips (data-pplx-citation-url) first, then the source list, titles from the list', () => {
    expect(cites.length).toBe(10);
    expect(cites.slice(0, 2).map((c) => [c.url, c.surface])).toEqual([
      ['https://mashable.com/life/best-robot-vacuums-of-2026-so-far', 'inline'],
      ['https://www.rtings.com/robot-vacuum/reviews/best/robot', 'inline'],
    ]);
    expect(cites[1]).toMatchObject({ ord: 2, domain: 'rtings.com', title: 'The 5 Best Robot Vacuums of 2026' });
    expect(cites.slice(2).every((c) => c.surface === 'sources')).toBe(true);
    expect(cites.map((c) => c.domain)).toContain('wired.com');
    expect(cites.every((c) => !/perplexity\.ai/.test(c.url) && c.title.length > 0 && c.resolved === undefined)).toBe(true);
  });
});

describe('perplexity logged-out wall (real capture)', () => {
  it('"Sign up and repeat your request." is rate_limited, not an answer', () => {
    const html = fx('perplexity-signup-wall.html');
    expect(detectPerplexityWall(html)).toEqual({ reason: 'rate_limited', marker: 'perplexity-signup-wall' });
    expect(askBlockOf(ASK_ADAPTERS.perplexity, { url: 'https://www.perplexity.ai/search/x', html, title: '' })).toMatchObject({ marker: 'perplexity-signup-wall' });
    expect(detectBlock({ url: 'https://www.perplexity.ai/search/x', html })).toBeNull(); // shared rules do not know it
    expect(detectPerplexityWall(fx('perplexity-answer.html'))).toBeNull();
  });
});

describe('brave-ask (real capture: answer + "View all" panel)', () => {
  const { e, cites } = run('brave-ask', 'brave-ask-answer.html', 'https://search.brave.com/ask?q=best+robot+vacuum+2026&source=llmSuggest&conversation=SCRUBBED');

  it('answer joins both assistant blocks (split around product cards) and keeps the table', () => {
    expect(e.text).toMatch(/^The consensus top pick across Vacuum Wars/);
    expect(e.text).toContain('Overall\tDreame X60 Max Ultra Complete\t~$1,700');
    expect(e.text).toMatch(/at a third of the price\.$/);
    expect(e.text).not.toMatch(/Sponsored|View all/);
    expect(e.busy).toBeUndefined();
  });

  it('sources panel rows are surface sources with titles; product cards are card; sponsored redirect dropped', () => {
    const sources = cites.filter((c) => c.surface === 'sources');
    expect(sources.length).toBe(13);
    expect(sources[0]).toMatchObject({ ord: 1, url: 'https://vacuumwars.com/vacuum-wars-best-robot-vacuums/', domain: 'vacuumwars.com', title: 'Best Robot Vacuum and Mop 2026: Top 20 of 205+ Tested | Vacuum Wars' });
    expect(cites.filter((c) => c.surface === 'card').map((c) => c.domain)).toContain('robovacguide.com');
    expect(cites.some((c) => /brave\.com|amazon\.com/.test(c.url))).toBe(false);
  });
});

describe('bing-copilot (real capture)', () => {
  const { e, cites } = run('bing-copilot', 'bing-copilot-answer.html', 'https://www.bing.com/copilotsearch?q=What+does+2003+IRC+section+E3802.12+require+for+bedrooms%3F');

  it('answer is .cht_mdroot without chips, list items on one line', () => {
    expect(e.text).toMatch(/^Section E3802\.12 of the 2003 International Residential Code \(IRC\) requires that bedrooms have arc/);
    expect(e.text).toContain('\n- Applies only to bedrooms in the 2003 edition');
    expect(e.text).not.toMatch(/One moment|ICC Digital Codes\n/);
  });

  it('inline md_citlink chips get titles from the references list', () => {
    expect(cites.map((c) => [c.ord, c.domain, c.surface])).toEqual([
      [1, 'codes.iccsafe.org', 'inline'], [2, 'buildspec.codes', 'inline'], [3, 'prospect-heights.il.us', 'inline'],
    ]);
    expect(cites[0]!.title).toBe('2003 International Residential Code (IRC) - ICC Digital Codes');
  });

  it("reuses bro search's Bing Turnstile detection (real #42 capture)", () => {
    const html = searchFx('bing-turnstile-challenge.html');
    expect(askBlockOf(ASK_ADAPTERS['bing-copilot'], { url: 'https://www.bing.com/copilotsearch?q=x', html, title: '' })).toEqual({ reason: 'captcha', marker: 'bing-turnstile' });
  });
});

describe('google-ai-mode (real capture)', () => {
  const url = 'https://www.google.com/search?q=What+does+2003+IRC+section+E3802.12+require+for+bedrooms%3F&udm=50';
  const { e, cites } = run('google-ai-mode', 'google-ai-mode-answer.html', url);

  it('answer is the main-col container, chips and footer stripped', () => {
    expect(e.text).toMatch(/^2003 International Residential Code \(IRC\) Section E3802\.12 requires arc-fault/);
    expect(e.text).toContain('\n- Full Branch Circuit Protection.');
    expect(e.text).not.toMatch(/AI can make mistakes|Copied to clipboard|AI Mode reply for|\+1/);
  });

  it('citations are opaque /goto links: resolved:false, title from the source card, site label kept', () => {
    expect(cites.length).toBe(6);
    expect(cites.every((c) => c.resolved === false && /^https:\/\/www\.google\.com\/goto\?url=/.test(c.url))).toBe(true);
    expect(cites[0]).toMatchObject({ surface: 'inline', site: 'ICC Digital Codes', title: 'CHAPTER 38 POWER AND LIGHTING DISTRIBUTION' });
    expect(cites.find((c) => c.domain === 'forum.nachi.org')?.title).toMatch(/bedroom AFCI/);
  });

  it('udm=50 is the answer URL; a plain SERP is not', () => {
    expect(ASK_ADAPTERS['google-ai-mode'].isAnswerUrl('https://www.google.com/search?q=x')).toBe(false);
  });

  it('Google /sorry (real #42 capture) stops the engine via the shared detectBlock', () => {
    const html = searchFx('google-sorry-live.html');
    expect(askBlockOf(ASK_ADAPTERS['google-ai-mode'], { url: 'https://www.google.com/sorry/index?continue=x', html, title: '' })).toMatchObject({ reason: 'captcha', marker: 'google-sorry' });
  });
});

describe('answer hash', () => {
  it('sha256 is over the exact answer text', () => {
    expect(sha256('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
});
