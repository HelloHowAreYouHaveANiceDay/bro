import { onHost } from '../../search/urls.ts';
import { querySelectorAll, textOf, type HNode } from '../../search/html.ts';
import { selectorExtract } from '../extract.ts';
import type { BlockHit } from '../../blockDetect.ts';
import type { AskAdapter } from '../types.ts';

/**
 * Perplexity (logged out). Prompt box is a contenteditable `div[role=textbox]` (#ask-input);
 * Enter submits and the tab moves to /search/<slug> or /session/<uuid>. The answer renders in
 * `div.prose` blocks; inline citations are anchors inside it. The "N sources" button opens the full
 * source list, which the runner clicks once the answer settled.
 *
 * Logged-out quota: after a few questions from one IP Perplexity answers every prompt with
 * "Sign up and repeat your request." inside the normal answer slot (seen live 2026-12-10 on a
 * fresh profile). That is a wall, not an answer: reported as rate_limited so the engine cools down.
 */
export function detectPerplexityWall(html: string): BlockHit | null {
  if (/>\s*sign (up|in) and repeat your request\.?\s*</i.test(html)) return { reason: 'rate_limited', marker: 'perplexity-signup-wall' };
  return null;
}

export const perplexity: AskAdapter = {
  id: 'perplexity',
  homeUrl: 'https://www.perplexity.ai/',
  input: { selector: '#ask-input, div[role=textbox][contenteditable=true], div[role=textbox], textarea' },
  submit: 'enter',
  isAnswerUrl: (url) => onHost(url, 'perplexity.ai') && /\/(search|session)\//.test(url),
  expandSources: { selector: 'button, [role=button], div[role=link]', text: /^\s*\+?\d+\s+sources?\s*$/i },
  detectBlock: (facts) => detectPerplexityWall(facts.html),
  extract: selectorExtract({
    answer: ['div.prose'],
    all: true,
    skip: '.citation, [data-pplx-citation]',
    internalHosts: ['perplexity.ai', 'pplx.ai', 'perplexity.com'],
    sources: [
      // inline chips carry the URL in data-pplx-citation-url (no anchor); the title comes from the list
      { selector: '[data-pplx-citation-url]', surface: 'inline', hrefAttr: 'data-pplx-citation-url' },
      { selector: 'a[href]', surface: 'inline' },
      { selector: '[role=dialog] a[href]', surface: 'sources', titleOf: sourceTitle },
      { selector: 'main a[href]', surface: 'sources', titleOf: sourceTitle },
    ],
  }),
};

/** source-list rows are <a> > ... > [span site, span title, span snippet] without stable classes */
function sourceTitle(a: HNode): string {
  const spans = querySelectorAll(a, 'span')
    .filter((s) => s.attrs['role'] !== 'img' && s.children.some((c) => typeof c === 'string' && c.trim()))
    .map((s) => textOf(s));
  return spans.length >= 2 ? spans[1]! : '';
}
