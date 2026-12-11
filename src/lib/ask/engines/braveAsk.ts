import { onHost } from '../../search/urls.ts';
import { selectorExtract } from '../extract.ts';
import type { AskAdapter } from '../types.ts';

/**
 * Brave Ask (search.brave.com/ask). Type into the normal #searchbox, then CLICK
 * #submit-llm-button: Enter would run a plain web search. The answer is every
 * `.message.assistant` block (Brave splits one answer around product cards); inline citation
 * markers are buttons without hrefs, so sources come from the "View all" side panel
 * (`.sidebar-content a.web-item`), which the runner opens once the answer settled. Product cards
 * (`a.enrichment-card-item`) are kept as surface `card`; sponsored cards go through
 * search.brave.com/a/redirect and drop out as engine links. Live 2026-12-10.
 */
export const braveAsk: AskAdapter = {
  id: 'brave-ask',
  homeUrl: 'https://search.brave.com/',
  input: { selector: '#searchbox' },
  submit: { selector: '#submit-llm-button' },
  isAnswerUrl: (url) => onHost(url, 'search.brave.com') && /\/ask\?/.test(url),
  expandSources: { selector: 'button.logo-row-button' },
  extract: selectorExtract({
    answer: ['.message.assistant', '.llm-output'],
    all: true,
    skip: '.inline-citation-glue, .enrichment-wrapper, .message-actions',
    busy: '.reasoning[aria-busy=true], .message.assistant[aria-busy=true]',
    internalHosts: ['brave.com', 'search.brave.com', 'imgs.search.brave.com'],
    sources: [
      { selector: 'a[href]', surface: 'inline' },
      { selector: '.sidebar-content a.web-item', surface: 'sources', title: '.desktop-default-semibold', display: '.web-item-site' },
      { selector: 'a.enrichment-card-item', surface: 'card' },
    ],
  }),
};
