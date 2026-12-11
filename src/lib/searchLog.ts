import fs from 'node:fs';
import path from 'node:path';
import { stateDir, type OutcomeReason } from './engineState.ts';

/**
 * Append-only JSONL log of every search-engine call, host-wide under the engine state dir and
 * rotated by UTC month: `<stateDir>/search-log/YYYY-MM.jsonl`. One row per call; each row is a
 * single appended line (O_APPEND), so concurrent writers never interleave partial rows.
 */

export interface SearchLogRow {
  /** ISO timestamp; defaults to now. Also picks the month file. */
  ts?: string;
  engine: string;
  /** outcome reason: ok, captcha, rate_limited, ..., rate_limited_local, suspended */
  reason: OutcomeReason;
  /** time spent waiting for a pacing slot */
  queueWaitMs?: number;
  /** navigation (page load) time */
  navMs?: number;
  /** wall time of the whole call */
  totalMs?: number;
  resultCount?: number;
  /** e.g. 'search' | 'ask' | 'track' */
  kind?: string;
  query?: string;
  url?: string;
  /** block marker from detectBlock */
  marker?: string;
  /** screenshot taken by the caller when blocked */
  screenshot?: string;
  [extra: string]: unknown;
}

export function searchLogDir(dir = stateDir()): string {
  return path.join(dir, 'search-log');
}

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

export function searchLogPath(month: string, dir = stateDir()): string {
  if (!MONTH_RE.test(month)) throw new Error(`search log month must be YYYY-MM, got "${month}"`);
  return path.join(searchLogDir(dir), `${month}.jsonl`);
}

/** Append one row; returns the file written and the stored row (with ts and pid filled in). */
export function appendSearchLog(
  row: SearchLogRow,
  opts: { stateDir?: string; now?: () => number } = {},
): { path: string; row: SearchLogRow & { ts: string; pid: number } } {
  const ts = row.ts ?? new Date((opts.now ?? Date.now)()).toISOString();
  const when = new Date(ts);
  if (Number.isNaN(when.getTime())) throw new Error(`search log ts is not a date: "${ts}"`);
  const month = when.toISOString().slice(0, 7);
  const file = searchLogPath(month, opts.stateDir ?? stateDir());
  const stored = { ...row, ts, pid: typeof row.pid === 'number' ? row.pid : process.pid };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // JSON.stringify escapes raw newlines, so one row is always exactly one line.
  fs.appendFileSync(file, JSON.stringify(stored) + '\n', 'utf8');
  return { path: file, row: stored };
}

/** Rows of one month's log, oldest first; malformed lines (torn by a crash) are skipped. */
export function readSearchLog(month: string, opts: { stateDir?: string } = {}): Array<SearchLogRow & { ts: string }> {
  let raw: string;
  try {
    raw = fs.readFileSync(searchLogPath(month, opts.stateDir ?? stateDir()), 'utf8');
  } catch {
    return [];
  }
  const out: Array<SearchLogRow & { ts: string }> = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as SearchLogRow & { ts: string });
    } catch { /* skip */ }
  }
  return out;
}

/** Months that have a log file, ascending (YYYY-MM). */
export function listSearchLogMonths(opts: { stateDir?: string } = {}): string[] {
  try {
    return fs.readdirSync(searchLogDir(opts.stateDir ?? stateDir()))
      .filter((f) => f.endsWith('.jsonl'))
      .map((f) => f.slice(0, -'.jsonl'.length))
      .filter((m) => MONTH_RE.test(m))
      .sort();
  } catch {
    return [];
  }
}
