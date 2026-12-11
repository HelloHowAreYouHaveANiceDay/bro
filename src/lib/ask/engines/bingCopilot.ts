import { onHost, unwrapBing } from '../../search/urls.ts';
import { detectBingBlock } from '../../search/engines/bing.ts';
import { selectorExtract } from '../extract.ts';
import type { AskAdapter } from '../types.ts';

/**
 * Bing Copilot Search (bing.com/copilotsearch, the SERP's "AI Mode" tab; NOT copilot.microsoft.com,
 * which wants an M365 sign-in). The composer is `textarea[id^=b_copilot_composer]`; Enter
 * submits and the URL becomes /copilotsearch?q=. Citations are plain anchors (inline chips + source
 * cards); /ck/a click links are decoded locally like `bro search` does.
 *
 * Bing challenged a fresh profile with "One last step" + Turnstile on its 2nd query in #42's smoke;
 * the Turnstile iframe sits in a closed shadow root, so `search/engines/bing.ts` detectBingBlock
 * (keyed on #turnstile-widget / cf-turnstile-response) is reused here.
 */
export const bingCopilot: AskAdapter = {
  id: 'bing-copilot',
  homeUrl: 'https://www.bing.com/copilotsearch',
  input: { selector: 'textarea[id^=b_copilot_composer], #b_copilot_composer textarea, textarea[name=q], #sb_form_q' },
  submit: 'enter',
  isAnswerUrl: (url) => onHost(url, 'bing.com') && /\/copilotsearch\?/.test(url) && /[?&]q=/.test(url),
  detectBlock: (facts) => detectBingBlock(facts.html),
  unwrapUrl: unwrapBing,
  extract: selectorExtract({
    // one answer per turn: .cht_mdroot is the rendered markdown; chips/carousels sit beside it
    answer: ['.cht_mdroot', '.cht_ans .cht_text'],
    skip: 'a.md_citlink, .hov_carousel, .cht_cit, .cht_loading_state, .cht_sr_announce, .cht_error_msg',
    internalHosts: ['bing.com', 'microsoft.com', 'msn.com', 'bingapis.com'],
    keepInternal: (href) => !!unwrapBing(href),
    sources: [
      // inline chips: aria-label "Sources: <site>"; the title comes from the references list
      { selector: 'a.md_citlink', surface: 'inline', titleOf: () => '' },
      { selector: '#b_copilot_citation_panel .cht_cit, .cht_cit_list .cht_cit', surface: 'sources', title: '.cht_cit_title_text', display: '.cht_cit_siteurl' },
      { selector: '.cht_cit', surface: 'sources', title: '.cht_cit_title_text', display: '.cht_cit_siteurl' },
    ],
  }),
};
