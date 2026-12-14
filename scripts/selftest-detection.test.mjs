import { describe, expect, it, vi } from 'vitest';
import {
  dataRoot,
  parseArgs,
  resolveEndpoint,
  runSelftest,
  statusOf,
  summarize,
} from './selftest-detection.mjs';

// Fake CDP page socket: answers the three calls readDetections makes. No network, no browser.
function fakeWebSocket(detectionsJson, log) {
  return class FakeWS {
    constructor(url) {
      this.url = url;
      this.listeners = {};
      log.push(`ws:${url}`);
      queueMicrotask(() => this.emit('open', {}));
    }
    addEventListener(ev, fn) {
      (this.listeners[ev] ??= []).push(fn);
    }
    emit(ev, payload) {
      for (const fn of this.listeners[ev] ?? []) fn(payload);
    }
    send(raw) {
      const { id, method, params } = JSON.parse(raw);
      log.push(method + (params.contextId ? `@${params.contextId}` : ''));
      const results = {
        'Page.getFrameTree': { frameTree: { frame: { id: 'F1' } } },
        'Page.createIsolatedWorld': { executionContextId: 7 },
        'Runtime.evaluate': { result: { value: detectionsJson } },
      };
      queueMicrotask(() => this.emit('message', { data: JSON.stringify({ id, result: results[method] }) }));
    }
    close() {
      log.push('ws:close');
    }
  };
}

function fakeFetch(log) {
  return vi.fn(async (url, init) => {
    log.push(`${init?.method ?? 'GET'} ${url}`);
    return {
      ok: true,
      status: 200,
      json: async () => ({ id: 'T1', webSocketDebuggerUrl: 'ws://127.0.0.1:9333/devtools/page/T1' }),
    };
  });
}

const SAMPLE = [
  { type: 'runtimeEnableLeak', rating: 1, note: 'You might have <code>CDP</code> with Runtime.enable.' },
  { type: 'navigatorWebdriver', rating: -1, note: 'navigator.webdriver is false' },
  { type: 'viewport', rating: 0.5, note: 'viewport looks default' },
  { type: 'dummyFn', rating: 0, note: 'not called' },
];

describe('selftest-detection', () => {
  it('maps rebrowser ratings to pass/warn/fail/neutral and summarizes', () => {
    expect([-1, 0, 0.5, 1, undefined].map(statusOf)).toEqual(['pass', 'neutral', 'warn', 'fail', 'neutral']);
    const s = summarize(SAMPLE);
    expect(s.summary).toEqual({ pass: 1, warn: 1, fail: 1, neutral: 1 });
    expect(s.failing).toEqual(['runtimeEnableLeak']);
    expect(s.checks.find((c) => c.type === 'runtimeEnableLeak').note).toBe('You might have CDP with Runtime.enable.');
  });

  it('resolves the CDP endpoint from --port or from the sessions registry by site', () => {
    expect(resolveEndpoint({ port: 9333 }, () => ({}))).toBe('http://127.0.0.1:9333');
    expect(resolveEndpoint({ site: 'scratch' }, () => ({ scratch: { port: 9444, host: '::1' } }))).toBe('http://[::1]:9444');
    expect(() => resolveEndpoint({ site: 'nope' }, () => ({}))).toThrow(/no live bro session/);
    expect(() => resolveEndpoint({}, () => ({}))).toThrow(/--port <n> or --site <id>/);
    expect(parseArgs(['--site', 'scratch', '--wait', '500'])).toEqual({ site: 'scratch', wait: 500 });
    expect(() => parseArgs(['--bogus'])).toThrow(/unknown argument/);
    expect(dataRoot({ HOME: '/Users/x' }, 'darwin')).toBe('/Users/x/.local/share/bro');
    expect(dataRoot({ LOCALAPPDATA: 'C:\\Users\\x\\AppData\\Local' }, 'win32')).toBe('C:\\Users\\x\\AppData\\Local\\bro');
  });

  it('opens a new tab, reads results from an isolated world, and always closes the tab', async () => {
    const log = [];
    const fetch = fakeFetch(log);
    const result = await runSelftest(
      { endpoint: 'http://127.0.0.1:9333', waitMs: 0, pollMs: 0 },
      { fetch, WebSocket: fakeWebSocket(JSON.stringify(SAMPLE), log), sleep: async () => {} },
    );
    expect(result.failing).toEqual(['runtimeEnableLeak']);
    expect(result.targetId).toBe('T1');
    expect(log[0]).toBe(`PUT http://127.0.0.1:9333/json/new?${encodeURIComponent('https://bot-detector.rebrowser.net/')}`);
    expect(log).toContain('Runtime.evaluate@7'); // isolated world, never the main world
    expect(log).not.toContain('Runtime.enable');
    expect(log.at(-1)).toBe('GET http://127.0.0.1:9333/json/close/T1');
  });

  it('still closes the tab when the detector results never appear', async () => {
    const log = [];
    await expect(
      runSelftest(
        { endpoint: 'http://127.0.0.1:9333', waitMs: 0, pollMs: 0 },
        { fetch: fakeFetch(log), WebSocket: fakeWebSocket('', log), sleep: async () => {} },
      ),
    ).rejects.toThrow(/detector results not found/);
    expect(log).toContain('ws:close');
    expect(log.at(-1)).toBe('GET http://127.0.0.1:9333/json/close/T1');
  });
});
