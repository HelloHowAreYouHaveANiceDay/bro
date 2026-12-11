import { isGoogleGoto, unwrapGoogleUrl } from '../../search/urls.ts';
import { attr, closest, type HNode } from '../../search/html.ts';
import { blockText, selectorExtract } from '../extract.ts';
import type { AskAdapter } from '../types.ts';

/**
 * Google AI Mode (signed out). On google.com click the "AI Mode" button, then type into
 * textarea[name=q] and press Enter; the answer page is /search?...&udm=50. Citation links are
 * opaque /goto?url=CAES... redirects (the target is not in the token): they are returned as-is
 * with resolved:false and the domain taken from the link's display text -- the same policy as
 * `bro search` (resolution costs extra Google requests and Google served /sorry right after it).
 * /url?q= links are unwrapped locally. Google's /sorry and reCAPTCHA are caught by the shared
 * detectBlock.
 */
const GOOGLE_HOST = /(^|\.)google\.[a-z.]+$/;

export const googleAiMode: AskAdapter = {
  id: 'google-ai-mode',
  homeUrl: 'https://www.google.com/',
  entry: { selector: 'a, button, [role=button], [role=link]', text: /^\s*AI Mode\s*$/i },
  input: { selector: 'textarea[name=q], textarea' },
  submit: 'enter',
  isAnswerUrl: (url) => {
    try {
      const u = new URL(url);
      return GOOGLE_HOST.test(u.hostname) && u.pathname === '/search' && u.searchParams.get('udm') === '50';
    } catch {
      return false;
    }
  },
  unwrapUrl: unwrapGoogleUrl,
  isOpaque: isGoogleGoto,
  extract: selectorExtract({
    // class names are obfuscated; the container ids are semantic: main-col = answer, rhs-col = sources
    answer: ['[data-container-id=main-col]', '[data-subtree=aimc]'],
    // inline source chips (span[data-suuid], no href) and the "AI can make mistakes" / copy footer
    skip: 'textarea, form, [role=navigation], [role=dialog], [data-suuid], [data-xid=Gd7Hsc]',
    internalHosts: ['google.com', 'gstatic.com', 'googleusercontent.com', 'youtube.com'],
    keepInternal: (href) => isGoogleGoto(href) || !!unwrapGoogleUrl(href),
    sources: [
      // inline chips: aria-label is the site name, the title comes from the source card
      { selector: 'a[href]', surface: 'inline', titleOf: () => '', displayOf: (a) => attr(a, 'aria-label') ?? '' },
      // one card per source: an empty overlay <a aria-label=title>, the site name beside it
      { selector: '[data-container-id=rhs-col] [data-src-id] a[href]', surface: 'sources', titleOf: (a) => attr(a, 'aria-label') ?? '', displayOf: siteOfCard },
    ],
  }),
};

/** first text line of the source card (the site name, e.g. "ICC Digital Codes") */
function siteOfCard(a: HNode): string {
  const card = closest(a, '[data-src-id]');
  return card ? (blockText(card).split('\n').find((l) => l.trim()) ?? '').trim() : '';
}
