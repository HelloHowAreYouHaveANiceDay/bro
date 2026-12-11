import fs from 'node:fs';
import type { Browser, BrowserContext } from 'playwright';
import type { SiteConfig } from './types.ts';
import { activeDriver, automationArgs, loadPlaywright, wantsWebdriverOverride } from './playwright.ts';
import { authPath, authMetaPath, profileDir } from './paths.ts';
import {
  browserVersion, defaultDetectDeps, detectInstalledBrowsers, readProfileState, resolveLaunch, writeProfileMeta, type LaunchChoice,
} from './browsers.ts';

// See context.ts: load via createRequire (runtime-dir-pinned in the SEA), not a static import.
// BRO_DRIVER=patchright swaps in the patchright package; `driver` records which one was loaded.
const { chromium } = loadPlaywright();
const driver = activeDriver();

/**
 * Which browser a launch uses -- the ONE resolver for every launch path below (policy: browsers.ts
 * `resolveLaunch`). `configuredChannel` is loadConfig().browserChannel (BRO_BROWSER_CHANNEL or the
 * platform default), i.e. what bro launched before the policy existed.
 */
export function chooseLaunch(site: SiteConfig, mode: 'persistent' | 'launch', configuredChannel: string): LaunchChoice {
  return resolveLaunch({
    site,
    mode,
    configuredChannel,
    env: process.env,
    platform: process.platform,
    browsers: detectInstalledBrowsers(),
    ...(mode === 'persistent' ? { profileDir: profileDir(site.id), profile: readProfileState } : {}),
  });
}

/** Playwright launch options for a choice: channel, plus executablePath when Playwright can't find it by channel. */
function browserOpts(choice: LaunchChoice): { channel: string; executablePath?: string } {
  return { channel: choice.channel, ...(choice.executablePath ? { executablePath: choice.executablePath } : {}) };
}

/** After a successful persistent launch: record the profile's browser if it had no record yet. */
function recordProfile(choice: LaunchChoice): void {
  if (!choice.record || !choice.profileDir) return;
  const rec = { ...choice.record };
  if (rec.channel === 'chromium' && !rec.version) {
    try {
      rec.version = browserVersion(chromium.executablePath(), defaultDetectDeps());
    } catch {
      /* best effort */
    }
  }
  try {
    writeProfileMeta(choice.profileDir, rec);
  } catch {
    /* a read-only profile dir must not fail the launch */
  }
}

/** Browser each site's session host launched in THIS process (runLiveSession puts it in the registry row). */
const launchedBrowsers = new Map<string, NonNullable<LiveSession['browser']>>();

function describeChoice(choice: LaunchChoice): NonNullable<LiveSession['browser']> {
  return {
    channel: choice.channel,
    version: choice.record?.version ?? choice.version ?? null,
    ...(choice.executablePath ? { executablePath: choice.executablePath } : {}),
    ...(choice.profileDir ? { profileDir: choice.profileDir } : {}),
    reason: choice.reason,
  };
}

/** Hide navigator.webdriver via a JS getter -- playwright only (patchright's launch flag covers it). */
async function maybeOverrideWebdriver(context: BrowserContext): Promise<void> {
  if (!wantsWebdriverOverride(driver)) return;
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => false });
  });
}
import { authExpired } from './errors.ts';
import { getSession, sessionEndpoint, pickPort } from './sessions.ts';
import type { LiveSession } from './sessions.ts';
import { DEFAULT_INTERACTIVE_LOGIN_TIMEOUT_MS } from './authGuard.ts';
import { openDownloadWatcher, type DownloadWatcher } from './downloadWatcher.ts';

/** A randomized, non-maximized window size (avoids a fixed fingerprint + doesn't hog the screen). */
function randomWindowSizeArg(): string {
  const width = 1100 + Math.floor(Math.random() * 300); // 1100-1400
  const height = 780 + Math.floor(Math.random() * 220); // 780-1000
  return `--window-size=${width},${height}`;
}

export interface Session {
  /** absent in persistent mode (launchPersistentContext owns its own browser) */
  browser?: Browser;
  context: BrowserContext;
  /** live (CDP-attached) sessions only: finds downloads that missed Playwright's artifacts dir */
  downloads?: DownloadWatcher;
  close(): Promise<void>;
}

const LIVE_SESSION_CLOSE_WARNING =
  '[bro] refusing browser.close() on a live CDP session -- connection will drop on exit';

function protectLiveBrowser(browser: Browser): Browser {
  return new Proxy(browser, {
    get(target, prop, receiver) {
      if (prop === 'close') {
        return async () => {
          console.warn(LIVE_SESSION_CLOSE_WARNING);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/**
 * Launch a browser and open a context pre-loaded with the site's saved storageState.
 * Throws auth-expired if no auth.json exists yet.
 */
export async function openSession(
  site: SiteConfig,
  opts: { channel: string; headed?: boolean },
): Promise<Session> {
  // 1. Live session (from `bro session start`): attach over CDP and REUSE the logged-in context.
  //    Never close the externally-owned browser -- the session stays alive for the next run.
  const live = getSession(site.id);
  const endpoint = live ? await sessionEndpoint(live) : null;
  if (live && endpoint) {
    // Open the download watcher BEFORE Playwright attaches (see downloadWatcher.ts): another CDP
    // client detaching resets the browser-wide download behavior, and then only the watcher knows
    // where the file actually landed. Best effort -- a run without it behaves as before.
    const downloads = await openDownloadWatcher(live.port, { host: endpoint.host }).catch(() => undefined);
    const rawBrowser = await chromium.connectOverCDP(endpoint.http);
    const context = rawBrowser.contexts()[0] ?? (await rawBrowser.newContext());
    return {
      browser: protectLiveBrowser(rawBrowser),
      context,
      downloads,
      close: async () => {
        /* keep the live session alive; our CDP connection drops when this process exits */
        downloads?.close();
      },
    };
  }

  // Persistent mode: drive the REAL installed browser (Chrome/Edge) on a per-site profile, inheriting
  // a genuine device fingerprint + the profile's own login cookies. No auth.json/storageState -- the
  // profile carries the session. For hardened fingerprinting sites that block a fresh context.
  if (site.browser === 'persistent') {
    const choice = chooseLaunch(site, 'persistent', opts.channel);
    const dir = choice.profileDir!;
    fs.mkdirSync(dir, { recursive: true });
    const context = await chromium.launchPersistentContext(dir, { chromiumSandbox: true,
      ...browserOpts(choice),
      headless: false, // persistent + headless defeats the purpose and is itself detectable
      acceptDownloads: true,
      viewport: null,
      args: [...automationArgs(driver), randomWindowSizeArg()],
    });
    recordProfile(choice);
    return { context, close: async () => { await context.close(); } };
  }

  // Public sites have no stored credentials -- launch a fresh context with no storageState.
  if (site.public) {
    const browser = await chromium.launch({ chromiumSandbox: true,
      ...browserOpts(chooseLaunch(site, 'launch', opts.channel)),
      headless: !(opts.headed || site.headed),
      args: automationArgs(driver),
    });
    const context = await browser.newContext({ acceptDownloads: true, viewport: null });
    await maybeOverrideWebdriver(context);
    return { browser, context, close: async () => { await context.close(); await browser.close(); } };
  }

  const statePath = authPath(site.id);
  if (!fs.existsSync(statePath)) throw authExpired(site.id);

  const browser = await chromium.launch({ chromiumSandbox: true,
    ...browserOpts(chooseLaunch(site, 'launch', opts.channel)),
    headless: !(opts.headed || site.headed),
    // suppress the loudest automation signal so bot-detection (e.g. Cloudflare) doesn't challenge/block
    // (patchright adds this flag itself, so automationArgs() is empty there)
    args: automationArgs(driver),
  });
  const context = await browser.newContext({
    storageState: statePath,
    acceptDownloads: true,
    viewport: null,
  });
  await maybeOverrideWebdriver(context);
  return {
    browser,
    context,
    close: async () => {
      await context.close();
      await browser.close();
    },
  };
}

/**
 * Persist the (possibly refreshed) storageState back to auth.json after a successful run,
 * so rotating-cookie sessions live longer (G9). Re-stamps auth.meta.json's refreshedAt.
 */
export async function persistState(site: SiteConfig, context: BrowserContext, stampIso: string): Promise<void> {
  await context.storageState({ path: authPath(site.id) });
  const metaPath = authMetaPath(site.id);
  let meta: Record<string, unknown> = {};
  try {
    meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as Record<string, unknown>;
  } catch {
    /* first write */
  }
  meta['refreshedAt'] = stampIso;
  fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2) + '\n');
}

/** The tab a session host uses for login detection: a restored tab already on the site's domain (no duplicate tab), else the first. */
export function pickLoginPage<P extends { url(): string }>(pages: P[], site: Pick<SiteConfig, 'homeUrl' | 'loginUrl'>): P | undefined {
  const base = (u: string) => {
    try {
      return new URL(u).hostname.split('.').filter(Boolean).slice(-2).join('.');
    } catch {
      return '';
    }
  };
  const want = new Set([base(site.homeUrl), base(site.loginUrl)].filter(Boolean));
  return pages.find((p) => want.has(base(p.url()))) ?? pages[0];
}

/**
 * Launch a long-lived persistent session with a CDP debug port. The caller (`bro session start`)
 * keeps its process alive holding this open; `openSession` attaches to it over the port. Returns the
 * live context + the chosen CDP port.
 */
export async function startPersistentSession(
  site: SiteConfig,
  opts: { channel: string },
): Promise<{ context: BrowserContext; port: number }> {
  const choice = chooseLaunch(site, 'persistent', opts.channel);
  const dir = choice.profileDir!;
  fs.mkdirSync(dir, { recursive: true });
  const port = await pickPort();
  const context = await chromium.launchPersistentContext(dir, { chromiumSandbox: true,
    ...browserOpts(choice),
    headless: false,
    acceptDownloads: true,
    viewport: null,
    args: [
      `--remote-debugging-port=${port}`,
      ...automationArgs(driver),
      randomWindowSizeArg(),
    ],
  });
  recordProfile(choice);
  launchedBrowsers.set(site.id, describeChoice(choice));
  return { context, port };
}

/**
 * True for the Playwright error raised when two CDP clients race to answer the same JavaScript dialog: the host's
 * auto-dismiss loses to another attached client (e.g. a workflow that accepted a beforeunload "Leave site?" prompt)
 * and Playwright throws `Page.handleJavaScriptDialog: No dialog is showing` from an event handler, with no caller to
 * catch it. Uncaught, it killed the session host -- and with it the persistent browser every attached client was
 * using (ESPN draft room reload, 2026-10-16). The dialog is already handled, so it is safe to ignore.
 */
export function isBenignDialogRace(err: unknown): boolean {
  const e = err as { method?: string; message?: string } | null;
  if (!e) return false;
  return (
    (e.method === 'Page.handleJavaScriptDialog' || /Page\.handleJavaScriptDialog/.test(e.message ?? '')) &&
    /No dialog is showing/i.test(e.message ?? '')
  );
}

/** Keep the session host alive through benign dialog races; anything else still crashes as before. */
export function guardSessionHost(
  proc: Pick<NodeJS.Process, 'on'>,
  writeStderr: (msg: string) => void,
  rethrow: (err: unknown) => void,
): void {
  const handle = (err: unknown) => {
    if (isBenignDialogRace(err)) {
      writeStderr('[bro] ignored a dialog already answered by another client (No dialog is showing).\n');
      return;
    }
    rethrow(err);
  };
  proc.on('uncaughtException', handle);
  proc.on('unhandledRejection', handle);
}

export interface RunLiveSessionOptions {
  site: Pick<SiteConfig, 'id' | 'name'>;
  port: number;
  /** loopback address the browser's CDP server bound (recorded so attach never hits another browser) */
  host?: string;
  pid: number;
  startedAt: string;
  detectionTimeoutMs?: number;
  setSession: (session: LiveSession) => void;
  removeSession: (siteId: string) => void;
  emitLive: () => void;
  detectLogin: () => Promise<boolean>;
  keepAlive: () => Promise<void>;
  closeContext: () => Promise<void>;
  onSignal: (signal: NodeJS.Signals, handler: () => void) => void;
  onContextClose: (handler: () => void) => void;
  writeStderr: (msg: string) => void;
  exit: (code: number) => void;
}

export async function runLiveSession(opts: RunLiveSessionOptions): Promise<void> {
  opts.setSession({
    site: opts.site.id,
    port: opts.port,
    ...(opts.host ? { host: opts.host } : {}),
    pid: opts.pid,
    startedAt: opts.startedAt,
    ...(launchedBrowsers.has(opts.site.id) ? { browser: launchedBrowsers.get(opts.site.id) } : {}),
  });
  opts.emitLive();

  const shutdown = async () => {
    opts.removeSession(opts.site.id);
    await opts.closeContext().catch(() => {});
    opts.exit(0);
  };
  opts.onSignal('SIGINT', () => {
    void shutdown();
  });
  opts.onSignal('SIGTERM', () => {
    void shutdown();
  });
  opts.onContextClose(() => {
    opts.removeSession(opts.site.id);
    opts.exit(0);
  });

  const detectionTimeoutMs = opts.detectionTimeoutMs ?? DEFAULT_INTERACTIVE_LOGIN_TIMEOUT_MS;
  let confirmed = false;
  try {
    confirmed = await opts.detectLogin();
  } catch {
    confirmed = false;
  }

  if (confirmed) {
    opts.writeStderr('[bro] login confirmed.\n');
  } else {
    const timeoutSeconds = Math.max(1, Math.round(detectionTimeoutMs / 1000));
    opts.writeStderr(
      `[bro] couldn't auto-confirm login within ${timeoutSeconds}s -- assuming co-present, session stays live.\n`,
    );
  }

  await opts.keepAlive();
}
