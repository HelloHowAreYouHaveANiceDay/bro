import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { BroError } from './errors.ts';

/**
 * Host-wide search-engine state: pacing, rolling budget and suspension, shared by every bro process
 * on the machine (several agents, isolated BRO_HOMEs, restarts). One JSON file guarded by a
 * cross-process lock file and replaced by atomic rename. No native deps, no node:sqlite.
 *
 * Suspension taxonomy re-implements the idea of SearXNG's engine suspension (consecutive errors,
 * per-cause suspend time, reset on success); no SearXNG code is used.
 *
 * Callers (bro search/ask/track):
 *   const slot = await acquireSlot('google', { maxWaitMs: 30_000 });
 *   if (!slot.ok) -> report slot.reason / slot.retryAfterMs, do NOT navigate
 *   ... navigate, detectBlock(facts) ...
 *   await recordOutcome('google', reason);   // 'ok' | 'captcha' | 'timeout' | ...
 *   appendSearchLog({ engine: 'google', reason, queueWaitMs: slot.waitedMs, ... });
 */

export const OUTCOME_REASONS = [
  'ok', 'captcha', 'rate_limited', 'access_denied', 'rate_limited_local', 'suspended',
  'timeout', 'http_error', 'parse_empty', 'error',
] as const;
export type OutcomeReason = (typeof OUTCOME_REASONS)[number];

/** Reasons that only describe a local refusal; they never change engine state. */
const LOCAL_REASONS: ReadonlySet<OutcomeReason> = new Set(['rate_limited_local', 'suspended']);
/** Engine-side failures that are not a block: short linear backoff, callers may wait them out. */
const SOFT_REASONS: ReadonlySet<OutcomeReason> = new Set(['timeout', 'http_error', 'parse_empty', 'error']);

// ---------------------------------------------------------------------------------------------
// state dir + config
// ---------------------------------------------------------------------------------------------

/**
 * Host-wide state dir, deliberately NOT under BRO_HOME (isolated workers set their own BRO_HOME but
 * share one IP, so they must share one engine state). BRO_STATE_DIR overrides.
 */
export function stateDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  if (env.BRO_STATE_DIR) return path.resolve(env.BRO_STATE_DIR);
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA || path.join(env.USERPROFILE || os.homedir(), 'AppData', 'Local');
    return path.join(local, 'bro', 'state');
  }
  if (env.XDG_STATE_HOME) return path.join(env.XDG_STATE_HOME, 'bro');
  return path.join(env.HOME || os.homedir(), '.local', 'share', 'bro', 'state');
}

export interface PacingConfig {
  /** minimum gap between two requests to the same engine */
  minGapMs: number;
  /** extra random 0..jitterMs added after each granted request */
  jitterMs: number;
  /** at most budgetMax requests per rolling budgetWindowMs */
  budgetMax: number;
  budgetWindowMs: number;
}

export interface SuspensionConfig {
  /** captcha: base, doubling per repeat captcha, capped */
  captchaBaseMs: number;
  captchaCapMs: number;
  /** 429 / access denied: base, doubling per repeat block, capped at blockCapMs */
  rateLimitedBaseMs: number;
  accessDeniedBaseMs: number;
  blockCapMs: number;
  /** timeout / parse_empty / http_error / error: errorStepMs * consecutive errors, capped */
  errorStepMs: number;
  errorCapMs: number;
}

export interface EngineConfig extends PacingConfig {
  suspension: SuspensionConfig;
}

export const DEFAULT_PACING: Readonly<PacingConfig> = Object.freeze({
  minGapMs: 10_000,
  jitterMs: 3_000,
  budgetMax: 10,
  budgetWindowMs: 10 * 60_000,
});

export const DEFAULT_SUSPENSION: Readonly<SuspensionConfig> = Object.freeze({
  captchaBaseMs: 60 * 60_000,
  captchaCapMs: 24 * 60 * 60_000,
  rateLimitedBaseMs: 3 * 60_000,
  accessDeniedBaseMs: 5 * 60_000,
  blockCapMs: 15 * 60_000,
  errorStepMs: 5_000,
  errorCapMs: 2 * 60_000,
});

const PACING_KEYS = ['minGapMs', 'jitterMs', 'budgetMax', 'budgetWindowMs'] as const;
const SUSPENSION_KEYS = Object.keys(DEFAULT_SUSPENSION) as Array<keyof SuspensionConfig>;

/** env suffix for each pacing key: BRO_ENGINE_MIN_GAP_MS / BRO_ENGINE_GOOGLE_MIN_GAP_MS */
const PACING_ENV: Record<keyof PacingConfig, string> = {
  minGapMs: 'MIN_GAP_MS', jitterMs: 'JITTER_MS', budgetMax: 'BUDGET_MAX', budgetWindowMs: 'BUDGET_WINDOW_MS',
};

/**
 * Optional `<stateDir>/config.json`:
 *   { "defaults": { "minGapMs": 10000, ... }, "suspension": { "captchaBaseMs": ... },
 *     "engines": { "google": { "minGapMs": 15000, "suspension": { ... } } } }
 */
export interface EngineConfigFile {
  defaults?: Partial<PacingConfig>;
  suspension?: Partial<SuspensionConfig>;
  engines?: Record<string, Partial<PacingConfig> & { suspension?: Partial<SuspensionConfig> }>;
}

export function configPath(dir = stateDir()): string {
  return path.join(dir, 'config.json');
}

const ENGINE_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export function assertEngine(engine: string): void {
  if (typeof engine !== 'string' || !ENGINE_RE.test(engine)) {
    throw new BroError('bad-args', `invalid engine name "${engine}"`, { hint: 'engine names are lowercase [a-z0-9_-], max 32 chars' });
  }
}

function pickNumbers<K extends string>(src: unknown, keys: readonly K[], where: string): Partial<Record<K, number>> {
  const out: Partial<Record<K, number>> = {};
  if (src === undefined || src === null) return out;
  if (typeof src !== 'object') throw new BroError('bad-args', `${where} must be an object`);
  for (const k of keys) {
    const v = (src as Record<string, unknown>)[k];
    if (v === undefined) continue;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
      throw new BroError('bad-args', `${where}.${k} must be a non-negative number, got ${JSON.stringify(v)}`);
    }
    out[k] = v;
  }
  return out;
}

function readConfigFile(dir: string): EngineConfigFile {
  let raw: string;
  try {
    raw = fs.readFileSync(configPath(dir), 'utf8');
  } catch {
    return {};
  }
  try {
    return JSON.parse(raw) as EngineConfigFile;
  } catch (e) {
    throw new BroError('bad-args', `engine config ${configPath(dir)} is not valid JSON: ${(e as Error).message}`);
  }
}

function envNumber(env: NodeJS.ProcessEnv, name: string): number | undefined {
  const v = env[name];
  if (v === undefined || v === '') return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new BroError('bad-args', `${name} must be a non-negative number, got "${v}"`);
  return n;
}

/**
 * Effective config for one engine. Precedence (low -> high): built-in defaults, config.json
 * "defaults"/"suspension", config.json "engines.<engine>", env BRO_ENGINE_<KEY>, env
 * BRO_ENGINE_<ENGINE>_<KEY>, then the programmatic `override`.
 */
export function resolveEngineConfig(
  engine: string,
  opts: { stateDir?: string; env?: NodeJS.ProcessEnv; override?: Partial<PacingConfig> & { suspension?: Partial<SuspensionConfig> } } = {},
): EngineConfig {
  assertEngine(engine);
  const env = opts.env ?? process.env;
  const file = readConfigFile(opts.stateDir ?? stateDir(env));
  const perEngine = file.engines?.[engine];
  const prefix = `BRO_ENGINE_${engine.toUpperCase().replace(/-/g, '_')}_`;

  const pacing: PacingConfig = {
    ...DEFAULT_PACING,
    ...pickNumbers(file.defaults, PACING_KEYS, 'config.defaults'),
    ...pickNumbers(perEngine, PACING_KEYS, `config.engines.${engine}`),
  };
  for (const k of PACING_KEYS) {
    const generic = envNumber(env, `BRO_ENGINE_${PACING_ENV[k]}`);
    if (generic !== undefined) pacing[k] = generic;
  }
  for (const k of PACING_KEYS) {
    const specific = envNumber(env, `${prefix}${PACING_ENV[k]}`);
    if (specific !== undefined) pacing[k] = specific;
  }
  Object.assign(pacing, pickNumbers(opts.override, PACING_KEYS, 'override'));

  const suspension: SuspensionConfig = {
    ...DEFAULT_SUSPENSION,
    ...pickNumbers(file.suspension, SUSPENSION_KEYS, 'config.suspension'),
    ...pickNumbers(perEngine?.suspension, SUSPENSION_KEYS, `config.engines.${engine}.suspension`),
    ...pickNumbers(opts.override?.suspension, SUSPENSION_KEYS, 'override.suspension'),
  };
  if (pacing.budgetMax < 1) throw new BroError('bad-args', `budgetMax for "${engine}" must be >= 1`);
  return { ...pacing, suspension };
}

// ---------------------------------------------------------------------------------------------
// state file
// ---------------------------------------------------------------------------------------------

export interface EngineState {
  /** consecutive engine-side failures (any non-local, non-ok outcome); reset by ok */
  consecutiveErrors: number;
  /** consecutive captcha outcomes since the last ok (drives the doubling) */
  captchaStrikes: number;
  /** consecutive 429 / access-denied outcomes since the last ok */
  blockStrikes: number;
  /** epoch ms; the engine refuses slots until then */
  suspendedUntil: number | null;
  /** the outcome that set the current suspension */
  reason: OutcomeReason | null;
  /** epoch ms of the last granted slot */
  lastRequestAt: number | null;
  /** epoch ms before which no slot is granted (last grant + min gap + jitter) */
  nextAllowedAt: number | null;
  /** epoch ms of recent granted slots, for the rolling budget */
  requests: number[];
  lastOutcome: OutcomeReason | null;
  lastOutcomeAt: number | null;
}

interface StateFile {
  version: 1;
  engines: Record<string, EngineState>;
}

export function statePath(dir = stateDir()): string {
  return path.join(dir, 'engines.json');
}

function emptyEngine(): EngineState {
  return {
    consecutiveErrors: 0, captchaStrikes: 0, blockStrikes: 0, suspendedUntil: null, reason: null,
    lastRequestAt: null, nextAllowedAt: null, requests: [], lastOutcome: null, lastOutcomeAt: null,
  };
}

function loadState(dir: string): StateFile {
  const file = statePath(dir);
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return { version: 1, engines: {} };
  }
  try {
    const parsed = JSON.parse(raw) as StateFile;
    if (!parsed || typeof parsed !== 'object' || typeof parsed.engines !== 'object' || parsed.engines === null) throw new Error('bad shape');
    return { version: 1, engines: parsed.engines };
  } catch {
    // Keep the evidence, start clean: a corrupt file must not wedge every caller forever.
    const aside = `${file}.corrupt-${Date.now()}`;
    try { fs.renameSync(file, aside); } catch { /* best effort */ }
    process.stderr.write(`bro: engine state ${file} was unreadable; moved to ${aside}\n`);
    return { version: 1, engines: {} };
  }
}

function engineOf(st: StateFile, engine: string): EngineState {
  const cur = st.engines[engine];
  const e = { ...emptyEngine(), ...(cur ?? {}) };
  if (!Array.isArray(e.requests)) e.requests = [];
  st.engines[engine] = e;
  return e;
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

/** rename with retries: Windows refuses a rename while another process briefly has the target open. */
export function renameWithRetry(from: string, to: string, attempts = 10): void {
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? '';
      if (!RENAME_RETRY_CODES.has(code) || i >= attempts - 1) throw e;
      sleepSync(10 * (i + 1));
    }
  }
}

/** write JSON to a temp file in the same dir, fsync, then rename over the target */
export function writeJsonAtomic(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeSync(fd, JSON.stringify(data, null, 2) + '\n');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    renameWithRetry(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
}

// ---------------------------------------------------------------------------------------------
// cross-process lock: exclusive-create lock file + stale recovery by pid / mtime
// ---------------------------------------------------------------------------------------------

export interface LockOpts {
  /** give up waiting for the lock after this long (default 10 s) */
  lockTimeoutMs?: number;
  /** a lock older than this is presumed abandoned (default 30 s; critical sections take ms) */
  staleMs?: number;
}

interface LockInfo { pid: number; host: string; token: string; at: number }

export function lockPath(dir = stateDir()): string {
  return path.join(dir, 'engines.lock');
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Remove the lock if its holder is gone (same host, dead pid) or it is older than staleMs.
 * Returns true when the caller should retry the acquire immediately.
 */
function breakStaleLock(file: string, staleMs: number): boolean {
  let raw: string;
  let mtimeMs: number;
  try {
    raw = fs.readFileSync(file, 'utf8');
    mtimeMs = fs.statSync(file).mtimeMs;
  } catch {
    return true; // vanished between our create attempt and now
  }
  let info: Partial<LockInfo> | null = null;
  try { info = JSON.parse(raw) as LockInfo; } catch { /* holder mid-write or garbage: judge by age */ }
  const deadHolder = !!info && info.host === os.hostname() && typeof info.pid === 'number' && !pidAlive(info.pid);
  if (!deadHolder && Date.now() - mtimeMs < staleMs) return false;

  // Move it aside atomically so only one breaker wins, then make sure we moved the lock we judged.
  const tomb = `${file}.stale-${process.pid}-${randomBytes(4).toString('hex')}`;
  try {
    fs.renameSync(file, tomb);
  } catch {
    return true; // someone else broke or released it
  }
  let moved = '';
  try { moved = fs.readFileSync(tomb, 'utf8'); } catch { /* ignore */ }
  if (moved !== raw) {
    // We grabbed a NEWER live lock taken after our read; put it back if the slot is still free
    // (link is an atomic create-if-absent on every platform).
    try { fs.linkSync(tomb, file); } catch { /* someone holds a newer lock; nothing to restore */ }
  }
  try { fs.unlinkSync(tomb); } catch { /* ignore */ }
  return true;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, Math.max(0, ms)));

/** Run `fn` while holding the host-wide engine-state lock. Keep `fn` short and synchronous-ish. */
export async function withStateLock<T>(dir: string, fn: () => T | Promise<T>, opts: LockOpts = {}): Promise<T> {
  const timeoutMs = opts.lockTimeoutMs ?? 10_000;
  const staleMs = opts.staleMs ?? 30_000;
  fs.mkdirSync(dir, { recursive: true });
  const file = lockPath(dir);
  const info: LockInfo = { pid: process.pid, host: os.hostname(), token: randomBytes(8).toString('hex'), at: Date.now() };
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let fd: number | undefined;
    try {
      fd = fs.openSync(file, 'wx');
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      // Windows reports EPERM/EACCES while a just-deleted lock file is still pending deletion.
      const contended = code === 'EEXIST' || (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES'));
      if (!contended) throw e;
      if (code === 'EEXIST' && breakStaleLock(file, staleMs)) continue;
      if (Date.now() > deadline) {
        throw new BroError('internal', `timed out after ${timeoutMs} ms waiting for engine state lock ${file}`, {
          retriable: true,
          hint: 'another bro process holds the lock; if none is running, delete the lock file',
          detail: { lock: file },
        });
      }
      await sleep(5 + Math.floor(Math.random() * 20));
      continue;
    }
    try {
      fs.writeSync(fd, JSON.stringify(info));
    } finally {
      fs.closeSync(fd);
    }
    break;
  }
  try {
    return await fn();
  } finally {
    try {
      if (fs.readFileSync(file, 'utf8') === JSON.stringify(info)) fs.unlinkSync(file);
    } catch { /* already gone (broken as stale) */ }
  }
}

// ---------------------------------------------------------------------------------------------
// public API
// ---------------------------------------------------------------------------------------------

export interface StateOpts extends LockOpts {
  /** default: stateDir() */
  stateDir?: string;
  /** clock injection for tests (epoch ms) */
  now?: () => number;
  env?: NodeJS.ProcessEnv;
}

export interface AcquireOpts extends StateOpts {
  /** wait at most this long for a slot (default 30 s); 0 = never wait */
  maxWaitMs?: number;
  /** per-call pacing overrides (highest precedence) */
  config?: Partial<PacingConfig>;
  /** randomness injection for jitter (0..1) */
  random?: () => number;
}

export type SlotResult =
  | { ok: true; waitedMs: number; grantedAt: number }
  | {
      ok: false;
      reason: 'suspended' | 'rate_limited_local';
      retryAfterMs: number;
      /** for 'suspended': the outcome that caused it */
      suspendedReason?: OutcomeReason;
    };

function pruneRequests(e: EngineState, now: number, windowMs: number): void {
  const keepFrom = now - Math.max(windowMs, 60 * 60_000);
  e.requests = e.requests.filter((t) => typeof t === 'number' && t > keepFrom).slice(-500);
}

/** earliest epoch ms at which this engine may be used again under `cfg` (ignores suspension) */
function nextSlotAt(e: EngineState, cfg: PacingConfig, now: number): number {
  let next = now;
  if (e.nextAllowedAt !== null) next = Math.max(next, e.nextAllowedAt);
  if (e.lastRequestAt !== null) next = Math.max(next, e.lastRequestAt + cfg.minGapMs);
  const inWindow = e.requests.filter((t) => t > now - cfg.budgetWindowMs).sort((a, b) => a - b);
  if (inWindow.length >= cfg.budgetMax) {
    next = Math.max(next, inWindow[inWindow.length - cfg.budgetMax]! + cfg.budgetWindowMs);
  }
  return next;
}

/**
 * Wait (up to maxWaitMs) for this engine's next pacing slot and claim it. Cross-process safe: the
 * grant is decided and recorded under the host-wide lock, so two grants for one engine are always
 * at least minGapMs apart. Never waits out a captcha/429/denied suspension -- that is a stop.
 * A short soft-error backoff (timeout/parse/http errors) is waited out when it fits in maxWaitMs.
 */
export async function acquireSlot(engine: string, opts: AcquireOpts = {}): Promise<SlotResult> {
  assertEngine(engine);
  const env = opts.env ?? process.env;
  const dir = opts.stateDir ?? stateDir(env);
  const cfg = resolveEngineConfig(engine, { stateDir: dir, env, override: opts.config });
  const now = opts.now ?? Date.now;
  const random = opts.random ?? Math.random;
  const start = now();
  const deadline = start + (opts.maxWaitMs ?? 30_000);

  type Decision =
    | { kind: 'granted'; at: number }
    | { kind: 'suspended'; until: number; reason: OutcomeReason | null }
    | { kind: 'wait'; until: number };

  for (;;) {
    const d = await withStateLock<Decision>(dir, () => {
      const st = loadState(dir);
      const e = engineOf(st, engine);
      const t = now();
      pruneRequests(e, t, cfg.budgetWindowMs);
      if (e.suspendedUntil !== null && e.suspendedUntil > t) {
        // a short soft-error backoff that ends inside our wait budget is waited out, not reported
        if (e.reason && SOFT_REASONS.has(e.reason) && e.suspendedUntil <= deadline) {
          return { kind: 'wait', until: Math.max(e.suspendedUntil, nextSlotAt(e, cfg, t)) };
        }
        return { kind: 'suspended', until: e.suspendedUntil, reason: e.reason };
      }
      const next = nextSlotAt(e, cfg, t);
      if (next > t) return { kind: 'wait', until: next };
      e.lastRequestAt = t;
      e.nextAllowedAt = t + cfg.minGapMs + Math.floor(random() * (cfg.jitterMs + 1));
      e.requests.push(t);
      writeJsonAtomic(statePath(dir), st);
      return { kind: 'granted', at: t };
    }, opts);

    if (d.kind === 'granted') return { ok: true, waitedMs: Math.max(0, d.at - start), grantedAt: d.at };
    const t = now();
    if (d.kind === 'suspended') {
      return { ok: false, reason: 'suspended', retryAfterMs: Math.max(0, d.until - t), ...(d.reason ? { suspendedReason: d.reason } : {}) };
    }
    if (d.until > deadline) return { ok: false, reason: 'rate_limited_local', retryAfterMs: Math.max(0, d.until - t) };
    // Small random offset so contending processes do not all wake in the same millisecond.
    await sleep(d.until - t + Math.floor(Math.random() * 10));
  }
}

export interface OutcomeResult {
  engine: string;
  reason: OutcomeReason;
  suspendedUntil: number | null;
  /** suspension length this outcome applied (0 when none) */
  suspendedForMs: number;
  consecutiveErrors: number;
}

function suspensionFor(reason: OutcomeReason, e: EngineState, s: SuspensionConfig): number {
  const doubling = (base: number, strikes: number, cap: number) => Math.min(base * 2 ** Math.min(Math.max(strikes - 1, 0), 30), cap);
  switch (reason) {
    case 'captcha':
      return doubling(s.captchaBaseMs, e.captchaStrikes, s.captchaCapMs);
    case 'rate_limited':
      return doubling(s.rateLimitedBaseMs, e.blockStrikes, s.blockCapMs);
    case 'access_denied':
      return doubling(s.accessDeniedBaseMs, e.blockStrikes, s.blockCapMs);
    default:
      return Math.min(s.errorStepMs * e.consecutiveErrors, s.errorCapMs);
  }
}

/**
 * Record how a request went and apply the suspension rules:
 * - ok: resets all counters and clears any suspension;
 * - captcha: 1 h, doubling per repeat captcha, cap 24 h;
 * - rate_limited (429) 3 min / access_denied 5 min, doubling per repeat block, cap 15 min;
 * - timeout / http_error / parse_empty / error: 5 s x consecutive errors, cap 2 min;
 * - rate_limited_local / suspended: local refusals, no state change.
 * A new suspension never shortens a longer one already in force.
 */
export async function recordOutcome(
  engine: string,
  outcome: OutcomeReason | { reason: OutcomeReason },
  opts: StateOpts & { config?: { suspension?: Partial<SuspensionConfig> } } = {},
): Promise<OutcomeResult> {
  assertEngine(engine);
  const reason = typeof outcome === 'string' ? outcome : outcome?.reason;
  if (!(OUTCOME_REASONS as readonly string[]).includes(reason)) {
    throw new BroError('bad-args', `unknown outcome reason "${String(reason)}"`, { hint: `one of: ${OUTCOME_REASONS.join(', ')}` });
  }
  const env = opts.env ?? process.env;
  const dir = opts.stateDir ?? stateDir(env);
  const cfg = resolveEngineConfig(engine, { stateDir: dir, env, override: opts.config });
  const now = opts.now ?? Date.now;

  return withStateLock(dir, () => {
    const st = loadState(dir);
    const e = engineOf(st, engine);
    const t = now();
    let applied = 0;
    if (LOCAL_REASONS.has(reason)) {
      return { engine, reason, suspendedUntil: e.suspendedUntil, suspendedForMs: 0, consecutiveErrors: e.consecutiveErrors };
    }
    if (reason === 'ok') {
      e.consecutiveErrors = 0;
      e.captchaStrikes = 0;
      e.blockStrikes = 0;
      e.suspendedUntil = null;
      e.reason = null;
    } else {
      e.consecutiveErrors += 1;
      if (reason === 'captcha') e.captchaStrikes += 1;
      if (reason === 'rate_limited' || reason === 'access_denied') e.blockStrikes += 1;
      applied = suspensionFor(reason, e, cfg.suspension);
      const until = t + applied;
      if (e.suspendedUntil === null || e.suspendedUntil <= t || until >= e.suspendedUntil) {
        e.suspendedUntil = until;
        e.reason = reason;
      }
    }
    e.lastOutcome = reason;
    e.lastOutcomeAt = t;
    writeJsonAtomic(statePath(dir), st);
    return { engine, reason, suspendedUntil: e.suspendedUntil, suspendedForMs: applied, consecutiveErrors: e.consecutiveErrors };
  }, opts);
}

export interface EngineStatus extends EngineState {
  engine: string;
  suspended: boolean;
  /** ms until the suspension lifts (0 when not suspended) */
  suspendedForMs: number;
}

/** Snapshot of every known engine (lock-free read; the file is only ever replaced atomically). */
export function readEngineStates(opts: { stateDir?: string; now?: () => number; env?: NodeJS.ProcessEnv } = {}): Record<string, EngineStatus> {
  const dir = opts.stateDir ?? stateDir(opts.env ?? process.env);
  const t = (opts.now ?? Date.now)();
  let engines: Record<string, EngineState> = {};
  try {
    engines = (JSON.parse(fs.readFileSync(statePath(dir), 'utf8')) as StateFile).engines ?? {};
  } catch { /* none yet */ }
  const out: Record<string, EngineStatus> = {};
  for (const [name, cur] of Object.entries(engines)) {
    const e = { ...emptyEngine(), ...cur };
    const suspended = e.suspendedUntil !== null && e.suspendedUntil > t;
    out[name] = { engine: name, ...e, suspended, suspendedForMs: suspended ? e.suspendedUntil! - t : 0 };
  }
  return out;
}

/** Forget an engine's counters and suspension (operator override; pacing history is kept). */
export async function resetEngine(engine: string, opts: StateOpts = {}): Promise<void> {
  assertEngine(engine);
  const dir = opts.stateDir ?? stateDir(opts.env ?? process.env);
  await withStateLock(dir, () => {
    const st = loadState(dir);
    const e = engineOf(st, engine);
    st.engines[engine] = { ...emptyEngine(), lastRequestAt: e.lastRequestAt, nextAllowedAt: e.nextAllowedAt, requests: e.requests };
    writeJsonAtomic(statePath(dir), st);
  }, opts);
}
