import fs from 'node:fs';
import path from 'node:path';
import { acquireSlot, recordOutcome, stateDir as defaultStateDir, type OutcomeReason, type SlotResult } from '../engineState.ts';
import { appendSearchLog, type SearchLogRow } from '../searchLog.ts';
import { detectBlock, type BlockHit } from '../blockDetect.ts';
import { BroError } from '../errors.ts';
import { ADAPTERS, DEFAULT_ORDER } from './engines/index.ts';
import {
  ENGINE_IDS, type EngineAdapter, type EngineAttempt, type EngineId, type RawResult, type ResolveReport, type SearchFacts, type SearchPage, type SearchResult,
} from './types.ts';

/**
 * `bro search`: one query through real engines with fallback, under the host-wide engine state.
 *
 * Per engine call, in this order: acquireSlot -> open own tab on the homepage -> human click/type
 * + Enter -> poll page facts -> detectBlock (shared + engine-specific) BEFORE parsing -> parse ->
 * unwrap/resolve URLs -> recordOutcome -> appendSearchLog; the tab is closed in `finally`.
 * A block stops that engine: screenshot (+ the page HTML, for fixtures) into the state dir and
 * move on. Nothing here interacts with a challenge.
 */

export interface SearchOpts {
  /** engines to try, in order (default ddg, bing, google, brave) */
  engines?: EngineId[];
  /** max results (default 10) */
  n?: number;
  /** per engine: max wait for a pacing slot (default 30 s) */
  maxWaitMs?: number;
  /** per engine: homepage -> results deadline (default 25 s) */
  navTimeoutMs?: number;
  /** a results page that stays at zero rows this long is parse_empty (default 6 s) */
  emptySettleMs?: number;
  /**
   * resolve opaque redirects (Google /goto) with a bounded redirect-manual fetch in the results tab.
   * Default OFF: in the live smoke Google served /sorry on the search right after the first resolve
   * attempt, so extra requests to Google are opt-in (the redirect link + display_url are returned).
   */
  resolve?: boolean;
  /** also save every results page's HTML here (fixture capture / selector repair) */
  saveHtmlDir?: string;
}

export interface SearchDeps {
  acquireSlot: (engine: string, opts: { maxWaitMs: number; stateDir: string }) => Promise<SlotResult>;
  recordOutcome: (engine: string, reason: OutcomeReason, opts: { stateDir: string }) => Promise<unknown>;
  appendSearchLog: (row: SearchLogRow, opts: { stateDir: string }) => unknown;
  openPage: (adapter: EngineAdapter) => Promise<SearchPage>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  stateDir: string;
  /** label written to the search log (e.g. BRO_DRIVER) */
  driver?: string;
  /** adapter overrides (tests) */
  adapters?: Partial<Record<EngineId, EngineAdapter>>;
}

export interface SkippedEngine {
  engine: EngineId;
  reason: OutcomeReason;
  ms: number;
  retry_after?: number;
  marker?: string;
  screenshot?: string;
  message?: string;
}

export interface SearchOutput {
  engine: EngineId;
  query: string;
  results: SearchResult[];
  skipped: SkippedEngine[];
  timing: { queue_ms: number; nav_ms: number; total_ms: number };
}

const BLOCK_REASONS: ReadonlySet<OutcomeReason> = new Set(['captcha', 'rate_limited', 'access_denied', 'suspended', 'rate_limited_local']);

const sec = (ms: number | undefined) => (ms === undefined ? undefined : Math.ceil(ms / 1000));

/** All engines failed. The envelope carries the spec'd {kind, reason, retry_after, screenshot}. */
export class SearchError extends BroError {
  readonly searchKind: 'bot-blocked' | 'no-results' | 'search-failed';
  readonly reason: OutcomeReason;
  readonly retryAfter?: number;
  readonly screenshot?: string;
  readonly attempts: SkippedEngine[];

  constructor(query: string, attempts: SkippedEngine[]) {
    const blocked = attempts.some((a) => BLOCK_REASONS.has(a.reason));
    const allEmpty = attempts.length > 0 && attempts.every((a) => a.reason === 'parse_empty');
    const searchKind = allEmpty ? 'no-results' : blocked ? 'bot-blocked' : 'search-failed';
    const last = attempts[attempts.length - 1];
    const retries = attempts.map((a) => a.retry_after).filter((v): v is number => typeof v === 'number');
    const retryAfter = retries.length ? Math.min(...retries) : undefined;
    const screenshot = attempts.find((a) => a.screenshot)?.screenshot;
    const summary = attempts.map((a) => `${a.engine}: ${a.reason}`).join(', ') || 'no engines to try';
    super(searchKind === 'no-results' ? 'not-found' : searchKind === 'bot-blocked' ? 'bot-blocked' : 'internal', `search failed for "${query}" (${summary})`, {
      retriable: searchKind !== 'no-results',
      hint: searchKind === 'bot-blocked'
        ? 'engines are blocked or cooling down; retry after retry_after seconds -- never solve a challenge'
        : searchKind === 'no-results'
          ? 'every engine returned a results page with no parsable rows: a genuinely empty query, or selector rot (see the saved HTML)'
          : 'engines timed out or errored; see attempts',
      detail: { attempts },
    });
    this.searchKind = searchKind;
    this.reason = last?.reason ?? 'error';
    this.retryAfter = retryAfter;
    this.screenshot = screenshot;
    this.attempts = attempts;
  }

  override toEnvelope(): Record<string, unknown> {
    return {
      kind: this.searchKind,
      reason: this.reason,
      retry_after: this.retryAfter ?? null,
      screenshot: this.screenshot ?? null,
      message: this.message,
      retriable: this.retriable,
      needsHuman: false,
      hint: this.hint,
      attempts: this.attempts,
    };
  }
}

export function parseEngines(spec: string | undefined): EngineId[] | undefined {
  if (!spec) return undefined;
  const list = spec.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const aliases: Record<string, EngineId> = { duckduckgo: 'ddg' };
  const out: EngineId[] = [];
  for (const raw of list) {
    const id = (aliases[raw] ?? raw) as EngineId;
    if (!(ENGINE_IDS as readonly string[]).includes(id)) {
      throw new BroError('bad-args', `unknown engine "${raw}"`, { hint: `engines: ${ENGINE_IDS.join(', ')}`, detail: { available: [...ENGINE_IDS] } });
    }
    if (!out.includes(id)) out.push(id);
  }
  return out.length ? out : undefined;
}

/** shared detectBlock first, then the engine's own markers */
export function blockOf(adapter: EngineAdapter, facts: SearchFacts): BlockHit | null {
  return detectBlock(facts) ?? adapter.detectBlock?.(facts) ?? null;
}

function stamp(t: number): string {
  return new Date(t).toISOString().replace(/[:.]/g, '-');
}

/** `<stateDir>/search-shots/YYYY-MM/<ts>-<engine>-<tag>` (no extension) */
export function evidenceBase(dir: string, engine: string, tag: string, t: number): string {
  const month = new Date(t).toISOString().slice(0, 7);
  return path.join(dir, 'search-shots', month, `${stamp(t)}-${engine}-${tag.replace(/[^a-z0-9_-]/gi, '_')}`);
}

/** at most this many in-page redirect resolutions per search, human-paced */
export const RESOLVE_MAX = 5;
const RESOLVE_GAP_MS: [number, number] = [800, 2000];

/** unwrap locally, then (opt-in) resolve what still needs the engine, bounded and paced */
async function finalize(
  adapter: EngineAdapter, raw: RawResult[], n: number, page: SearchPage, resolve: boolean,
): Promise<{ results: SearchResult[]; report?: ResolveReport }> {
  const top = raw.slice(0, n);
  const opaque = (h: string) => !adapter.unwrapUrl(h) && (adapter.isOpaque?.(h) ?? false);
  const pending = resolve && adapter.resolveInPage ? top.map((r) => r.href).filter(opaque) : [];
  let report: ResolveReport | undefined;
  if (pending.length) {
    try {
      report = await page.resolveRedirects(pending, { max: Math.min(n, RESOLVE_MAX), gapMs: RESOLVE_GAP_MS, deadlineMs: 15_000 });
    } catch {
      report = { resolved: new Map(), attempted: 0, stop: 'no-answer' };
    }
  }
  const resolved = report?.resolved ?? new Map<string, string>();
  const results = top.map((r, i) => {
    const local = adapter.unwrapUrl(r.href);
    const viaResolve = resolved.get(r.href);
    const url = local ?? viaResolve ?? r.href;
    const isResolved = !!local || !!viaResolve || !opaque(r.href);
    return {
      rank: i + 1,
      title: r.title,
      url,
      snippet: r.snippet,
      ...(r.display_url ? { display_url: r.display_url } : {}),
      ...(isResolved ? {} : { resolved: false }),
    };
  });
  return { results, ...(report ? { report } : {}) };
}

/** One engine call (never throws for engine-side problems; a broken local browser rethrows). */
export async function runEngine(adapter: EngineAdapter, query: string, opts: SearchOpts, deps: SearchDeps): Promise<EngineAttempt> {
  const n = opts.n ?? 10;
  const t0 = deps.now();
  const log = (a: EngineAttempt, extra: Record<string, unknown> = {}) => {
    try {
      deps.appendSearchLog({
        engine: a.engine, reason: a.reason, kind: 'search', query, queueWaitMs: a.queue_ms, navMs: a.nav_ms, totalMs: a.total_ms,
        resultCount: a.results.length, ...(a.url ? { url: a.url } : {}), ...(a.marker ? { marker: a.marker } : {}),
        ...(a.screenshot ? { screenshot: a.screenshot } : {}), ...(a.message ? { message: a.message } : {}),
        ...(deps.driver ? { driver: deps.driver } : {}), ...extra,
      }, { stateDir: deps.stateDir });
    } catch (e) {
      process.stderr.write(`bro search: could not append search log: ${(e as Error).message}\n`);
    }
  };

  const slot = await deps.acquireSlot(adapter.id, { maxWaitMs: opts.maxWaitMs ?? 30_000, stateDir: deps.stateDir });
  if (!slot.ok) {
    const a: EngineAttempt = {
      engine: adapter.id, reason: slot.reason, results: [], queue_ms: deps.now() - t0, nav_ms: 0, total_ms: deps.now() - t0,
      retry_after_ms: slot.retryAfterMs, ...(slot.suspendedReason ? { message: `suspended after ${slot.suspendedReason}` } : {}),
    };
    log(a);
    return a; // local refusal: nothing navigated, no engine state change
  }
  const queue_ms = slot.waitedMs;
  const navStart = deps.now();
  const page = await deps.openPage(adapter); // a broken local browser is not the engine's fault: rethrow
  let lastFacts: SearchFacts | null = null;
  // `outcome` (engine state + log) may differ from the attempt's reason: results that came back
  // before a redirect resolution hit a challenge are returned, but the engine is still suspended.
  const finish = async (reason: OutcomeReason, rest: Partial<EngineAttempt> = {}, outcome: OutcomeReason = reason): Promise<EngineAttempt> => {
    const end = deps.now();
    const a: EngineAttempt = {
      engine: adapter.id, reason, results: [], queue_ms, nav_ms: rest.nav_ms ?? end - navStart, total_ms: end - t0,
      ...(lastFacts?.url ? { url: lastFacts.url } : {}), ...rest,
    };
    try {
      const o = (await deps.recordOutcome(adapter.id, outcome, { stateDir: deps.stateDir })) as { suspendedUntil?: number | null } | undefined;
      if (outcome !== 'ok' && o && typeof o.suspendedUntil === 'number') a.retry_after_ms = Math.max(0, o.suspendedUntil - deps.now());
    } catch (e) {
      a.message = [a.message, `recordOutcome failed: ${(e as Error).message}`].filter(Boolean).join('; ');
    }
    log({ ...a, reason: outcome }, a.resolve ? { resolve: a.resolve } : {});
    return a;
  };
  const onBlock = async (hit: BlockHit, facts: SearchFacts): Promise<EngineAttempt> => {
    const base = evidenceBase(deps.stateDir, adapter.id, hit.marker, deps.now());
    let shot: string | undefined;
    try {
      fs.mkdirSync(path.dirname(base), { recursive: true });
      fs.writeFileSync(`${base}.html`, facts.html);
      await page.screenshot(`${base}.png`);
      shot = `${base}.png`;
    } catch { /* evidence is best effort */ }
    return finish(hit.reason, { marker: hit.marker, ...(shot ? { screenshot: shot } : {}) });
  };

  try {
    if (!(await page.waitForVisible(adapter.inputSelector, 15_000))) {
      lastFacts = await page.facts();
      const hit = blockOf(adapter, lastFacts);
      if (hit) return await onBlock(hit, lastFacts);
      return await finish('timeout', { message: 'search box never became visible' });
    }
    await page.pause('read'); // let the homepage finish wiring its box (Bing ignores early typing)
    await page.click(adapter.inputSelector);
    await page.type(query);
    const typed = (await page.focusedValue()).trim();
    if (typed !== query.trim()) return await finish('error', { message: `typed query did not land in the search box (got ${JSON.stringify(typed.slice(0, 80))})` });
    await page.pause('beforeSubmit');
    await page.press('Enter');
    const submitAt = deps.now();
    const deadline = submitAt + (opts.navTimeoutMs ?? 25_000);
    let best: RawResult[] = [];
    let prevLen = -1;
    let emptySince: number | null = null;
    let enterRetried = false;
    for (;;) {
      await deps.sleep(700);
      const facts = await page.facts();
      lastFacts = facts;
      const hit = blockOf(adapter, facts); // BEFORE parsing
      if (hit) return await onBlock(hit, facts);
      if (adapter.isResultsUrl(facts.url)) {
        const raw = adapter.parse(facts.html, facts.url);
        if (raw.length >= best.length) best = raw;
        // settled: enough rows, or the same count on two polls (hydration finished)
        if (raw.length > 0 && (raw.length >= n || raw.length === prevLen)) break;
        prevLen = raw.length;
        // a results page that stays empty past the hydration window is parse_empty, not a timeout
        if (raw.length === 0) {
          emptySince ??= deps.now();
          if (deps.now() - emptySince >= (opts.emptySettleMs ?? 6_000)) break;
        } else emptySince = null;
      } else if (!enterRetried && deps.now() - submitAt > 5_000) {
        // the Enter was swallowed (box not ready); one more press, never more
        enterRetried = true;
        await page.press('Enter');
      }
      if (deps.now() > deadline) break;
    }
    const nav_ms = deps.now() - navStart;
    if (opts.saveHtmlDir && lastFacts) {
      try {
        fs.mkdirSync(opts.saveHtmlDir, { recursive: true });
        fs.writeFileSync(path.join(opts.saveHtmlDir, `${stamp(deps.now())}-${adapter.id}.html`), lastFacts.html);
      } catch { /* best effort */ }
    }
    if (!best.length) {
      const onResults = !!lastFacts && adapter.isResultsUrl(lastFacts.url);
      if (onResults && lastFacts) {
        // keep the page for selector repair
        try {
          const base = evidenceBase(deps.stateDir, adapter.id, 'parse_empty', deps.now());
          fs.mkdirSync(path.dirname(base), { recursive: true });
          fs.writeFileSync(`${base}.html`, lastFacts.html);
        } catch { /* best effort */ }
      }
      return await finish(onResults ? 'parse_empty' : 'timeout', { nav_ms, message: onResults ? 'results page parsed to zero rows' : 'no results page before the deadline' });
    }
    const { results, report } = await finalize(adapter, best, n, page, opts.resolve ?? false);
    const resolve = report ? { attempted: report.attempted, resolved: report.resolved.size, ...(report.stop ? { stop: report.stop } : {}), ...(report.status ? { status: report.status } : {}) } : undefined;
    if (report?.stop === 'blocked') {
      // a redirect pointed at a challenge: keep the rows we have, stop the engine
      return await finish('ok', { nav_ms, results, resolve, marker: `${adapter.id}-resolve-blocked` }, 'captcha');
    }
    return await finish('ok', { nav_ms, results, ...(resolve ? { resolve } : {}) });
  } catch (e) {
    return await finish('error', { message: (e as Error).message?.slice(0, 300) });
  } finally {
    await page.close().catch(() => undefined);
  }
}

function toSkipped(a: EngineAttempt): SkippedEngine {
  return {
    engine: a.engine, reason: a.reason, ms: a.total_ms,
    ...(a.retry_after_ms !== undefined ? { retry_after: sec(a.retry_after_ms) } : {}),
    ...(a.marker ? { marker: a.marker } : {}), ...(a.screenshot ? { screenshot: a.screenshot } : {}), ...(a.message ? { message: a.message } : {}),
  };
}

/** Try engines in order until one returns results; throws SearchError when none does. */
export async function search(query: string, opts: SearchOpts = {}, deps?: Partial<SearchDeps>): Promise<SearchOutput> {
  const q = query.trim();
  if (!q) throw new BroError('bad-args', 'usage: bro search <query> [--engine ddg|bing|google|brave] [-n N] [--json]');
  const n = opts.n ?? 10;
  if (!Number.isInteger(n) || n < 1 || n > 50) throw new BroError('bad-args', `-n must be an integer 1..50, got ${String(opts.n)}`);
  if (opts.maxWaitMs !== undefined && !(Number.isFinite(opts.maxWaitMs) && opts.maxWaitMs >= 0)) {
    throw new BroError('bad-args', `--max-wait must be a non-negative number of ms, got ${String(opts.maxWaitMs)}`);
  }
  const d = await resolveDeps(deps);
  const t0 = d.now();
  const skipped: SkippedEngine[] = [];
  for (const id of opts.engines ?? DEFAULT_ORDER) {
    const a = await runEngine(d.adapters?.[id] ?? ADAPTERS[id], q, { ...opts, n }, d);
    if (a.reason === 'ok' && a.results.length) {
      return { engine: id, query: q, results: a.results, skipped, timing: { queue_ms: a.queue_ms, nav_ms: a.nav_ms, total_ms: d.now() - t0 } };
    }
    skipped.push(toSkipped(a));
  }
  throw new SearchError(q, skipped);
}

async function resolveDeps(deps: Partial<SearchDeps> = {}): Promise<SearchDeps> {
  const dir = deps.stateDir ?? defaultStateDir();
  return {
    acquireSlot: deps.acquireSlot ?? ((engine, o) => acquireSlot(engine, o)),
    recordOutcome: deps.recordOutcome ?? ((engine, reason, o) => recordOutcome(engine, reason, o)),
    appendSearchLog: deps.appendSearchLog ?? ((row, o) => appendSearchLog(row, o)),
    openPage: deps.openPage ?? (async (adapter) => (await import('./cdpPage.ts')).openSearchPage(adapter.homeUrl)),
    now: deps.now ?? Date.now,
    sleep: deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
    stateDir: dir,
    driver: deps.driver ?? ((process.env.BRO_DRIVER || '').trim().toLowerCase() || 'playwright'),
    ...(deps.adapters ? { adapters: deps.adapters } : {}),
  };
}
