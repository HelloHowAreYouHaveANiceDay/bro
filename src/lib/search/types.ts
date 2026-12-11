import type { PageFacts, BlockHit } from '../blockDetect.ts';
import type { OutcomeReason } from '../engineState.ts';

/** Engines `bro search` knows, in default fallback order. */
export const ENGINE_IDS = ['ddg', 'bing', 'google', 'brave'] as const;
export type EngineId = (typeof ENGINE_IDS)[number];

export interface SearchResult {
  rank: number;
  title: string;
  /** the target URL (unwrapped from the engine's redirect when possible) */
  url: string;
  snippet: string;
  /** the engine's displayed URL / breadcrumb (cite), when present */
  display_url?: string;
  /** false when `url` could not be resolved to the real target: then `url` is the engine's redirect link */
  resolved?: boolean;
}

/** One parsed row before ranking / redirect resolution. */
export interface RawResult {
  title: string;
  /** absolute href as found (may be an engine redirect) */
  href: string;
  snippet: string;
  display_url?: string;
}

/** Page facts plus whatever the runner needs to decide readiness. */
export interface SearchFacts extends PageFacts {
  url: string;
  html: string;
  title: string;
}

/**
 * The browser-side surface a search run needs. Real implementation: src/lib/search/cdpPage.ts (one
 * own tab in the scratch session, human input layer). Tests pass fakes.
 */
export interface SearchPage {
  /** wait until a VISIBLE element matches `selector`; false on timeout */
  waitForVisible(selector: string, timeoutMs: number): Promise<boolean>;
  /** human click (curved mouse path) on the first visible match */
  click(selector: string): Promise<void>;
  /** human typing into the focused element */
  type(text: string): Promise<void>;
  /** human key press (Enter) */
  press(key: string): Promise<void>;
  /** value of the focused element ('' when none) */
  focusedValue(): Promise<string>;
  /** url/title/status/outerHTML of the current document */
  facts(): Promise<SearchFacts>;
  screenshot(file: string): Promise<void>;
  /**
   * Resolve same-origin redirect links (e.g. Google /goto?url=...) to their Location header without
   * following them. Bounded and paced by the implementation; links missing from `resolved` stay
   * unresolved. `stop` says why it stopped early; 'blocked' = a redirect pointed at a challenge.
   */
  resolveRedirects(links: string[], opts: { max: number; gapMs: [number, number]; deadlineMs: number }): Promise<ResolveReport>;
  /** human-ish pause */
  pause(kind: 'glance' | 'read' | 'beforeSubmit'): Promise<void>;
  close(): Promise<void>;
}

export interface EngineAdapter {
  id: EngineId;
  /** homepage where the query is typed */
  homeUrl: string;
  /** search box (first visible match is clicked) */
  inputSelector: string;
  /** true when `url` is this engine's results page (not the homepage, not a challenge path) */
  isResultsUrl(url: string): boolean;
  /** pure: parse a results page's outerHTML; `pageUrl` resolves relative hrefs */
  parse(html: string, pageUrl: string): RawResult[];
  /** pure: engine-specific block markers the shared detectBlock does not know */
  detectBlock?(facts: SearchFacts): BlockHit | null;
  /** pure: unwrap a redirect href locally (no request); null when it is not a redirect we can decode */
  unwrapUrl(href: string): string | null;
  /** opaque redirect hrefs whose target is not in the link (Google /goto, Brave /go/v1) */
  isOpaque?(href: string): boolean;
  /** resolve opaque hrefs with a bounded redirect-manual fetch in the results tab (Google only) */
  resolveInPage?: boolean;
}

export interface ResolveReport {
  resolved: Map<string, string>;
  attempted: number;
  stop?: 'blocked' | 'no-answer' | 'not-redirect' | 'deadline';
  /** HTTP status of the answer that stopped it (not-redirect) */
  status?: number;
}

/** Outcome of one engine attempt. */
export interface EngineAttempt {
  engine: EngineId;
  reason: OutcomeReason;
  results: SearchResult[];
  queue_ms: number;
  nav_ms: number;
  total_ms: number;
  /** ms until the engine is usable again (suspended / rate_limited_local / block) */
  retry_after_ms?: number;
  marker?: string;
  screenshot?: string;
  url?: string;
  message?: string;
  /** in-page redirect resolution stats (Google --resolve) */
  resolve?: { attempted: number; resolved: number; stop?: string; status?: number };
}
