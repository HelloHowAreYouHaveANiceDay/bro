import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireSlot, recordOutcome, readEngineStates } from '../engineState.ts';
import { readSearchLog } from '../searchLog.ts';
import { AI_PACING, ask, AskError, askPacing, parseAskEngines, runAskEngine, type AskDeps } from './ask.ts';
import { ASK_ADAPTERS } from './engines/index.ts';
import type { AskAdapter, AskEngineId, AskPage, Extracted } from './types.ts';

// Router tests: fake adapters + fake pages, REAL engine state / search log in a temp state dir,
// fake clock. No network, no browser.

type Scenario = 'ok' | 'captcha' | 'wall' | 'empty' | 'timeout' | 'nobox' | 'streaming' | 'busy' | 'stray' | 'mistype';

function fakeAdapter(id: AskEngineId, opts: { expand?: boolean; clickSubmit?: boolean } = {}): AskAdapter {
  return {
    id,
    homeUrl: `https://${id}.test/`,
    input: { selector: '#q' },
    submit: opts.clickSubmit ? { selector: '#ask' } : 'enter',
    isAnswerUrl: (u) => u.startsWith(`https://${id}.test/answer`),
    ...(opts.expand ? { expandSources: { selector: 'button', text: /sources/ } } : {}),
    detectBlock: (f) => (f.html.includes('ENGINE-WALL') ? { reason: 'rate_limited', marker: `${id}-wall` } : null),
    extract: (html): Extracted => ({
      text: /<answer>([^<]*)<\/answer>/.exec(html)?.[1] ?? '',
      citations: [...html.matchAll(/<a href="([^"]+)" data-s="(\w+)">([^<]*)<\/a>/g)].map((m) => ({ href: m[1]!, surface: m[2] as 'inline', title: m[3]! })),
      ...(html.includes('<busy/>') ? { busy: true } : {}),
    }),
  };
}

interface PageLog { opened: string[]; closed: string[]; typed: string[]; pressed: string[]; clicked: string[]; shots: string[]; strays: number }

let clock = 1_000_000;
const tick = async (ms: number) => { clock += ms; };

function fakePage(adapter: AskAdapter, scenario: Scenario, log: PageLog): AskPage {
  let submitted = false;
  let polls = 0;
  let expanded = false;
  let tabs = 2; // about:blank + ours
  log.opened.push(adapter.id);
  const home = { url: adapter.homeUrl, title: 'home', html: '<div id=q></div>' };
  const cites = '<a href="https://a.example/1" data-s="inline">A1</a><a href="https://a.example/1" data-s="sources">dup</a>';
  const facts = () => {
    if (!submitted) {
      if (scenario === 'nobox') return { url: `https://${adapter.id}.test/sorry`, title: 'x', html: '<p>Our systems have detected unusual traffic from your computer network.</p>' };
      return home;
    }
    polls++;
    const url = `https://${adapter.id}.test/answer/1`;
    switch (scenario) {
      case 'captcha': return { url, title: 'Just a moment...', html: '<p>checking</p>' };
      case 'wall': return { url, title: 'a', html: '<answer>Sign up</answer>ENGINE-WALL' };
      case 'empty': return { url, title: 'a', html: '<main></main>' };
      case 'timeout': return home;
      case 'streaming': return { url, title: 'a', html: `<answer>${'x'.repeat(polls)}</answer>` };
      case 'busy': return { url, title: 'a', html: `<answer>steady</answer>${polls < 8 ? '<busy/>' : ''}` };
      default: {
        const text = polls < 2 ? 'Partial' : 'Partial answer, finished.';
        const more = expanded ? '<a href="https://b.example/2" data-s="sources">B2</a>' : '';
        return { url, title: 'a', html: `<answer>${text}</answer>${cites}${more}` };
      }
    }
  };
  let value = '';
  return {
    waitForVisible: async () => scenario !== 'nobox',
    click: async (spec) => {
      log.clicked.push(`${adapter.id}:${spec.selector}`);
      if (spec.selector === '#ask') submitted = true;
      if (spec.selector === 'button') expanded = true;
      return true;
    },
    type: async (t) => { value += scenario === 'mistype' ? t.slice(1) : t; log.typed.push(t); },
    press: async (k) => { log.pressed.push(`${adapter.id}:${k}`); submitted = true; },
    focusedValue: async () => value,
    facts: async () => facts(),
    screenshot: async (f) => { log.shots.push(f); writeFileSync(f, 'png'); },
    pause: async () => undefined,
    tabCount: async () => tabs,
    closeStrayTabs: async () => { const n = scenario === 'stray' ? 2 : 0; log.strays += n; return n; },
    close: async () => { log.closed.push(adapter.id); tabs = 1; },
  };
}

let dir = '';
let log: PageLog;
const ZERO = { BRO_ENGINE_MIN_GAP_MS: '0', BRO_ENGINE_JITTER_MS: '0' };
const ALL: AskEngineId[] = ['perplexity', 'brave-ask', 'bing-copilot', 'google-ai-mode'];

function deps(scenarios: Partial<Record<AskEngineId, Scenario>>, extra: Partial<AskDeps> = {}, adapterOpts: Parameters<typeof fakeAdapter>[1] = {}): Partial<AskDeps> {
  const env = { ...process.env, ...ZERO };
  return {
    stateDir: dir,
    env,
    adapters: Object.fromEntries(ALL.map((id) => [id, fakeAdapter(id, adapterOpts)])),
    openPage: async (a) => fakePage(a, scenarios[a.id] ?? 'ok', log),
    now: () => clock,
    sleep: tick,
    driver: 'patchright',
    ...extra,
  };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bro-ask-'));
  log = { opened: [], closed: [], typed: [], pressed: [], clicked: [], shots: [], strays: 0 };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const month = () => new Date().toISOString().slice(0, 7);

describe('ask router', () => {
  it('first engine answers: text settles, citations de-duplicated, outcome ok, one log row, tab closed', async () => {
    const out = await ask('  best robot vacuum 2026 ', {}, deps({}));
    expect(out).toMatchObject({
      engine: 'perplexity', prompt: 'best robot vacuum 2026', skipped: [],
      answer: { text: 'Partial answer, finished.', chars: 25, complete: true },
      citations: [{ ord: 1, url: 'https://a.example/1', domain: 'a.example', title: 'A1', surface: 'inline' }],
      tabs: { before: 1, after: 1, closed: 0 },
    });
    expect(out.answer.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(out.timing.answer_ms).toBeGreaterThanOrEqual(3_000); // stable for >= 3 s
    expect(log.opened).toEqual(['perplexity']);
    expect(log.closed).toEqual(['perplexity']);
    expect(log.typed).toEqual(['best robot vacuum 2026']);
    expect(readEngineStates({ stateDir: dir })['perplexity']).toMatchObject({ lastOutcome: 'ok' });
    const rows = readSearchLog(month(), { stateDir: dir });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ engine: 'perplexity', kind: 'ask', reason: 'ok', query: 'best robot vacuum 2026', resultCount: 1, answerChars: 25, driver: 'patchright', tabs: { before: 1, after: 1, closed: 0 } });
  });

  it('a challenge stops that engine (evidence saved, captcha recorded) and falls back; a wall is rate_limited', async () => {
    const out = await ask('q', {}, deps({ perplexity: 'captcha', 'brave-ask': 'wall' }));
    expect(out.engine).toBe('bing-copilot');
    expect(out.skipped.map((s) => [s.engine, s.reason, s.marker])).toEqual([
      ['perplexity', 'captcha', 'cloudflare-challenge'], ['brave-ask', 'rate_limited', 'brave-ask-wall'],
    ]);
    expect(out.skipped[0]!.retry_after).toBeGreaterThanOrEqual(3600);
    expect(out.skipped[1]!.retry_after).toBeGreaterThanOrEqual(180);
    for (const s of out.skipped) {
      expect(existsSync(s.screenshot!)).toBe(true);
      expect(existsSync(s.screenshot!.replace(/\.png$/, '.html'))).toBe(true);
    }
    expect(log.closed).toEqual(['perplexity', 'brave-ask', 'bing-copilot']); // every tab closed
    const st = readEngineStates({ stateDir: dir });
    expect(st['perplexity']).toMatchObject({ suspended: true, reason: 'captcha' });
    expect(st['brave-ask']).toMatchObject({ suspended: true, reason: 'rate_limited' });
  });

  it('a suspended engine is skipped without opening a tab', async () => {
    await recordOutcome('perplexity', 'captcha', { stateDir: dir });
    const out = await ask('q', {}, deps({}));
    expect(out.engine).toBe('brave-ask');
    expect(out.skipped).toMatchObject([{ engine: 'perplexity', reason: 'suspended', message: 'suspended after captcha' }]);
    expect(log.opened).toEqual(['brave-ask']);
  });

  it('AI pacing: >= 30 s between prompts per engine by default; a second ask inside the gap is refused locally', async () => {
    const d = deps({}, { env: { ...process.env } }); // no BRO_ENGINE_* overrides
    await ask('q1', { engines: ['brave-ask'] }, d);
    const err = await ask('q2', { engines: ['brave-ask'], maxWaitMs: 0 }, d).catch((e) => e);
    expect(err).toBeInstanceOf(AskError);
    expect(err.toEnvelope()).toMatchObject({ kind: 'bot-blocked', reason: 'rate_limited_local' });
    expect(err.attempts[0].retry_after).toBeGreaterThanOrEqual(29);
    expect(log.opened).toEqual(['brave-ask']);
  });

  it('askPacing: AI defaults unless the operator configured the key', () => {
    expect(askPacing('perplexity', { stateDir: dir, env: {} })).toEqual(AI_PACING);
    expect(AI_PACING).toMatchObject({ minGapMs: 30_000, budgetMax: 6, budgetWindowMs: 600_000 });
    expect(askPacing('perplexity', { stateDir: dir, env: { BRO_ENGINE_PERPLEXITY_MIN_GAP_MS: '5000' } }).minGapMs).toBe(5000);
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ engines: { 'brave-ask': { budgetMax: 3 } } }));
    expect(askPacing('brave-ask', { stateDir: dir, env: {} })).toMatchObject({ budgetMax: 3, minGapMs: 30_000 });
  });

  it('acquireSlot receives the AI pacing config', async () => {
    const seen: unknown[] = [];
    await ask('q', { engines: ['perplexity'] }, deps({}, {
      env: {},
      acquireSlot: async (engine, o) => { seen.push(o.config); return acquireSlot(engine, { ...o, env: ZERO }); },
    }));
    expect(seen).toEqual([AI_PACING]);
  });

  it('an answer that never stops changing is cut at maxAnswerMs and flagged complete:false', async () => {
    const out = await ask('q', { engines: ['perplexity'], maxAnswerMs: 10_000 }, deps({ perplexity: 'streaming' }));
    expect(out.answer.complete).toBe(false);
    expect(out.answer.text.length).toBeGreaterThan(5);
    expect(out.timing.answer_ms).toBeLessThanOrEqual(11_000);
  });

  it('a busy marker holds the answer open even when the text is stable', async () => {
    const out = await ask('q', { engines: ['perplexity'] }, deps({ perplexity: 'busy' }));
    expect(out.answer).toMatchObject({ text: 'steady', complete: true });
    expect(out.timing.answer_ms).toBeGreaterThanOrEqual(8_000);
  });

  it('expandSources is clicked once after the answer settled and adds the listed sources', async () => {
    const out = await ask('q', { engines: ['perplexity'] }, deps({}, {}, { expand: true }));
    expect(log.clicked.filter((c) => c === 'perplexity:button')).toHaveLength(1);
    expect(out.citations.map((c) => [c.ord, c.url, c.surface])).toEqual([[1, 'https://a.example/1', 'inline'], [2, 'https://b.example/2', 'sources']]);
  });

  it('a click submit (Brave Ask) clicks the control and never presses Enter', async () => {
    const out = await ask('q', { engines: ['brave-ask'] }, deps({}, {}, { clickSubmit: true }));
    expect(out.engine).toBe('brave-ask');
    expect(log.clicked).toContain('brave-ask:#ask');
    expect(log.pressed).toEqual([]);
  });

  it('tabs a chip opened are closed and counted', async () => {
    const out = await ask('q', { engines: ['perplexity'] }, deps({ perplexity: 'stray' }));
    expect(out.tabs).toEqual({ before: 1, after: 1, closed: 2 });
  });

  it('parse_empty / timeout / missing prompt box / mistyped prompt are soft failures; all failing -> AskError', async () => {
    const err = await ask('q', {}, deps({ perplexity: 'empty', 'brave-ask': 'timeout', 'bing-copilot': 'nobox', 'google-ai-mode': 'mistype' }, {}, {})).catch((e) => e);
    expect(err).toBeInstanceOf(AskError);
    expect(err.attempts.map((a: { engine: string; reason: string }) => `${a.engine}:${a.reason}`)).toEqual([
      'perplexity:parse_empty', 'brave-ask:timeout', 'bing-copilot:captcha', 'google-ai-mode:error',
    ]);
    // a missing box on a /sorry page is a block (with evidence), not a timeout
    expect(err.attempts[2].marker).toBe('google-unusual-traffic');
    expect(err.toEnvelope()).toMatchObject({ kind: 'bot-blocked', retriable: true });
    expect(log.closed).toHaveLength(4);
    const rows = readSearchLog(month(), { stateDir: dir });
    expect(rows.map((r) => r.reason)).toEqual(['parse_empty', 'timeout', 'captcha', 'error']);
    // the empty answer page was kept for selector repair
    const shots = readdirSync(join(dir, 'search-shots'), { recursive: true }).map(String);
    expect(shots.some((f) => /perplexity-parse_empty\.html$/.test(f))).toBe(true);
  });

  it('every engine reaching an answer page with no text -> kind no-answer', async () => {
    const err = await ask('q', {}, deps({ perplexity: 'empty', 'brave-ask': 'empty', 'bing-copilot': 'empty', 'google-ai-mode': 'empty' })).catch((e) => e);
    expect(err.toEnvelope()).toMatchObject({ kind: 'no-answer', reason: 'parse_empty', retriable: false });
  });

  it('opt-in engines that are not implemented refuse cleanly (no slot, no tab, no log)', async () => {
    const err = await ask('q', { engines: ['kagi', 'gemini'] }, deps({})).catch((e) => e);
    expect(err.toEnvelope()).toMatchObject({ kind: 'unsupported', reason: 'unsupported', retriable: false });
    expect(err.attempts[0].message).toMatch(/not implemented yet/);
    expect(log.opened).toEqual([]);
    expect(readSearchLog(month(), { stateDir: dir })).toEqual([]);
    // mixed: the unsupported one is skipped, the next engine answers
    const out = await ask('q', { engines: ['duck-ai', 'perplexity'] }, deps({}, { adapters: { perplexity: fakeAdapter('perplexity') } }));
    expect(out.engine).toBe('perplexity');
    expect(out.skipped).toMatchObject([{ engine: 'duck-ai', reason: 'unsupported' }]);
  });

  it('a broken local browser rethrows and is not recorded against the engine', async () => {
    await expect(ask('q', { engines: ['perplexity'] }, deps({}, { openPage: async () => { throw new Error('no scratch'); } }))).rejects.toThrow('no scratch');
    expect(readEngineStates({ stateDir: dir })['perplexity']?.lastOutcome ?? null).toBeNull();
  });

  it('runAskEngine on a real default adapter only needs the AskPage seam', async () => {
    const a = await runAskEngine(ASK_ADAPTERS.kagi, 'q', {}, deps({}) as AskDeps);
    expect(a.reason).toBe('unsupported');
  });

  it('validates input before touching anything', async () => {
    await expect(ask('   ', {}, deps({}))).rejects.toMatchObject({ kind: 'bad-args' });
    await expect(ask('x'.repeat(2001), {}, deps({}))).rejects.toMatchObject({ kind: 'bad-args' });
    await expect(ask('q', { maxWaitMs: -1 }, deps({}))).rejects.toMatchObject({ kind: 'bad-args' });
    expect(log.opened).toEqual([]);
  });

  it('log append failures do not break an answer', async () => {
    const out = await ask('q', { engines: ['perplexity'] }, deps({}, { appendSearchLog: () => { throw new Error('disk full'); } }));
    expect(out.engine).toBe('perplexity');
  });
});

describe('parseAskEngines', () => {
  it('accepts ids, aliases and comma lists (deduped, ordered)', () => {
    expect(parseAskEngines(undefined)).toBeUndefined();
    expect(parseAskEngines('google, pplx,brave,bing,google-ai-mode')).toEqual(['google-ai-mode', 'perplexity', 'brave-ask', 'bing-copilot']);
    expect(parseAskEngines('duck.ai,kagi')).toEqual(['duck-ai', 'kagi']);
  });
  it('rejects unknown engines with the available list', () => {
    expect(() => parseAskEngines('yahoo')).toThrow(/unknown engine "yahoo"/);
    try { parseAskEngines('yahoo'); } catch (e) { expect((e as { detail: { available: string[] } }).detail.available).toContain('brave-ask'); }
  });
});
