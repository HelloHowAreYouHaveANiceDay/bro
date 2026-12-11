import type { Browser, BrowserContext } from 'playwright';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SiteConfig } from './types.ts';

const mockState = vi.hoisted(() => {
  const liveContext = {
    close: vi.fn(async () => {}),
  };
  const liveBrowser = {
    close: vi.fn(async () => {}),
    contexts: vi.fn(() => [liveContext as unknown as BrowserContext]),
    newContext: vi.fn(async () => liveContext as unknown as BrowserContext),
  };
  const launchedContext = {
    addInitScript: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  };
  const launchedBrowser = {
    close: vi.fn(async () => {}),
    newContext: vi.fn(async () => launchedContext as unknown as BrowserContext),
  };
  const persistentContext = {
    close: vi.fn(async () => {}),
  };

  return {
    currentSession: undefined as
      | { site: string; port: number; pid: number; startedAt: string }
      | undefined,
    cdpReachable: true,
    liveBrowser,
    liveContext,
    launchedBrowser,
    launchedContext,
    persistentContext,
    connectOverCDP: vi.fn(async () => liveBrowser as unknown as Browser),
    launch: vi.fn(async () => launchedBrowser as unknown as Browser),
    launchPersistentContext: vi.fn(async () => persistentContext as unknown as BrowserContext),
    chromeInstalled: false,
    profileState: { exists: false } as { exists: boolean; meta?: { channel: string; recordedAt: string; origin: 'created' | 'assumed' } },
    writeProfileMeta: vi.fn(),
    getSession: vi.fn<(siteId: string) => { site: string; port: number; pid: number; startedAt: string } | undefined>(),
    probeCDP: vi.fn<(port: number) => Promise<string | null>>(),
  };
});

vi.mock('./playwright.ts', async (importOriginal) => ({
  // keep the real driver-selection helpers (activeDriver, automationArgs, ...); fake only the package load
  ...(await importOriginal<typeof import('./playwright.ts')>()),
  loadPlaywright: () => ({
    chromium: {
      connectOverCDP: mockState.connectOverCDP,
      launch: mockState.launch,
      launchPersistentContext: mockState.launchPersistentContext,
    },
  }),
}));

vi.mock('./browsers.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('./browsers.ts')>();
  return {
    ...real,
    // Chrome at the path Playwright finds by channel on this platform (no executablePath needed)
    detectInstalledBrowsers: () =>
      mockState.chromeInstalled
        ? [{ name: 'Google Chrome', channel: 'chrome', executablePath: real.chromeInstallPaths(process.platform, process.env)[0]!, version: '150.0.0.1', source: 'system' as const }]
        : [],
    readProfileState: () => mockState.profileState,
    writeProfileMeta: (dir: string, meta: unknown) => mockState.writeProfileMeta(dir, meta),
    browserVersion: () => null,
  };
});

vi.mock('./sessions.ts', () => ({
  getSession: (siteId: string) => mockState.getSession(siteId),
  pickPort: vi.fn(),
  probeCDP: (port: number) => mockState.probeCDP(port),
  sessionEndpoint: async (live: { port: number; host?: string }) => {
    const wsUrl = await mockState.probeCDP(live.port);
    const host = live.host ?? '127.0.0.1';
    return wsUrl ? { host, wsUrl, http: `http://${host}:${live.port}` } : null;
  },
}));

vi.mock('./paths.ts', async (importOriginal) => ({
  // real runtimeDir/isInsideDir (driver resolution tests below); fake per-site paths
  ...(await importOriginal<typeof import('./paths.ts')>()),
  authMetaPath: vi.fn(() => 'C:/tmp/auth.meta.json'),
  authPath: vi.fn(() => 'C:/tmp/auth.json'),
  profileDir: vi.fn(() => 'C:/tmp/profile'),
}));

import { openSession, runLiveSession } from './session.ts';

function makeSite(overrides: Partial<SiteConfig> = {}): SiteConfig {
  return {
    id: 'geico',
    name: 'GEICO',
    loginUrl: 'https://example.com/login',
    homeUrl: 'https://example.com/home',
    source: 'geico',
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockState.currentSession = undefined;
  mockState.cdpReachable = true;
  mockState.chromeInstalled = false;
  mockState.profileState = { exists: false };
  mockState.getSession.mockImplementation(() => mockState.currentSession);
  mockState.probeCDP.mockImplementation(async (port: number) =>
    mockState.cdpReachable ? `http://127.0.0.1:${port}` : null,
  );
});

describe('openSession', () => {
  it('refuses browser.close on a live CDP session and logs a warning', async () => {
    mockState.currentSession = {
      site: 'geico',
      port: 9333,
      pid: 4242,
      startedAt: '2026-08-31T00:00:00.000Z',
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      const session = await openSession(makeSite({ browser: 'persistent', interactive: true }), { channel: 'chrome' });

      await session.browser?.close();

      expect(mockState.connectOverCDP).toHaveBeenCalledWith('http://127.0.0.1:9333');
      expect(mockState.liveBrowser.close).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        '[bro] refusing browser.close() on a live CDP session -- connection will drop on exit',
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('closes owned launch browsers during teardown', async () => {
    const session = await openSession(makeSite({ public: true }), { channel: 'chrome' });

    await session.close();

    expect(mockState.launchedContext.close).toHaveBeenCalledTimes(1);
    expect(mockState.launchedBrowser.close).toHaveBeenCalledTimes(1);
  });

  it('closes persistent contexts during teardown', async () => {
    const session = await openSession(makeSite({ browser: 'persistent' }), { channel: 'chrome' });

    await session.close();

    expect(mockState.persistentContext.close).toHaveBeenCalledTimes(1);
  });
});

describe('runLiveSession', () => {
  it('registers the session before login detection settles and keeps it alive on non-confirmation', async () => {
    const events: string[] = [];
    let resolveDetect: ((confirmed: boolean) => void) | undefined;
    const keepAlive = vi.fn(async () => {
      events.push('keepAlive');
    });
    const writeStderr = vi.fn((msg: string) => {
      events.push(`stderr:${msg.trim()}`);
    });

    const run = runLiveSession({
      site: { id: 'linkedin', name: 'LinkedIn' },
      port: 9333,
      pid: 4242,
      startedAt: '2026-07-29T00:00:00.000Z',
      detectionTimeoutMs: 50,
      setSession: () => {
        events.push('setSession');
      },
      removeSession: vi.fn(),
      emitLive: () => {
        events.push('emitLive');
      },
      detectLogin: () =>
        new Promise<boolean>((resolve) => {
          events.push('detectLogin');
          resolveDetect = resolve;
        }),
      keepAlive,
      closeContext: vi.fn(async () => {}),
      onSignal: vi.fn(),
      onContextClose: vi.fn(),
      writeStderr,
      exit: vi.fn(),
    });

    await Promise.resolve();
    expect(events.slice(0, 3)).toEqual(['setSession', 'emitLive', 'detectLogin']);

    resolveDetect?.(false);
    await run;

    expect(keepAlive).toHaveBeenCalledTimes(1);
    expect(writeStderr).toHaveBeenCalledWith(
      expect.stringContaining("couldn't auto-confirm login within 1s -- assuming co-present, session stays live"),
    );
  });

  it('does not close the browser when login detection rejects', async () => {
    const keepAlive = vi.fn(async () => {});
    const closeContext = vi.fn(async () => {});

    await runLiveSession({
      site: { id: 'linkedin', name: 'LinkedIn' },
      port: 9333,
      pid: 4242,
      startedAt: '2026-07-29T00:00:00.000Z',
      detectionTimeoutMs: 50,
      setSession: vi.fn(),
      removeSession: vi.fn(),
      emitLive: vi.fn(),
      detectLogin: async () => {
        throw new Error('detection failed');
      },
      keepAlive,
      closeContext,
      onSignal: vi.fn(),
      onContextClose: vi.fn(),
      writeStderr: vi.fn(),
      exit: vi.fn(),
    });

    expect(closeContext).not.toHaveBeenCalled();
    expect(keepAlive).toHaveBeenCalledTimes(1);
  });
});

describe('guardSessionHost (dialog race must not kill the session host)', () => {
  it('swallows the "No dialog is showing" race and rethrows everything else', async () => {
    const { guardSessionHost, isBenignDialogRace } = await import('./session.ts');
    const handlers: Record<string, (e: unknown) => void> = {};
    const rethrown: unknown[] = [];
    const logs: string[] = [];
    guardSessionHost({ on: ((ev: string, h: (e: unknown) => void) => { handlers[ev] = h; }) as never }, (m) => logs.push(m), (e) => rethrown.push(e));
    const race = Object.assign(new Error('Protocol error (Page.handleJavaScriptDialog): No dialog is showing'), { method: 'Page.handleJavaScriptDialog' });
    expect(isBenignDialogRace(race)).toBe(true);
    handlers.uncaughtException!(race);
    handlers.unhandledRejection!(race);
    expect(rethrown).toEqual([]);
    expect(logs.length).toBe(2);
    const other = new Error('boom');
    handlers.uncaughtException!(other);
    expect(rethrown).toEqual([other]);
    expect(isBenignDialogRace(new Error('Target closed'))).toBe(false);
  });
});

const AUTOMATION_FLAG = '--disable-blink-features=AutomationControlled';

/** Re-import session.ts so its module-level driver choice sees the current BRO_DRIVER. */
async function freshSession(env: { BRO_DRIVER?: string; BRO_BROWSER_CHANNEL?: string }) {
  vi.resetModules();
  for (const k of ['BRO_DRIVER', 'BRO_BROWSER_CHANNEL'] as const) {
    if (env[k] === undefined) vi.stubEnv(k, '');
    else vi.stubEnv(k, env[k]);
  }
  return import('./session.ts');
}

describe('driver switch (BRO_DRIVER)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('default (unset): public launch keeps the flag and the webdriver init script; prefers installed Chrome', async () => {
    mockState.chromeInstalled = true; // channel policy (#49): public launches prefer a real Chrome under either driver
    const { openSession: open } = await freshSession({});
    await open(makeSite({ public: true }), { channel: 'chromium' });
    expect(mockState.launch).toHaveBeenCalledWith({
      chromiumSandbox: true,
      channel: 'chrome',
      headless: true,
      args: [AUTOMATION_FLAG],
    });
    expect(mockState.launchedContext.addInitScript).toHaveBeenCalledTimes(1);
  });

  it('default (unset): authed launch keeps the flag and the webdriver init script', async () => {
    vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    const { openSession: open } = await freshSession({});
    await open(makeSite(), { channel: 'msedge', headed: true });
    expect(mockState.launch).toHaveBeenCalledWith({
      chromiumSandbox: true,
      channel: 'msedge',
      headless: false,
      args: [AUTOMATION_FLAG],
    });
    expect(mockState.launchedBrowser.newContext).toHaveBeenCalledWith({
      storageState: 'C:/tmp/auth.json',
      acceptDownloads: true,
      viewport: null,
    });
    expect(mockState.launchedContext.addInitScript).toHaveBeenCalledTimes(1);
  });

  it('default (unset): persistent + session-host launches keep the flag first after the port', async () => {
    vi.spyOn(fs, 'mkdirSync').mockReturnValue(undefined);
    const { openSession: open, startPersistentSession } = await freshSession({});
    await open(makeSite({ browser: 'persistent' }), { channel: 'chromium' });
    const [, persistentOpts] = mockState.launchPersistentContext.mock.calls[0] as unknown as [string, { channel: string; args: string[] }];
    expect(persistentOpts.channel).toBe('chromium');
    expect(persistentOpts.args[0]).toBe(AUTOMATION_FLAG);
    expect(persistentOpts.args[1]).toMatch(/^--window-size=\d+,\d+$/);

    await startPersistentSession(makeSite(), { channel: 'chromium' });
    const [, hostOpts] = mockState.launchPersistentContext.mock.calls[1] as unknown as [string, { args: string[] }];
    expect(hostOpts.args.slice(1, 2)).toEqual([AUTOMATION_FLAG]);
  });

  it('patchright: no extra flag, no JS webdriver override, installed Chrome preferred', async () => {
    mockState.chromeInstalled = true;
    const { openSession: open } = await freshSession({ BRO_DRIVER: 'patchright' });
    await open(makeSite({ public: true }), { channel: 'chromium' });
    expect(mockState.launch).toHaveBeenCalledWith({
      chromiumSandbox: true,
      channel: 'chrome',
      headless: true,
      args: [],
    });
    expect(mockState.launchedContext.addInitScript).not.toHaveBeenCalled();
  });

  it('patchright: BRO_BROWSER_CHANNEL wins over the Chrome preference; no Chrome keeps chromium', async () => {
    mockState.chromeInstalled = true;
    let mod = await freshSession({ BRO_DRIVER: 'patchright', BRO_BROWSER_CHANNEL: 'chromium' });
    await mod.openSession(makeSite({ public: true }), { channel: 'chromium' });
    expect(mockState.launch).toHaveBeenLastCalledWith(expect.objectContaining({ channel: 'chromium', args: [] }));

    mockState.chromeInstalled = false;
    mod = await freshSession({ BRO_DRIVER: 'patchright' });
    await mod.openSession(makeSite({ public: true }), { channel: 'chromium' });
    expect(mockState.launch).toHaveBeenLastCalledWith(expect.objectContaining({ channel: 'chromium', args: [] }));
  });

  it('patchright: session host launch drops the flag but keeps the debug port and window size', async () => {
    vi.spyOn(fs, 'mkdirSync').mockReturnValue(undefined);
    const { startPersistentSession } = await freshSession({ BRO_DRIVER: 'Patchright ' });
    await startPersistentSession(makeSite(), { channel: 'chromium' });
    const [, hostOpts] = mockState.launchPersistentContext.mock.calls[0] as unknown as [string, { args: string[] }];
    expect(hostOpts.args).toHaveLength(2);
    expect(hostOpts.args[0]).toMatch(/^--remote-debugging-port=/);
    expect(hostOpts.args[1]).toMatch(/^--window-size=/);
    expect(hostOpts.args).not.toContain(AUTOMATION_FLAG);
  });
});

describe('channel policy at launch (#49)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('a logged-in persistent profile with no record keeps the configured channel even when Chrome is installed, and records it', async () => {
    vi.spyOn(fs, 'mkdirSync').mockReturnValue(undefined);
    mockState.chromeInstalled = true;
    mockState.profileState = { exists: true };
    const { openSession: open } = await freshSession({ BRO_DRIVER: 'patchright' });
    await open(makeSite({ id: 'gsc', browser: 'persistent', headed: true }), { channel: 'chromium' });
    const [dir, o] = mockState.launchPersistentContext.mock.calls[0] as unknown as [string, { channel: string; executablePath?: string }];
    expect(dir).toBe('C:/tmp/profile');
    expect(o.channel).toBe('chromium');
    expect(o.executablePath).toBeUndefined();
    expect(mockState.writeProfileMeta).toHaveBeenCalledWith('C:/tmp/profile', expect.objectContaining({ channel: 'chromium', origin: 'assumed' }));
  });

  it('a recorded profile launches its recorded channel and is not re-recorded', async () => {
    vi.spyOn(fs, 'mkdirSync').mockReturnValue(undefined);
    mockState.chromeInstalled = true;
    mockState.profileState = { exists: true, meta: { channel: 'msedge', recordedAt: '2026-12-01T00:00:00.000Z', origin: 'created' } };
    const { startPersistentSession } = await freshSession({});
    await startPersistentSession(makeSite({ id: 'schwab', browser: 'persistent', interactive: true }), { channel: 'chromium' });
    const [, o] = mockState.launchPersistentContext.mock.calls[0] as unknown as [string, { channel: string }];
    expect(o.channel).toBe('msedge');
    expect(mockState.writeProfileMeta).not.toHaveBeenCalled();
  });

  it('scratch (public persistent) moves to Chrome in a sibling profile dir; the session row records the browser', async () => {
    vi.spyOn(fs, 'mkdirSync').mockReturnValue(undefined);
    mockState.chromeInstalled = true;
    mockState.profileState = { exists: true }; // an old chromium scratch profile
    const mod = await freshSession({});
    await mod.startPersistentSession(makeSite({ id: 'scratch', public: true, browser: 'persistent' }), { channel: 'chromium' });
    const [dir, o] = mockState.launchPersistentContext.mock.calls[0] as unknown as [string, { channel: string }];
    expect(o.channel).toBe('chrome');
    expect(dir).toBe('C:/tmp/profile-chrome');
    const rows: unknown[] = [];
    await mod.runLiveSession({
      site: { id: 'scratch', name: 'Scratch' }, port: 9333, pid: 1, startedAt: 'x', detectionTimeoutMs: 10,
      setSession: (r) => rows.push(r), removeSession: vi.fn(), emitLive: vi.fn(), detectLogin: async () => true,
      keepAlive: async () => {}, closeContext: async () => {}, onSignal: vi.fn(), onContextClose: vi.fn(), writeStderr: vi.fn(), exit: vi.fn(),
    });
    expect(rows[0]).toMatchObject({ site: 'scratch', browser: { channel: 'chrome', version: '150.0.0.1', profileDir: 'C:/tmp/profile-chrome', reason: 'preferred' } });
  });

  it('BRO_BROWSER_CHANNEL overrides the policy for public launches', async () => {
    mockState.chromeInstalled = true;
    const { openSession: open } = await freshSession({ BRO_BROWSER_CHANNEL: 'chromium' });
    await open(makeSite({ public: true }), { channel: 'chromium' });
    expect(mockState.launch).toHaveBeenLastCalledWith(expect.objectContaining({ channel: 'chromium' }));
  });
});

describe('playwright.ts driver helpers', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('activeDriver: default playwright, opt-in patchright, rejects unknown values', async () => {
    const { activeDriver } = await vi.importActual<typeof import('./playwright.ts')>('./playwright.ts');
    expect(activeDriver({})).toBe('playwright');
    expect(activeDriver({ BRO_DRIVER: '' })).toBe('playwright');
    expect(activeDriver({ BRO_DRIVER: 'playwright' })).toBe('playwright');
    expect(activeDriver({ BRO_DRIVER: ' PatchRight ' })).toBe('patchright');
    expect(() => activeDriver({ BRO_DRIVER: 'puppeteer' })).toThrow(/BRO_DRIVER must be/);
  });

  it('effectiveChannel only swaps the bundled chromium default, only under patchright', async () => {
    const { effectiveChannel } = await vi.importActual<typeof import('./playwright.ts')>('./playwright.ts');
    const pr = { driver: 'patchright' as const, env: {}, chromeInstalled: true };
    expect(effectiveChannel('chromium', pr)).toBe('chrome');
    expect(effectiveChannel('msedge', pr)).toBe('msedge');
    expect(effectiveChannel('chromium', { ...pr, chromeInstalled: false })).toBe('chromium');
    expect(effectiveChannel('chromium', { ...pr, env: { BRO_BROWSER_CHANNEL: 'chromium' } })).toBe('chromium');
    expect(effectiveChannel('chromium', { ...pr, driver: 'playwright' })).toBe('chromium');
  });

  it('chromeInstalled checks the per-platform Chrome paths without touching the disk', async () => {
    const { chromeInstalled, chromeInstallPaths } = await vi.importActual<typeof import('./playwright.ts')>('./playwright.ts');
    const mac = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    expect(chromeInstalled('darwin', { HOME: '/Users/x' }, (p) => p === mac)).toBe(true);
    expect(chromeInstalled('darwin', { HOME: '/Users/x' }, () => false)).toBe(false);
    expect(chromeInstallPaths('win32', { PROGRAMFILES: 'C:\\Program Files' })).toEqual([
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    ]);
    expect(chromeInstallPaths('linux', {})).toContain('/opt/google/chrome/chrome');
  });

  it('patchright resolves from the runtime dir first; the SEA never falls back to a checkout', async () => {
    const { patchrightRequireBases, automationArgs, wantsWebdriverOverride } =
      await vi.importActual<typeof import('./playwright.ts')>('./playwright.ts');
    expect(patchrightRequireBases(false, '/rt', '/repo/src/lib/playwright.ts')).toEqual([
      path.join('/rt', 'package.json'),
      '/repo/src/lib/playwright.ts',
    ]);
    expect(patchrightRequireBases(true, '/rt', undefined)).toEqual([path.join('/rt', 'package.json')]);
    expect(automationArgs('playwright')).toEqual([AUTOMATION_FLAG]);
    expect(automationArgs('patchright')).toEqual([]);
    expect(wantsWebdriverOverride('playwright')).toBe(true);
    expect(wantsWebdriverOverride('patchright')).toBe(false);
  });

  it('loadPlaywright with BRO_DRIVER=patchright loads the runtime-dir patchright package', async () => {
    const rt = fs.mkdtempSync(path.join(os.tmpdir(), 'bro-rt-'));
    try {
      const pkg = path.join(rt, 'node_modules', 'patchright');
      fs.mkdirSync(pkg, { recursive: true });
      fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: 'patchright', main: 'index.js' }));
      fs.writeFileSync(path.join(pkg, 'index.js'), "module.exports = { chromium: { fake: 'runtime-patchright' } };");
      vi.stubEnv('BRO_RUNTIME', rt);
      vi.stubEnv('BRO_DRIVER', 'patchright');
      const { loadPlaywright } = await vi.importActual<typeof import('./playwright.ts')>('./playwright.ts');
      expect((loadPlaywright().chromium as unknown as { fake: string }).fake).toBe('runtime-patchright');
    } finally {
      fs.rmSync(rt, { recursive: true, force: true });
    }
  });
});
