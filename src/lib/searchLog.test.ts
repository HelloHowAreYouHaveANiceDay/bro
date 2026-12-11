import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendSearchLog, readSearchLog, listSearchLogMonths, searchLogPath } from './searchLog.ts';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bro-search-log-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('appendSearchLog', () => {
  it('writes one JSON line per call under <stateDir>/search-log/YYYY-MM.jsonl', () => {
    const now = () => Date.parse('2026-12-10T15:00:00Z');
    const a = appendSearchLog({ engine: 'google', reason: 'ok', queueWaitMs: 1200, navMs: 900, totalMs: 2300, resultCount: 10, query: 'a\nb' }, { stateDir: dir, now });
    appendSearchLog({ engine: 'ddg', reason: 'captcha', marker: 'ddg-anomaly', screenshot: '/x/shot.png' }, { stateDir: dir, now });
    expect(a.path).toBe(join(dir, 'search-log', '2026-12.jsonl'));
    const lines = readFileSync(a.path, 'utf8').trimEnd().split('\n');
    expect(lines).toHaveLength(2);
    const rows = readSearchLog('2026-12', { stateDir: dir });
    expect(rows[0]).toMatchObject({ ts: '2026-12-10T15:00:00.000Z', engine: 'google', reason: 'ok', resultCount: 10, query: 'a\nb', pid: process.pid });
    expect(rows[1]).toMatchObject({ engine: 'ddg', reason: 'captcha', marker: 'ddg-anomaly' });
  });

  it('rotates by UTC month of the row timestamp', () => {
    appendSearchLog({ ts: '2026-11-30T23:59:59.000Z', engine: 'google', reason: 'ok' }, { stateDir: dir });
    appendSearchLog({ ts: '2026-12-01T00:00:00.000Z', engine: 'google', reason: 'timeout' }, { stateDir: dir });
    appendSearchLog({ ts: '2027-01-02T08:00:00-05:00', engine: 'brave', reason: 'ok' }, { stateDir: dir });
    expect(listSearchLogMonths({ stateDir: dir })).toEqual(['2026-11', '2026-12', '2027-01']);
    expect(readSearchLog('2026-11', { stateDir: dir })).toHaveLength(1);
    expect(readSearchLog('2026-12', { stateDir: dir })[0]!.reason).toBe('timeout');
  });

  it('skips a torn line and returns [] for a missing month', () => {
    appendSearchLog({ ts: '2026-12-01T00:00:00Z', engine: 'google', reason: 'ok' }, { stateDir: dir });
    appendFileSync(searchLogPath('2026-12', dir), '{"engine":"goo');
    expect(readSearchLog('2026-12', { stateDir: dir })).toHaveLength(1);
    expect(readSearchLog('2025-01', { stateDir: dir })).toEqual([]);
  });

  it('rejects a bad timestamp or month', () => {
    expect(() => appendSearchLog({ ts: 'yesterday', engine: 'google', reason: 'ok' }, { stateDir: dir })).toThrow(/not a date/);
    expect(() => searchLogPath('2026-13', dir)).toThrow(/YYYY-MM/);
  });
});
