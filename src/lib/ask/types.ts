import type { BlockHit } from '../blockDetect.ts';
import type { OutcomeReason } from '../engineState.ts';
import type { SearchFacts } from '../search/types.ts';

/** AI answer engines `bro ask` knows. The first four are the default order; the rest are opt-in. */
export const ASK_ENGINE_IDS = ['perplexity', 'brave-ask', 'bing-copilot', 'google-ai-mode', 'duck-ai', 'chatgpt', 'gemini', 'kagi'] as const;
export type AskEngineId = (typeof ASK_ENGINE_IDS)[number];

/** Where on the page a citation link was found. */
export type CitationSurface = 'inline' | 'sources' | 'card';

export interface Citation {
  /** 1-based, in page order after de-duplication by url */
  ord: number;
  /** target URL; the engine's redirect link when `resolved` is false */
  url: string;
  /** host of the target (from the URL, or from the engine's display text for an unresolved redirect) */
  domain: string;
  title: string;
  surface: CitationSurface;
  /** the engine's source label (e.g. "ICC Digital Codes") when an opaque redirect leaves no domain */
  site?: string;
  /** false when `url` is the engine's opaque redirect (Google /goto), same policy as `bro search` */
  resolved?: boolean;
}

/** One citation as parsed, before de-dup / unwrapping. */
export interface RawCitation {
  href: string;
  title: string;
  surface: CitationSurface;
  /** engine display text for the target (e.g. a breadcrumb host), used for an unresolved redirect */
  display?: string;
}

export interface Extracted {
  /** answer text with paragraph breaks ('' while nothing rendered yet) */
  text: string;
  citations: RawCitation[];
  /** true while the engine still shows a streaming / busy marker */
  busy?: boolean;
}

/** A click on the first VISIBLE element matching `selector` whose text matches `text` (if given). */
export interface ClickSpec {
  selector: string;
  text?: RegExp;
}

/**
 * Browser-side surface `bro ask` needs. Real implementation: src/lib/ask/cdpPage.ts (one own tab in
 * the scratch session, bro's human input layer). Tests pass fakes.
 */
export interface AskPage {
  waitForVisible(spec: ClickSpec, timeoutMs: number): Promise<boolean>;
  /** human click (curved mouse path); false when no visible element matched */
  click(spec: ClickSpec): Promise<boolean>;
  type(text: string): Promise<void>;
  press(key: string): Promise<void>;
  /** value (or text of a contenteditable) of the focused element ('' when none) */
  focusedValue(): Promise<string>;
  facts(): Promise<SearchFacts>;
  screenshot(file: string): Promise<void>;
  pause(kind: 'glance' | 'read' | 'beforeSubmit'): Promise<void>;
  /** number of page tabs in the browser (smoke evidence) */
  tabCount(): Promise<number>;
  /** close every tab this run's tab opened (a citation chip with target=_blank); returns how many */
  closeStrayTabs(): Promise<number>;
  close(): Promise<void>;
}

export interface AskAdapter {
  id: AskEngineId;
  /** set for opt-in engines that are not implemented yet: the run refuses with kind `unsupported` */
  unsupported?: string;
  homeUrl: string;
  /** clicked first on the homepage (Google: the "AI Mode" button) */
  entry?: ClickSpec;
  /** prompt box */
  input: ClickSpec;
  /** 'enter' or a submit control to click (Brave: Enter runs a normal search, the Ask button does not) */
  submit: 'enter' | ClickSpec;
  /** true when `url` shows an answer (not the homepage, not a challenge path) */
  isAnswerUrl(url: string): boolean;
  /** pure: answer text + citations from the page's outerHTML */
  extract(html: string, pageUrl: string): Extracted;
  /** clicked once after the answer settled to list every source (Perplexity "N sources", Brave "View all") */
  expandSources?: ClickSpec;
  /** pure: engine-specific block / wall markers the shared detectBlock does not know */
  detectBlock?(facts: SearchFacts): BlockHit | null;
  /** pure: unwrap a redirect href locally; null when it is not one we can decode */
  unwrapUrl?(href: string): string | null;
  /** opaque redirect hrefs whose target is not in the link (Google /goto): returned with resolved:false */
  isOpaque?(href: string): boolean;
}

export interface AskAttempt {
  engine: AskEngineId;
  reason: OutcomeReason | 'unsupported';
  text: string;
  complete: boolean;
  citations: Citation[];
  queue_ms: number;
  nav_ms: number;
  answer_ms: number;
  total_ms: number;
  retry_after_ms?: number;
  marker?: string;
  screenshot?: string;
  url?: string;
  message?: string;
  tabs?: { before: number; after: number; closed: number };
}
