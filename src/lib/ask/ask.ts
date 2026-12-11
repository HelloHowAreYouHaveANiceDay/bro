import fs from 'node:fs';
import path from 'node:path';
import {
  acquireSlot, recordOutcome, resolveEngineConfig, stateDir as defaultStateDir, DEFAULT_PACING,
  type OutcomeReason, type PacingConfig, type SlotResult,
} from '../engineState.ts';
import { appendSearchLog, type SearchLogRow } from '../searchLog.ts';
import { detectBlock, type BlockHit } from '../blockDetect.ts';
import { BroError } from '../errors.ts';
import { evidenceBase } from '../search/search.ts';
import type { SearchFacts } from '../search/types.ts';
import { ASK_ADAPTERS, ASK_DEFAULT_ORDER } from './engines/index.ts';
import { finalizeCitations, sha256 } from './extract.ts';
import { ASK_ENGINE_IDS, type AskAdapter, type AskAttempt, type AskEngineId, type AskPage, type Citation, type Extracted } from './types.ts';

/**
 * `bro ask`: one prompt through logged-out AI answer engines with fallback, under the same
 * host-wide engine state, block detection and JSONL log as `bro search` (#41/#42).
 *
 * Per engine call: acquireSlot (AI pacing) -> own tab on the HOMEPAGE -> [entry click] -> human
 * click/type -> submit -> poll page facts; detectBlock (shared + engine) BEFORE extracting -> wait
 * until the answer text stops changing (stable for `stableMs`, bounded by `maxAnswerMs`) -> open the
 * engine's sources list once -> extract answer + citations -> recordOutcome -> appendSearchLog;
 * stray tabs a chip opened and our own tab are closed before returning. Nothing here interacts
 * with a challenge.
 */

/**
 * AI engines answer slowly and watch for bursts harder than SERPs: at least 30 s (+ up to 15 s
 * jitter) between prompts per engine, at most 6 per 10 minutes. Applied only where the operator has
 * not configured the key (config.json / BRO_ENGINE_*), so their settings still win.
 */
export const AI_PACING: Readonly<PacingConfig> = Object.freeze({ minGapMs: 30_000, jitterMs: 15_000, budgetMax: 6, budgetWindowMs: 10 * 60_000 });

export function askPacing(engine: string, opts: { stateDir?: string; env?: NodeJS.ProcessEnv } = {}): PacingConfig {
  const eff = resolveEngineConfig(engine, opts);
  const out = { ...AI_PACING };
  for (const k of Object.keys(AI_PACING) as Array<keyof PacingConfig>) {
    // a value that differs from the generic default was configured on purpose: keep it
    if (eff[k] !== DEFAULT_PACING[k]) out[k] = eff[k];
  }
  return out;
}

export interface AskOpts {
  /** engines to try, in order (default perplexity, brave-ask, bing-copilot, google-ai-mode) */
  engines?: AskEngineId[];
  /** per engine: max wait for a pacing slot (default 60 s) */
  maxWaitMs?: number;
  /** answer counts as finished once its text is unchanged this long (default 3 s) */
  stableMs?: number;
  /** submit -> settled answer deadline (default 60 s) */
  maxAnswerMs?: number;
  /** also save each answer page's HTML (after the sources list opened) here */
  saveHtmlDir?: string;
}

export interface AskDeps {
  acquireSlot: (engine: string, opts: { maxWaitMs: number; stateDir: string; config: PacingConfig }) => Promise<SlotResult>;
  recordOutcome: (engine: string, reason: OutcomeReason, opts: { stateDir: string }) => Promise<unknown>;
  appendSearchLog: (row: SearchLogRow, opts: { stateDir: string }) => unknown;
  openPage: (adapter: AskAdapter) => Promise<AskPage>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  stateDir: string;
  env: NodeJS.ProcessEnv;
  driver?: string;
  adapters?: Partial<Record<AskEngineId, AskAdapter>>;
}

export type AskSkipReason = OutcomeReason | 'unsupported';

export interface SkippedAskEngine {
  engine: AskEngineId;
  reason: AskSkipReason;
  ms: number;
  retry_after?: number;
  marker?: string;
  screenshot?: string;
  message?: string;
}

export interface AskOutput {
  engine: AskEngineId;
  prompt: string;
  answer: { text: string; chars: number; sha256: string; complete: boolean };
  citations: Citation[];
  skipped: SkippedAskEngine[];
  timing: { queue_ms: number; nav_ms: number; answer_ms: number; total_ms: number };
  tabs?: { before: number; after: number; closed: number };
}

const BLOCK_REASONS: ReadonlySet<AskSkipReason> = new Set(['captcha', 'rate_limited', 'access_denied', 'suspended', 'rate_limited_local']);

const sec = (ms: number | undefined) => (ms === undefined ? undefined : Math.ceil(ms / 1000));

/** Every engine failed. Same envelope shape as SearchError: {kind, reason, retry_after, screenshot, attempts}. */
export class AskError extends BroError {
  readonly askKind: 'bot-blocked' | 'no-answer' | 'unsupported' | 'ask-failed';
  readonly reason: AskSkipReason;
  readonly retryAfter?: number;
  readonly screenshot?: string;
  readonly attempts: SkippedAskEngine[];

  constructor(prompt: string, attempts: SkippedAskEngine[]) {
    const blocked = attempts.some((a) => BLOCK_REASONS.has(a.reason));
    const tried = attempts.filter((a) => a.reason !== 'unsupported');
    const allUnsupported = attempts.length > 0 && tried.length === 0;
    const allEmpty = tried.length > 0 && tried.every((a) => a.reason === 'parse_empty');
    const askKind = allUnsupported ? 'unsupported' : blocked ? 'bot-blocked' : allEmpty ? 'no-answer' : 'ask-failed';
    const last = attempts[attempts.length - 1];
    const retries = attempts.map((a) => a.retry_after).filter((v): v is number => typeof v === 'number');
    const summary = attempts.map((a) => `${a.engine}: ${a.reason}`).join(', ') || 'no engines to try';
    const short = prompt.length > 80 ? `${prompt.slice(0, 77)}...` : prompt;
    super(askKind === 'unsupported' ? 'bad-args' : askKind === 'bot-blocked' ? 'bot-blocked' : askKind === 'no-answer' ? 'not-found' : 'internal', `ask failed for "${short}" (${summary})`, {
      retriable: askKind === 'bot-blocked' || askKind === 'ask-failed',
      hint: askKind === 'unsupported'
        ? `not implemented yet; default engines: ${ASK_DEFAULT_ORDER.join(', ')}`
        : askKind === 'bot-blocked'
          ? 'engines are blocked, walled or cooling down; retry after retry_after seconds -- never solve a challenge'
          : askKind === 'no-answer'
            ? 'every engine reached an answer page but no answer text was found: selector rot (see the saved HTML under the state dir)'
            : 'engines timed out or errored; see attempts',
      detail: { attempts },
    });
    this.askKind = askKind;
    this.reason = last?.reason ?? 'error';
    this.retryAfter = retries.length ? Math.min(...retries) : undefined;
    this.screenshot = attempts.find((a) => a.screenshot)?.screenshot;
    this.attempts = attempts;
  }

  override toEnvelope(): Record<string, unknown> {
    return {
      kind: this.askKind,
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

const ALIASES: Record<string, AskEngineId> = {
  pplx: 'perplexity', brave: 'brave-ask', 'brave-ai': 'brave-ask', bing: 'bing-copilot', copilot: 'bing-copilot',
  'copilot-search': 'bing-copilot', google: 'google-ai-mode', 'ai-mode': 'google-ai-mode', aimode: 'google-ai-mode',
  duckai: 'duck-ai', 'duck.ai': 'duck-ai', ddg: 'duck-ai',
};

export function parseAskEngines(spec: string | undefined): AskEngineId[] | undefined {
  if (!spec) return undefined;
  const out: AskEngineId[] = [];
  for (const raw of spec.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)) {
    const id = (ALIASES[raw] ?? raw) as AskEngineId;
    if (!(ASK_ENGINE_IDS as readonly string[]).includes(id)) {
      throw new BroError('bad-args', `unknown engine "${raw}"`, { hint: `engines: ${ASK_ENGINE_IDS.join(', ')}`, detail: { available: [...ASK_ENGINE_IDS] } });
    }
    if (!out.includes(id)) out.push(id);
  }
  return out.length ? out : undefined;
}

/** shared detectBlock first, then the engine's own markers */
export function askBlockOf(adapter: AskAdapter, facts: SearchFacts): BlockHit | null {
  return detectBlock(facts) ?? adapter.detectBlock?.(facts) ?? null;
}

const norm = (s: string) => s.replace(/\s+/g, ' ').trim();

/** One engine call (never throws for engine-side problems; a broken local browser rethrows). */
export async function runAskEngine(adapter: AskAdapter, prompt: string, opts: AskOpts, deps: AskDeps): Promise<AskAttempt> {
  const t0 = deps.now();
  const blank = { text: '', complete: false, citations: [] as Citation[], queue_ms: 0, nav_ms: 0, answer_ms: 0 };
  if (adapter.unsupported) {
    return { engine: adapter.id, reason: 'unsupported', ...blank, total_ms: 0, message: adapter.unsupported };
  }
  const log = (a: AskAttempt) => {
    try {
      deps.appendSearchLog({
        engine: a.engine, reason: a.reason as OutcomeReason, kind: 'ask', query: prompt, queueWaitMs: a.queue_ms, navMs: a.nav_ms,
        answerMs: a.answer_ms, totalMs: a.total_ms, resultCount: a.citations.length, answerChars: a.text.length,
        ...(a.text ? { answerSha256: sha256(a.text), complete: a.complete } : {}),
        ...(a.url ? { url: a.url } : {}), ...(a.marker ? { marker: a.marker } : {}), ...(a.screenshot ? { screenshot: a.screenshot } : {}),
        ...(a.message ? { message: a.message } : {}), ...(a.tabs ? { tabs: a.tabs } : {}), ...(deps.driver ? { driver: deps.driver } : {}),
      }, { stateDir: deps.stateDir });
    } catch (e) {
      process.stderr.write(`bro ask: could not append search log: ${(e as Error).message}\n`);
    }
  };

  const config = askPacing(adapter.id, { stateDir: deps.stateDir, env: deps.env });
  const slot = await deps.acquireSlot(adapter.id, { maxWaitMs: opts.maxWaitMs ?? 60_000, stateDir: deps.stateDir, config });
  if (!slot.ok) {
    const a: AskAttempt = {
      engine: adapter.id, reason: slot.reason, ...blank, queue_ms: deps.now() - t0, total_ms: deps.now() - t0,
      retry_after_ms: slot.retryAfterMs, ...(slot.suspendedReason ? { message: `suspended after ${slot.suspendedReason}` } : {}),
    };
    log(a);
    return a; // local refusal: nothing navigated, no engine state change
  }
  const queue_ms = slot.waitedMs;
  const navStart = deps.now();
  const page = await deps.openPage(adapter); // a broken local browser is not the engine's fault: rethrow
  const during = await page.tabCount().catch(() => -1);
  let lastFacts: SearchFacts | null = null;
  let submitAt: number | null = null;
  let cleaned = false;
  let tabs: AskAttempt['tabs'];
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    const closedStrays = await page.closeStrayTabs().catch(() => 0);
    await page.close().catch(() => undefined);
    // /json/close returns before the tab is gone: give the count a moment to settle
    let after = await page.tabCount().catch(() => -1);
    for (let i = 0; i < 10 && during >= 0 && after > during - 1; i++) {
      await deps.sleep(200);
      after = await page.tabCount().catch(() => -1);
    }
    if (during >= 0 && after >= 0) tabs = { before: during - 1, after, closed: closedStrays };
  };
  const finish = async (reason: OutcomeReason, rest: Partial<AskAttempt> = {}): Promise<AskAttempt> => {
    await cleanup();
    const end = deps.now();
    const nav_ms = (submitAt ?? end) - navStart;
    const a: AskAttempt = {
      engine: adapter.id, reason, ...blank, queue_ms, nav_ms, answer_ms: submitAt === null ? 0 : end - submitAt, total_ms: end - t0,
      ...(lastFacts?.url ? { url: lastFacts.url } : {}), ...(tabs ? { tabs } : {}), ...rest,
    };
    try {
      const o = (await deps.recordOutcome(adapter.id, reason, { stateDir: deps.stateDir })) as { suspendedUntil?: number | null } | undefined;
      if (reason !== 'ok' && o && typeof o.suspendedUntil === 'number') a.retry_after_ms = Math.max(0, o.suspendedUntil - deps.now());
    } catch (e) {
      a.message = [a.message, `recordOutcome failed: ${(e as Error).message}`].filter(Boolean).join('; ');
    }
    log(a);
    return a;
  };
  const evidence = (tag: string, facts: SearchFacts) => {
    const base = evidenceBase(deps.stateDir, adapter.id, tag, deps.now());
    try {
      fs.mkdirSync(path.dirname(base), { recursive: true });
      fs.writeFileSync(`${base}.html`, facts.html);
    } catch { /* best effort */ }
    return base;
  };
  const onBlock = async (hit: BlockHit, facts: SearchFacts): Promise<AskAttempt> => {
    const base = evidence(hit.marker, facts);
    let shot: string | undefined;
    try {
      await page.screenshot(`${base}.png`);
      shot = `${base}.png`;
    } catch { /* evidence is best effort */ }
    return finish(hit.reason, { marker: hit.marker, ...(shot ? { screenshot: shot } : {}) });
  };
  /** a control never showed up: a block page explains it, otherwise it is a timeout */
  const missing = async (what: string): Promise<AskAttempt> => {
    lastFacts = await page.facts();
    const hit = askBlockOf(adapter, lastFacts);
    if (hit) return onBlock(hit, lastFacts);
    evidence(`missing-${what}`, lastFacts);
    return finish('timeout', { message: `${what} never became visible` });
  };

  try {
    if (adapter.entry) {
      if (!(await page.waitForVisible(adapter.entry, 15_000))) return await missing('entry control');
      await page.pause('glance');
      if (!(await page.click(adapter.entry))) return await missing('entry control');
    }
    if (!(await page.waitForVisible(adapter.input, 15_000))) return await missing('prompt box');
    await page.pause('read');
    if (!(await page.click(adapter.input))) return await missing('prompt box');
    await page.type(prompt);
    const typed = norm(await page.focusedValue());
    if (typed !== norm(prompt)) return await finish('error', { message: `typed prompt did not land in the prompt box (got ${JSON.stringify(typed.slice(0, 80))})` });
    await page.pause('beforeSubmit');
    if (adapter.submit === 'enter') await page.press('Enter');
    else if (!(await page.click(adapter.submit))) return await finish('error', { message: `submit control ${adapter.submit.selector} not found` });
    submitAt = deps.now();

    const stableMs = opts.stableMs ?? 3_000;
    const deadline = submitAt + (opts.maxAnswerMs ?? 60_000);
    let best: Extracted = { text: '', citations: [] };
    let prev = '';
    let stableSince = 0;
    let complete = false;
    let enterRetried = false;
    for (;;) {
      await deps.sleep(1_000);
      const facts = await page.facts();
      lastFacts = facts;
      const hit = askBlockOf(adapter, facts); // BEFORE extracting
      if (hit) return await onBlock(hit, facts);
      if (adapter.isAnswerUrl(facts.url)) {
        const ext = adapter.extract(facts.html, facts.url);
        if (ext.text) {
          best = ext;
          if (ext.text !== prev) {
            prev = ext.text;
            stableSince = deps.now();
          } else if (!ext.busy && deps.now() - stableSince >= stableMs) {
            complete = true;
            break;
          }
        }
      } else if (adapter.submit === 'enter' && !enterRetried && deps.now() - submitAt > 8_000) {
        // the Enter was swallowed (box not ready); one more press, never more
        enterRetried = true;
        await page.press('Enter');
      }
      if (deps.now() > deadline) break;
    }
    if (!best.text) {
      const onAnswer = !!lastFacts && adapter.isAnswerUrl(lastFacts.url);
      if (lastFacts) evidence(onAnswer ? 'parse_empty' : 'timeout', lastFacts);
      return await finish(onAnswer ? 'parse_empty' : 'timeout', { message: onAnswer ? 'answer page showed no answer text' : 'no answer page before the deadline' });
    }

    // list every source once (a side panel / dialog in the same tab), then read citations again
    if (adapter.expandSources && (await page.click(adapter.expandSources).catch(() => false))) {
      await page.pause('glance');
      let count = -1;
      for (let i = 0; i < 4; i++) {
        await deps.sleep(800);
        const facts = await page.facts();
        const hit = askBlockOf(adapter, facts);
        if (hit) return await onBlock(hit, facts);
        lastFacts = facts;
        const ext = adapter.extract(facts.html, facts.url);
        if (ext.citations.length >= best.citations.length) best = { ...best, citations: ext.citations, text: ext.text.length >= best.text.length ? ext.text : best.text };
        if (ext.citations.length === count) break;
        count = ext.citations.length;
      }
    }
    if (opts.saveHtmlDir && lastFacts) {
      try {
        fs.mkdirSync(opts.saveHtmlDir, { recursive: true });
        fs.writeFileSync(path.join(opts.saveHtmlDir, `${new Date(deps.now()).toISOString().replace(/[:.]/g, '-')}-${adapter.id}.html`), lastFacts.html);
      } catch { /* best effort */ }
    }
    return await finish('ok', { text: best.text, complete, citations: finalizeCitations(adapter, best.citations) });
  } catch (e) {
    return await finish('error', { message: (e as Error).message?.slice(0, 300) });
  } finally {
    await cleanup();
  }
}

function toSkipped(a: AskAttempt): SkippedAskEngine {
  return {
    engine: a.engine, reason: a.reason, ms: a.total_ms,
    ...(a.retry_after_ms !== undefined ? { retry_after: sec(a.retry_after_ms) } : {}),
    ...(a.marker ? { marker: a.marker } : {}), ...(a.screenshot ? { screenshot: a.screenshot } : {}), ...(a.message ? { message: a.message } : {}),
  };
}

/** Try engines in order until one answers; throws AskError when none does. */
export async function ask(prompt: string, opts: AskOpts = {}, deps?: Partial<AskDeps>): Promise<AskOutput> {
  const p = prompt.trim();
  if (!p) throw new BroError('bad-args', 'usage: bro ask "<prompt>" [--engine perplexity|brave-ask|bing-copilot|google-ai-mode[,..]] [--json]');
  if (p.length > 2000) throw new BroError('bad-args', `prompt is ${p.length} chars; max 2000`);
  for (const [k, v] of [['--max-wait', opts.maxWaitMs], ['stableMs', opts.stableMs], ['maxAnswerMs', opts.maxAnswerMs]] as const) {
    if (v !== undefined && !(Number.isFinite(v) && v >= 0)) throw new BroError('bad-args', `${k} must be a non-negative number of ms, got ${String(v)}`);
  }
  const d = resolveDeps(deps);
  const t0 = d.now();
  const skipped: SkippedAskEngine[] = [];
  for (const id of opts.engines ?? ASK_DEFAULT_ORDER) {
    const a = await runAskEngine(d.adapters?.[id] ?? ASK_ADAPTERS[id], p, opts, d);
    if (a.reason === 'ok' && a.text) {
      return {
        engine: id, prompt: p,
        answer: { text: a.text, chars: a.text.length, sha256: sha256(a.text), complete: a.complete },
        citations: a.citations, skipped,
        timing: { queue_ms: a.queue_ms, nav_ms: a.nav_ms, answer_ms: a.answer_ms, total_ms: d.now() - t0 },
        ...(a.tabs ? { tabs: a.tabs } : {}),
      };
    }
    skipped.push(toSkipped(a));
  }
  throw new AskError(p, skipped);
}

function resolveDeps(deps: Partial<AskDeps> = {}): AskDeps {
  const env = deps.env ?? process.env;
  return {
    acquireSlot: deps.acquireSlot ?? ((engine, o) => acquireSlot(engine, { ...o, env })),
    recordOutcome: deps.recordOutcome ?? ((engine, reason, o) => recordOutcome(engine, reason, { ...o, env })),
    appendSearchLog: deps.appendSearchLog ?? ((row, o) => appendSearchLog(row, o)),
    openPage: deps.openPage ?? (async (adapter) => (await import('./cdpPage.ts')).openAskPage(adapter.homeUrl)),
    now: deps.now ?? Date.now,
    sleep: deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
    stateDir: deps.stateDir ?? defaultStateDir(env),
    env,
    driver: deps.driver ?? ((env.BRO_DRIVER || '').trim().toLowerCase() || 'playwright'),
    ...(deps.adapters ? { adapters: deps.adapters } : {}),
  };
}
