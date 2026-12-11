import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, utimesSync, readdirSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  acquireSlot, recordOutcome, readEngineStates, resetEngine, resolveEngineConfig, stateDir, statePath, lockPath,
  withStateLock, DEFAULT_PACING, DEFAULT_SUSPENSION,
} from './engineState.ts';
import { BroError } from './errors.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bro-engine-state-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** isolated opts: own state dir, no ambient BRO_ENGINE_* env */
const o = (extra: Record<string, unknown> = {}) => ({ stateDir: dir, env: {}, ...extra });

describe('stateDir', () => {
  it('BRO_STATE_DIR wins over everything', () => {
    expect(stateDir({ BRO_STATE_DIR: '/tmp/x', BRO_HOME: '/h', XDG_STATE_HOME: '/s' }, 'linux')).toBe(resolve('/tmp/x'));
  });
  it('Windows: %LOCALAPPDATA%\\bro\\state', () => {
    expect(stateDir({ LOCALAPPDATA: 'C:/Users/u/AppData/Local' }, 'win32').replace(/\\/g, '/')).toBe('C:/Users/u/AppData/Local/bro/state');
  });
  it('XDG_STATE_HOME/bro, else ~/.local/share/bro/state; never BRO_HOME', () => {
    expect(stateDir({ XDG_STATE_HOME: '/xdg', BRO_HOME: '/h' }, 'linux')).toBe(join('/xdg', 'bro'));
    expect(stateDir({ HOME: '/home/u', BRO_HOME: '/h' }, 'darwin')).toBe(join('/home/u', '.local', 'share', 'bro', 'state'));
  });
});

describe('resolveEngineConfig', () => {
  it('defaults', () => {
    expect(resolveEngineConfig('google', o())).toEqual({ ...DEFAULT_PACING, suspension: { ...DEFAULT_SUSPENSION } });
    expect(DEFAULT_PACING).toMatchObject({ minGapMs: 10_000, budgetMax: 10, budgetWindowMs: 10 * MIN });
  });

  it('config.json defaults < engine section < generic env < engine env < override', () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({
      defaults: { minGapMs: 1000, jitterMs: 1, budgetMax: 3 },
      suspension: { captchaBaseMs: 5 },
      engines: { google: { minGapMs: 2000, suspension: { captchaCapMs: 50 } } },
    }));
    expect(resolveEngineConfig('ddg', o())).toMatchObject({ minGapMs: 1000, jitterMs: 1, budgetMax: 3, suspension: { captchaBaseMs: 5 } });
    expect(resolveEngineConfig('google', o())).toMatchObject({ minGapMs: 2000, suspension: { captchaBaseMs: 5, captchaCapMs: 50 } });
    const env = { BRO_ENGINE_MIN_GAP_MS: '3000', BRO_ENGINE_BUDGET_MAX: '7' };
    expect(resolveEngineConfig('google', o({ env }))).toMatchObject({ minGapMs: 3000, budgetMax: 7 });
    const env2 = { ...env, BRO_ENGINE_GOOGLE_MIN_GAP_MS: '4000', BRO_ENGINE_BRAVE_NEWS_JITTER_MS: '9' };
    expect(resolveEngineConfig('google', o({ env: env2 })).minGapMs).toBe(4000);
    expect(resolveEngineConfig('brave-news', o({ env: env2 })).jitterMs).toBe(9);
    expect(resolveEngineConfig('google', o({ env: env2, override: { minGapMs: 5 } })).minGapMs).toBe(5);
  });

  it('rejects bad config, env and engine names', () => {
    writeFileSync(join(dir, 'config.json'), '{ nope');
    expect(() => resolveEngineConfig('google', o())).toThrow(BroError);
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ defaults: { minGapMs: -1 } }));
    expect(() => resolveEngineConfig('google', o())).toThrow(/minGapMs/);
    rmSync(join(dir, 'config.json'));
    expect(() => resolveEngineConfig('google', o({ env: { BRO_ENGINE_MIN_GAP_MS: 'soon' } }))).toThrow(/BRO_ENGINE_MIN_GAP_MS/);
    expect(() => resolveEngineConfig('../etc', o())).toThrow(/invalid engine/);
    expect(() => resolveEngineConfig('Google', o())).toThrow(/invalid engine/);
  });
});

describe('acquireSlot pacing (single process)', () => {
  it('second slot waits for the min gap', async () => {
    const config = { minGapMs: 150, jitterMs: 0, budgetMax: 100 };
    const a = await acquireSlot('google', o({ config }));
    const b = await acquireSlot('google', o({ config }));
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    expect(a.waitedMs).toBeLessThan(100);
    expect(b.grantedAt - a.grantedAt).toBeGreaterThanOrEqual(150);
    expect(b.waitedMs).toBeGreaterThanOrEqual(100);
  });

  it('engines are paced independently', async () => {
    const config = { minGapMs: 5_000, jitterMs: 0 };
    expect((await acquireSlot('google', o({ config }))).ok).toBe(true);
    const d = await acquireSlot('ddg', o({ config, maxWaitMs: 0 }));
    expect(d.ok).toBe(true);
  });

  it('fails rate_limited_local with retryAfterMs when the slot is beyond maxWaitMs', async () => {
    const config = { minGapMs: 5_000, jitterMs: 0 };
    expect((await acquireSlot('google', o({ config }))).ok).toBe(true);
    const t0 = Date.now();
    const r = await acquireSlot('google', o({ config, maxWaitMs: 50 }));
    expect(Date.now() - t0).toBeLessThan(1000); // did not sleep the whole gap
    expect(r).toMatchObject({ ok: false, reason: 'rate_limited_local' });
    if (!r.ok) {
      expect(r.retryAfterMs).toBeGreaterThan(4_000);
      expect(r.retryAfterMs).toBeLessThanOrEqual(5_000);
    }
  });

  it('jitter is added on top of the min gap', async () => {
    const config = { minGapMs: 1_000, jitterMs: 2_000 };
    await acquireSlot('google', o({ config, random: () => 0.5 }));
    const st = readEngineStates(o()).google!;
    expect(st.nextAllowedAt! - st.lastRequestAt!).toBe(2_000);
  });

  it('rolling budget: budgetMax per window, then rate_limited_local until the oldest ages out', async () => {
    const config = { minGapMs: 0, jitterMs: 0, budgetMax: 2, budgetWindowMs: 60_000 };
    expect((await acquireSlot('brave', o({ config }))).ok).toBe(true);
    expect((await acquireSlot('brave', o({ config }))).ok).toBe(true);
    const r = await acquireSlot('brave', o({ config, maxWaitMs: 100 }));
    expect(r).toMatchObject({ ok: false, reason: 'rate_limited_local' });
    if (!r.ok) expect(r.retryAfterMs).toBeGreaterThan(59_000);
  });
});

describe('suspension rules (recordOutcome)', () => {
  let t = 1_000_000_000_000;
  const now = () => t;
  const rec = (reason: Parameters<typeof recordOutcome>[1]) => recordOutcome('google', reason, o({ now }));

  it('captcha: 1 h, doubling per repeat, capped at 24 h; first success resets', async () => {
    const lengths: number[] = [];
    for (let i = 0; i < 7; i++) lengths.push((await rec('captcha')).suspendedForMs);
    expect(lengths).toEqual([1, 2, 4, 8, 16, 24, 24].map((h) => h * HOUR));
    const ok = await rec('ok');
    expect(ok).toMatchObject({ suspendedUntil: null, consecutiveErrors: 0 });
    expect((await rec('captcha')).suspendedForMs).toBe(HOUR);
  });

  it('429: 3 min doubling to 15 min; access denied: 5 min doubling to 15 min', async () => {
    const rl: number[] = [];
    for (let i = 0; i < 4; i++) rl.push((await rec('rate_limited')).suspendedForMs);
    expect(rl).toEqual([3, 6, 12, 15].map((m) => m * MIN));
    await rec('ok');
    const ad: number[] = [];
    for (let i = 0; i < 3; i++) ad.push((await rec('access_denied')).suspendedForMs);
    expect(ad).toEqual([5, 10, 15].map((m) => m * MIN));
  });

  it('timeout / parse_empty / http_error / error: 5 s x n, capped at 2 min', async () => {
    const seq = ['timeout', 'parse_empty', 'http_error', 'error'] as const;
    const got: number[] = [];
    for (let i = 0; i < 26; i++) got.push((await rec(seq[i % 4]!)).suspendedForMs);
    expect(got.slice(0, 4)).toEqual([5_000, 10_000, 15_000, 20_000]);
    expect(got[23]).toBe(120_000);
    expect(got[25]).toBe(120_000);
  });

  it('a soft error never shortens a captcha suspension already in force', async () => {
    const c = await rec('captcha');
    t += 1_000;
    const e = await rec('timeout');
    expect(e.suspendedUntil).toBe(c.suspendedUntil);
    expect(readEngineStates(o({ now })).google!.reason).toBe('captcha');
  });

  it('local refusals (rate_limited_local, suspended) change nothing', async () => {
    await rec('captcha');
    const before = readFileSync(statePath(dir), 'utf8');
    expect((await rec('rate_limited_local')).suspendedForMs).toBe(0);
    expect((await rec({ reason: 'suspended' })).suspendedForMs).toBe(0);
    expect(readFileSync(statePath(dir), 'utf8')).toBe(before);
  });

  it('rejects an unknown reason', async () => {
    await expect(rec('blocked' as never)).rejects.toThrow(/unknown outcome/);
  });
});

describe('acquireSlot vs suspension', () => {
  it('captcha suspension stops the engine: suspended + retryAfterMs, no wait', async () => {
    await recordOutcome('google', 'captcha', o());
    const t0 = Date.now();
    const r = await acquireSlot('google', o({ maxWaitMs: 60_000 }));
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(r).toMatchObject({ ok: false, reason: 'suspended', suspendedReason: 'captcha' });
    if (!r.ok) expect(r.retryAfterMs).toBeGreaterThan(HOUR - 5_000);
  });

  it('a short soft-error backoff inside maxWaitMs is waited out', async () => {
    await recordOutcome('ddg', 'timeout', o({ config: { suspension: { errorStepMs: 150 } } }));
    const r = await acquireSlot('ddg', o({ maxWaitMs: 5_000, config: { minGapMs: 0, jitterMs: 0 } }));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.waitedMs).toBeGreaterThanOrEqual(100);
  });

  it('a soft-error backoff longer than maxWaitMs reports suspended', async () => {
    await recordOutcome('ddg', 'timeout', o());
    const r = await acquireSlot('ddg', o({ maxWaitMs: 100, config: { minGapMs: 0 } }));
    expect(r).toMatchObject({ ok: false, reason: 'suspended', suspendedReason: 'timeout' });
  });

  it('resetEngine clears a suspension but keeps pacing history', async () => {
    await acquireSlot('google', o({ config: { minGapMs: 0 } }));
    await recordOutcome('google', 'captcha', o());
    await resetEngine('google', o());
    const st = readEngineStates(o()).google!;
    expect(st).toMatchObject({ suspended: false, captchaStrikes: 0, reason: null });
    expect(st.requests).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------------------
// real child processes
// ---------------------------------------------------------------------------------------------

const CHILD = join(process.cwd(), 'src', 'lib', 'fixtures', 'engineStateChild.ts');

function runChild(args: Record<string, unknown>): Promise<Array<Record<string, any>>> {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ['--import', 'tsx', CHILD, JSON.stringify(args)], {
      cwd: process.cwd(),
      env: { ...process.env, BRO_STATE_DIR: dir },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    p.stdout.on('data', (c) => (out += c));
    p.stderr.on('data', (c) => (err += c));
    p.on('error', reject);
    p.on('close', (code) => {
      if (code !== 0) return reject(new Error(`child exited ${code}: ${err}`));
      resolve(out.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)));
    });
  });
}

describe('cross-process', () => {
  it('concurrent processes contending for one engine never violate the min gap', async () => {
    const GAP = 150;
    const config = { minGapMs: GAP, jitterMs: 30, budgetMax: 1000 };
    const startAt = Date.now() + 2_500; // let every child finish booting tsx, then all go at once
    const procs = Array.from({ length: 4 }, () => runChild({ op: 'acquire', engine: 'google', count: 3, startAt, maxWaitMs: 30_000, config }));
    const rows = (await Promise.all(procs)).flat();
    expect(rows).toHaveLength(12);
    expect(rows.every((r) => r.ok)).toBe(true);
    expect(new Set(rows.map((r) => r.pid)).size).toBe(4);
    const granted = rows.map((r) => r.grantedAt as number).sort((a, b) => a - b);
    for (let i = 1; i < granted.length; i++) expect(granted[i]! - granted[i - 1]!).toBeGreaterThanOrEqual(GAP);
    // and the shared file recorded every grant
    const persisted = [...readEngineStates(o()).google!.requests].sort((a, b) => a - b);
    expect(persisted).toEqual(granted);
    expect(existsSync(lockPath(dir))).toBe(false);
  }, 60_000);

  it('suspension and budget survive a process restart', async () => {
    const config = { minGapMs: 0, jitterMs: 0, budgetMax: 2, budgetWindowMs: 10 * MIN };
    // process 1: uses up the budget, then exits
    const first = await runChild({ op: 'acquire', engine: 'brave', count: 2, config });
    expect(first.every((r) => r.ok)).toBe(true);
    // process 2: a fresh process sees the spent budget
    const second = await runChild({ op: 'acquire', engine: 'brave', count: 1, maxWaitMs: 0, config });
    expect(second[0]).toMatchObject({ ok: false, reason: 'rate_limited_local' });
    // process 3 records a captcha; process 4 is refused
    await runChild({ op: 'record', engine: 'google', reason: 'captcha' });
    const after = await runChild({ op: 'acquire', engine: 'google', count: 1, maxWaitMs: 0 });
    expect(after[0]).toMatchObject({ ok: false, reason: 'suspended', suspendedReason: 'captcha' });
    expect(readEngineStates(o()).google).toMatchObject({ suspended: true, captchaStrikes: 1 });
  }, 60_000);
});

describe('lock recovery', () => {
  const writeLock = (pid: number, ageMs = 0) => {
    writeFileSync(lockPath(dir), JSON.stringify({ pid, host: hostname(), token: 'other', at: Date.now() - ageMs }));
    if (ageMs) {
      const t = (Date.now() - ageMs) / 1000;
      utimesSync(lockPath(dir), t, t);
    }
  };

  it('breaks a lock whose holder pid is dead', async () => {
    const dead = spawnSync(process.execPath, ['-e', '0']).pid!;
    writeLock(dead);
    const t0 = Date.now();
    const r = await acquireSlot('google', o({ lockTimeoutMs: 2_000 }));
    expect(r.ok).toBe(true);
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(existsSync(lockPath(dir))).toBe(false);
    expect(readdirSync(dir).filter((f) => f.includes('.stale-'))).toEqual([]);
  });

  it('breaks a lock older than staleMs even if the pid is alive', async () => {
    writeLock(process.pid, 120_000);
    const r = await acquireSlot('google', o({ lockTimeoutMs: 2_000, staleMs: 30_000 }));
    expect(r.ok).toBe(true);
  });

  it('waits on a fresh live lock and times out with a retriable error', async () => {
    writeLock(process.pid);
    const err = await acquireSlot('google', o({ lockTimeoutMs: 200 })).catch((e) => e);
    expect(err).toBeInstanceOf(BroError);
    expect(err).toMatchObject({ kind: 'internal', retriable: true });
    expect(existsSync(lockPath(dir))).toBe(true); // never stole a live lock
  });

  it('serialises in-process critical sections too', async () => {
    let inside = 0;
    let maxInside = 0;
    await Promise.all(Array.from({ length: 8 }, () => withStateLock(dir, async () => {
      inside++;
      maxInside = Math.max(maxInside, inside);
      await new Promise((r) => setTimeout(r, 5));
      inside--;
    })));
    expect(maxInside).toBe(1);
  });

  it('a corrupt state file is moved aside, not fatal', async () => {
    writeFileSync(statePath(dir), '{ torn');
    const r = await acquireSlot('google', o());
    expect(r.ok).toBe(true);
    expect(readdirSync(dir).some((f) => f.startsWith('engines.json.corrupt-'))).toBe(true);
  });
});
