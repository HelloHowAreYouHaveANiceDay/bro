import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireSlot, recordOutcome, readEngineStates } from '../engineState.ts';
import { appendSearchLog, readSearchLog } from '../searchLog.ts';
import { search, SearchError, parseEngines, runEngine, type SearchDeps } from './search.ts';
import type { EngineAdapter, EngineId, SearchFacts, SearchPage } from './types.ts';

// Router tests: fake adapters + fake pages, REAL engine state / search log in a temp state dir.
// No network, no browser.

type Scenario = 'ok' | 'block' | 'empty' | 'timeout' | 'nobox';

function fakeAdapter(id: EngineId): EngineAdapter {
  return {
    id,
    homeUrl: `https://${id}.test/`,
    inputSelector: 'input[name=q]',
    isResultsUrl: (u) => u.startsWith(`https://${id}.test/search`),
    unwrapUrl: (h) => (h.startsWith(`https://${id}.test/r?u=`) ? decodeURIComponent(h.slice(`https://${id}.test/r?u=`.length)) : null),
    isOpaque: (h) => h.startsWith(`https://${id}.test/goto`),
    resolveInPage: id === 'google',
    detectBlock: (f) => (f.html.includes('ENGINE-SPECIFIC-WALL') ? { reason: 'captcha', marker: `${id}-wall` } : null),
    parse: (html) => [...html.matchAll(/<a href="([^"]+)">([^<]+)<\/a><p>([^<]*)<\/p>/g)].map((m) => ({ href: m[1]!, title: m[2]!, snippet: m[3]! })),
  };
}

const RESULTS = (id: string, k = 6) =>
  Array.from({ length: k }, (_, i) =>
    i === 0 ? `<a href="https://${id}.test/r?u=${encodeURIComponent('https://site0.example/')}">T0</a><p>s0</p>`
      : i === 1 ? `<a href="https://${id}.test/goto?url=XYZ">T1</a><p>s1</p>`
        : `<a href="https://site${i}.example/">T${i}</a><p>s${i}</p>`).join('');

interface PageLog { opened: string[]; closed: string[]; typed: string[]; pressed: string[]; shots: string[]; resolveCalls: number[] }
let resolveMode: 'ok' | 'blocked' = 'ok';

function fakePage(adapter: EngineAdapter, scenario: Scenario, log: PageLog): SearchPage {
  let submitted = false;
  log.opened.push(adapter.id);
  const facts = (): SearchFacts => {
    if (!submitted) {
      if (scenario === 'nobox') return { url: `https://${adapter.id}.test/sorry`, title: 'x', html: '<p>Our systems have detected unusual traffic from your computer network.</p>' };
      return { url: adapter.homeUrl, title: 'home', html: '<input name=q>' };
    }
    switch (scenario) {
      case 'ok': return { url: `https://${adapter.id}.test/search?q=x`, title: 'r', html: RESULTS(adapter.id) };
      case 'block': return { url: `https://${adapter.id}.test/search?q=x`, title: 'r', html: '<div>ENGINE-SPECIFIC-WALL</div>' + RESULTS(adapter.id) };
      case 'empty': return { url: `https://${adapter.id}.test/search?q=x`, title: 'r', html: '<main>no rows here</main>' };
      default: return { url: adapter.homeUrl, title: 'home', html: '<input name=q>' };
    }
  };
  let value = '';
  return {
    waitForVisible: async () => scenario !== 'nobox',
    click: async () => undefined,
    type: async (t) => { value += t; log.typed.push(t); },
    press: async (k) => { log.pressed.push(`${adapter.id}:${k}`); submitted = true; },
    focusedValue: async () => value,
    facts: async () => facts(),
    screenshot: async (f) => { log.shots.push(f); writeFileSync(f, 'png'); },
    resolveRedirects: async (links) => {
      log.resolveCalls.push(links.length);
      if (resolveMode === 'blocked') return { resolved: new Map(), attempted: 1, stop: 'blocked' as const };
      return { resolved: new Map(links.filter((l) => l.includes('/goto')).map((l) => [l, 'https://resolved.example/goto-target'])), attempted: links.length };
    },
    pause: async () => undefined,
    close: async () => { log.closed.push(adapter.id); },
  };
}

let dir = '';
let log: PageLog;
let clockOffset = 0;
const ZERO_PACING = { BRO_ENGINE_MIN_GAP_MS: '0', BRO_ENGINE_JITTER_MS: '0' };

function deps(scenarios: Partial<Record<EngineId, Scenario>>, extra: Partial<SearchDeps> = {}): Partial<SearchDeps> {
  const adapters = Object.fromEntries((['ddg', 'bing', 'google', 'brave'] as EngineId[]).map((id) => [id, fakeAdapter(id)]));
  return {
    stateDir: dir,
    adapters,
    acquireSlot: (engine, o) => acquireSlot(engine, { ...o, env: ZERO_PACING }),
    recordOutcome: (engine, reason, o) => recordOutcome(engine, reason, { ...o, env: ZERO_PACING }),
    appendSearchLog: (row, o) => appendSearchLog(row, o),
    openPage: async (a) => fakePage(a, scenarios[a.id] ?? 'ok', log),
    // virtual clock: sleeping advances time instantly
    now: () => Date.now() + clockOffset,
    sleep: async (ms) => { clockOffset += ms; },
    driver: 'test',
    ...extra,
  };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bro-search-'));
  log = { opened: [], closed: [], typed: [], pressed: [], shots: [], resolveCalls: [] };
  clockOffset = 0;
  resolveMode = 'ok';
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const month = () => new Date().toISOString().slice(0, 7);

describe('search router', () => {
  it('first engine ok: types on the homepage, unwraps, resolves opaque links, closes its tab, logs one row', async () => {
    const out = await search('best grinder', { n: 5 }, deps({ ddg: 'ok' }));
    expect(out.engine).toBe('ddg');
    expect(out.query).toBe('best grinder');
    expect(out.skipped).toEqual([]);
    expect(out.results.map((r) => r.rank)).toEqual([1, 2, 3, 4, 5]);
    expect(out.results[0]).toEqual({ rank: 1, title: 'T0', url: 'https://site0.example/', snippet: 's0' });
    // ddg (fake) does not resolve in-page: the opaque link stays, flagged unresolved
    expect(out.results[1]).toMatchObject({ url: 'https://ddg.test/goto?url=XYZ', resolved: false });
    expect(Object.keys(out.timing).sort()).toEqual(['nav_ms', 'queue_ms', 'total_ms']);
    expect(log.typed).toEqual(['best grinder']);
    expect(log.pressed).toEqual(['ddg:Enter']);
    expect(log.closed).toEqual(log.opened);
    const rows = readSearchLog(month(), { stateDir: dir });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ engine: 'ddg', reason: 'ok', kind: 'search', query: 'best grinder', resultCount: 5, driver: 'test' });
    expect(readEngineStates({ stateDir: dir }).ddg).toMatchObject({ lastOutcome: 'ok', suspended: false });
  });

  it('google /goto resolution is opt-in: off by default (no extra requests), on with resolve', async () => {
    const raw = await search('q', { engines: ['google'] }, deps({ google: 'ok' }));
    expect(raw.results[1]).toMatchObject({ url: 'https://google.test/goto?url=XYZ', resolved: false });
    expect(log.resolveCalls).toEqual([]);
    const out = await search('q', { engines: ['google'], resolve: true }, deps({ google: 'ok' }));
    expect(out.results[1]).toMatchObject({ url: 'https://resolved.example/goto-target' });
    expect(out.results[1]!.resolved).toBeUndefined();
    expect(log.resolveCalls).toEqual([1]);
    const rows = readSearchLog(month(), { stateDir: dir });
    expect(rows[rows.length - 1]).toMatchObject({ engine: 'google', reason: 'ok', resolve: { attempted: 1, resolved: 1 } });
  });

  it('a resolve that runs into a challenge keeps the rows but suspends the engine (captcha)', async () => {
    resolveMode = 'blocked';
    const out = await search('q', { engines: ['google'], resolve: true }, deps({ google: 'ok' }));
    expect(out.engine).toBe('google');
    expect(out.results.length).toBe(6);
    expect(out.results[1]).toMatchObject({ resolved: false });
    expect(readEngineStates({ stateDir: dir }).google).toMatchObject({ suspended: true, reason: 'captcha' });
    const rows = readSearchLog(month(), { stateDir: dir });
    expect(rows[rows.length - 1]).toMatchObject({ engine: 'google', reason: 'captcha', marker: 'google-resolve-blocked', resultCount: 6 });
  });

  it('falls back in order ddg -> bing -> google -> brave and reports skipped engines with reasons and timing', async () => {
    const out = await search('q', {}, deps({ ddg: 'block', bing: 'empty', google: 'ok' }));
    expect(out.engine).toBe('google');
    expect(out.skipped.map((s) => [s.engine, s.reason])).toEqual([['ddg', 'captcha'], ['bing', 'parse_empty']]);
    expect(out.skipped[0]).toMatchObject({ marker: 'ddg-wall' });
    expect(out.skipped[0]!.screenshot).toMatch(/search-shots/);
    expect(existsSync(out.skipped[0]!.screenshot!)).toBe(true);
    expect(existsSync(out.skipped[0]!.screenshot!.replace(/\.png$/, '.html'))).toBe(true);
    for (const s of out.skipped) expect(typeof s.ms).toBe('number');
    expect(log.opened).toEqual(['ddg', 'bing', 'google']);
    expect(log.closed).toEqual(['ddg', 'bing', 'google']);
  });

  it('a block suspends the engine; the next search skips it as suspended without opening a tab', async () => {
    await search('q', {}, deps({ ddg: 'block', bing: 'ok' }));
    expect(readEngineStates({ stateDir: dir }).ddg).toMatchObject({ suspended: true, reason: 'captcha' });
    log.opened = [];
    const out = await search('q2', {}, deps({ ddg: 'ok', bing: 'ok' }));
    expect(out.engine).toBe('bing');
    expect(out.skipped).toHaveLength(1);
    expect(out.skipped[0]).toMatchObject({ engine: 'ddg', reason: 'suspended' });
    expect(out.skipped[0]!.retry_after).toBeGreaterThan(3500); // ~1 h captcha suspension, in seconds
    expect(log.opened).toEqual(['bing']);
  });

  it('parse_empty is a soft outcome: no captcha/block strikes, and the engine is used again on the next call', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ suspension: { errorStepMs: 20 } }));
    const first = await search('q', {}, deps({ ddg: 'empty', bing: 'ok' }));
    expect(first.skipped).toEqual([expect.objectContaining({ engine: 'ddg', reason: 'parse_empty' })]);
    const st = readEngineStates({ stateDir: dir }).ddg!;
    expect(st).toMatchObject({ reason: 'parse_empty', captchaStrikes: 0, blockStrikes: 0 });
    expect(st.suspendedUntil! - st.lastOutcomeAt!).toBe(20); // the short soft backoff, not a block suspension
    log.opened = [];
    const second = await search('q', {}, deps({ ddg: 'ok' }));
    expect(second.engine).toBe('ddg'); // soft backoff waited out, not reported as suspended
    expect(log.opened).toEqual(['ddg']);
  });

  it('a challenge on the homepage (no search box) is detected before anything is typed', async () => {
    const out = await search('q', {}, deps({ ddg: 'nobox', bing: 'ok' }));
    expect(out.skipped[0]).toMatchObject({ engine: 'ddg', reason: 'captcha', marker: 'google-unusual-traffic' });
    expect(log.typed).toEqual(['q']); // only bing typed
  });

  it('explicit --engine: no fallback; all failing -> SearchError with the spec envelope', async () => {
    const err = await search('q', { engines: ['brave'] }, deps({ brave: 'block' })).catch((e) => e);
    expect(err).toBeInstanceOf(SearchError);
    const env = (err as SearchError).toEnvelope();
    expect(env).toMatchObject({ kind: 'bot-blocked', reason: 'captcha', retriable: true });
    expect(env.retry_after).toBeGreaterThan(3500);
    expect(String(env.screenshot)).toMatch(/brave-brave-wall\.png$/);
    expect(log.opened).toEqual(['brave']);
  });

  it('every engine empty -> no-results; timeouts -> search-failed', async () => {
    const empty = (await search('q', { engines: ['ddg', 'bing'] }, deps({ ddg: 'empty', bing: 'empty' })).catch((e) => e)) as SearchError;
    expect(empty.toEnvelope()).toMatchObject({ kind: 'no-results', reason: 'parse_empty', retriable: false });
    const slow = (await search('q', { engines: ['google'] }, deps({ google: 'timeout' })).catch((e) => e)) as SearchError;
    expect(slow.toEnvelope()).toMatchObject({ kind: 'search-failed', reason: 'timeout' });
    // the swallowed Enter was pressed again exactly once
    expect(log.pressed.filter((p) => p === 'google:Enter')).toHaveLength(2);
  });

  it('pacing refusal (rate_limited_local) skips the engine without opening a tab', async () => {
    const d = deps({ ddg: 'ok', bing: 'ok' }, {
      acquireSlot: (engine, o) => acquireSlot(engine, { ...o, maxWaitMs: 0, env: { BRO_ENGINE_MIN_GAP_MS: '60000', BRO_ENGINE_JITTER_MS: '0' } }),
    });
    await search('q', { engines: ['ddg'] }, d);
    log.opened = [];
    const out = await search('q', {}, d);
    expect(out.skipped[0]).toMatchObject({ engine: 'ddg', reason: 'rate_limited_local' });
    expect(out.engine).toBe('bing');
    expect(log.opened).toEqual(['bing']);
  });

  it('a local browser failure is not blamed on the engine', async () => {
    const d = deps({}, { openPage: async () => { throw new Error('no scratch browser'); } });
    await expect(search('q', { engines: ['ddg'] }, d)).rejects.toThrow('no scratch browser');
    expect(readEngineStates({ stateDir: dir }).ddg?.lastOutcome ?? null).toBeNull();
  });

  it('validates input', async () => {
    await expect(search('  ', {}, deps({}))).rejects.toMatchObject({ kind: 'bad-args' });
    await expect(search('q', { n: 0 }, deps({}))).rejects.toMatchObject({ kind: 'bad-args' });
    await expect(search('q', { maxWaitMs: Number.NaN }, deps({}))).rejects.toMatchObject({ kind: 'bad-args' });
    expect(parseEngines('google, ddg,google')).toEqual(['google', 'ddg']);
    expect(parseEngines('duckduckgo')).toEqual(['ddg']);
    expect(parseEngines(undefined)).toBeUndefined();
    expect(() => parseEngines('yahoo')).toThrow(/unknown engine/);
  });

  it('runEngine always closes the tab, even when the page throws mid-run', async () => {
    const d = deps({});
    const adapter = fakeAdapter('ddg');
    let closed = 0;
    const page: SearchPage = {
      ...fakePage(adapter, 'ok', log),
      click: async () => { throw new Error('boom'); },
      close: async () => { closed++; },
    };
    const a = await runEngine(adapter, 'q', {}, {
      ...(d as SearchDeps), stateDir: dir, openPage: async () => page,
    });
    expect(a.reason).toBe('error');
    expect(a.message).toMatch(/boom/);
    expect(closed).toBe(1);
  });
});
