import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { BroError, type BroErrorKind } from './errors.ts';
import type { SiteConfig } from './types.ts';
import { playwrightBrowsersDir, profileDir } from './paths.ts';

/**
 * Browser detection, the launch-channel policy and the guided Chrome install (issue #49).
 *
 * Everything that touches the machine goes through injectable deps (fs, exec, download), so the
 * detection, policy and install decisions are unit-testable per OS without a real browser.
 *
 * Channel policy (`resolveLaunch`), in order:
 *   1. BRO_BROWSER_CHANNEL set           -> that channel, always (explicit override).
 *   2. persistent, logged-in site        -> the channel recorded in the profile's bro-browser.json;
 *      a profile with no record          -> the channel it was launched with until now (the
 *                                           configured default: chromium on Mac/Linux, msedge on
 *                                           Windows) and that is recorded, so it never changes;
 *      no profile yet                    -> the preferred real browser (recorded at creation).
 *   3. public site (scratch, search, ask) -> the preferred real browser: Chrome, else Edge on
 *      Windows, else Playwright Chromium. A public persistent profile created with a different
 *      channel is not reused (a profile from a newer Chromium can refuse to open in an older Chrome);
 *      that site gets a sibling `<profile>-<channel>` dir instead. Nothing of value lives there.
 *   4. authed launch-mode site (auth.json) -> the configured channel, unchanged.
 */

/** Playwright channel names bro can report. */
export type Channel = 'chrome' | 'chrome-beta' | 'chrome-dev' | 'chrome-canary' | 'msedge' | 'chromium' | (string & {});

export type BrowserSource = 'system' | 'user' | 'playwright';

export interface DetectedBrowser {
  /** human label, e.g. "Google Chrome", "Chromium (Playwright r1228)" */
  name: string;
  channel: Channel;
  executablePath: string;
  /** e.g. "149.0.7827.55"; null when it could not be read */
  version: string | null;
  /** system = machine-wide install, user = per-user install, playwright = ms-playwright cache */
  source: BrowserSource;
  /** playwright cache only: the build revision (chromium-<rev>) */
  revision?: number;
  /** playwright cache only: which installed driver packages launch this build */
  usedBy?: string[];
  /** playwright cache only: no installed driver uses this build (safe to prune) */
  stale?: boolean;
}

export interface DetectDeps {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  home: string;
  exists(p: string): boolean;
  /** utf8 text, undefined when unreadable */
  readFile(p: string): string | undefined;
  /** entry names, [] when unreadable */
  readdir(p: string): string[];
  /** combined stdout+stderr of a short command, undefined when it failed to run */
  exec(cmd: string, args: string[]): string | undefined;
  /** the ms-playwright cache dir */
  playwrightBrowsersDir: string;
  /** chromium executable of each installed driver package (playwright / patchright) */
  driverExecutables: Array<{ driver: string; executablePath: string }>;
}

function pathFor(platform: NodeJS.Platform): typeof path.posix {
  return platform === 'win32' ? path.win32 : path.posix;
}

/** Well-known install paths of Google Chrome (stable) per platform. Kept for #46 callers. */
export function chromeInstallPaths(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  if (platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      path.join(env.HOME || '', 'Applications', 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'),
    ];
  }
  if (platform === 'win32') {
    const roots = [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA].filter((r): r is string => !!r);
    return roots.map((r) => path.win32.join(r, 'Google', 'Chrome', 'Application', 'chrome.exe'));
  }
  return ['/opt/google/chrome/chrome', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable'];
}

export function chromeInstalled(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  exists: (p: string) => boolean = fs.existsSync,
): boolean {
  return chromeInstallPaths(platform, env).some((p) => exists(p));
}

interface Candidate {
  name: string;
  channel: Channel;
  executablePath: string;
  source: BrowserSource;
}

const MAC_APPS: Array<{ name: string; channel: Channel; app: string; exe: string }> = [
  { name: 'Google Chrome', channel: 'chrome', app: 'Google Chrome.app', exe: 'Google Chrome' },
  { name: 'Google Chrome Beta', channel: 'chrome-beta', app: 'Google Chrome Beta.app', exe: 'Google Chrome Beta' },
  { name: 'Google Chrome Dev', channel: 'chrome-dev', app: 'Google Chrome Dev.app', exe: 'Google Chrome Dev' },
  { name: 'Google Chrome Canary', channel: 'chrome-canary', app: 'Google Chrome Canary.app', exe: 'Google Chrome Canary' },
  { name: 'Microsoft Edge', channel: 'msedge', app: 'Microsoft Edge.app', exe: 'Microsoft Edge' },
];

const WIN_APPS: Array<{ name: string; channel: Channel; rel: string; userOnly?: boolean }> = [
  { name: 'Google Chrome', channel: 'chrome', rel: 'Google\\Chrome\\Application\\chrome.exe' },
  { name: 'Google Chrome Beta', channel: 'chrome-beta', rel: 'Google\\Chrome Beta\\Application\\chrome.exe' },
  { name: 'Google Chrome Dev', channel: 'chrome-dev', rel: 'Google\\Chrome Dev\\Application\\chrome.exe' },
  { name: 'Google Chrome Canary', channel: 'chrome-canary', rel: 'Google\\Chrome SxS\\Application\\chrome.exe', userOnly: true },
  { name: 'Microsoft Edge', channel: 'msedge', rel: 'Microsoft\\Edge\\Application\\msedge.exe' },
];

const LINUX_APPS: Array<{ name: string; channel: Channel; paths: string[]; bins: string[] }> = [
  { name: 'Google Chrome', channel: 'chrome', paths: ['/opt/google/chrome/chrome'], bins: ['google-chrome', 'google-chrome-stable'] },
  { name: 'Google Chrome Beta', channel: 'chrome-beta', paths: ['/opt/google/chrome-beta/chrome'], bins: ['google-chrome-beta'] },
  { name: 'Google Chrome Dev', channel: 'chrome-dev', paths: ['/opt/google/chrome-unstable/chrome'], bins: ['google-chrome-unstable'] },
  { name: 'Microsoft Edge', channel: 'msedge', paths: ['/opt/microsoft/msedge/msedge'], bins: ['microsoft-edge', 'microsoft-edge-stable'] },
];

/**
 * Where Playwright/Patchright look for a channel on their own. A browser found anywhere else (e.g. a
 * per-user ~/Applications install on Mac) must be launched with an explicit executablePath, because
 * channel 'chrome' on Mac only ever looks in /Applications. Windows: Playwright searches LOCALAPPDATA,
 * PROGRAMFILES and PROGRAMFILES(X86) itself, so no override is needed there.
 */
const PLAYWRIGHT_CHANNEL_PATHS: Partial<Record<NodeJS.Platform, Record<string, string>>> = {
  darwin: Object.fromEntries(MAC_APPS.map((a) => [a.channel, `/Applications/${a.app}/Contents/MacOS/${a.exe}`])),
  linux: {
    chrome: '/opt/google/chrome/chrome',
    'chrome-beta': '/opt/google/chrome-beta/chrome',
    'chrome-dev': '/opt/google/chrome-unstable/chrome',
    msedge: '/opt/microsoft/msedge/msedge',
  },
};

/** True when Playwright finds `exe` by channel alone (no executablePath needed). */
export function playwrightFindsByChannel(channel: string, exe: string, platform: NodeJS.Platform): boolean {
  if (channel === 'chromium') return true;
  if (platform === 'win32') return true;
  const table = PLAYWRIGHT_CHANNEL_PATHS[platform];
  return !!table && table[channel] === exe;
}

function installedCandidates(deps: DetectDeps): Candidate[] {
  const out: Candidate[] = [];
  const add = (c: Candidate) => {
    if (deps.exists(c.executablePath)) out.push(c);
  };
  if (deps.platform === 'darwin') {
    for (const a of MAC_APPS) {
      add({ name: a.name, channel: a.channel, source: 'system', executablePath: `/Applications/${a.app}/Contents/MacOS/${a.exe}` });
      add({ name: a.name, channel: a.channel, source: 'user', executablePath: path.posix.join(deps.home, 'Applications', a.app, 'Contents', 'MacOS', a.exe) });
    }
  } else if (deps.platform === 'win32') {
    const roots: Array<[string | undefined, BrowserSource]> = [
      [deps.env.PROGRAMFILES, 'system'],
      [deps.env['PROGRAMFILES(X86)'], 'system'],
      [deps.env.LOCALAPPDATA, 'user'],
    ];
    for (const a of WIN_APPS) {
      for (const [root, source] of roots) {
        if (!root || (a.userOnly && source !== 'user')) continue;
        add({ name: a.name, channel: a.channel, source, executablePath: path.win32.join(root, a.rel) });
      }
    }
  } else {
    const pathDirs = (deps.env.PATH || '').split(':').filter(Boolean);
    for (const a of LINUX_APPS) {
      const before = out.length;
      for (const p of a.paths) add({ name: a.name, channel: a.channel, source: 'system', executablePath: p });
      if (out.length > before) continue; // PATH entries are usually symlinks to the /opt install
      for (const bin of a.bins) {
        const hit = pathDirs.map((d) => path.posix.join(d, bin)).find((p) => deps.exists(p));
        if (hit) {
          out.push({ name: a.name, channel: a.channel, source: 'system', executablePath: hit });
          break;
        }
      }
    }
  }
  // de-dupe (two PROGRAMFILES vars can point at the same dir)
  const seen = new Set<string>();
  return out.filter((c) => (seen.has(c.executablePath.toLowerCase()) ? false : (seen.add(c.executablePath.toLowerCase()), true)));
}

const VERSION_RE = /(\d+\.\d+\.\d+\.\d+)/;

/** Mac: read CFBundleShortVersionString from <App>.app/Contents/Info.plist (exe = .../Contents/MacOS/<exe>). */
export function macAppVersion(exe: string, deps: Pick<DetectDeps, 'readFile' | 'exec'>): string | null {
  const plist = path.posix.join(path.posix.dirname(path.posix.dirname(exe)), 'Info.plist');
  const text = deps.readFile(plist);
  if (text && !text.startsWith('bplist')) {
    const m = /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/.exec(text);
    if (m) return m[1]!.trim();
  }
  const out = deps.exec('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', plist]);
  const v = out?.trim();
  return v && /^\d+(\.\d+)+$/.test(v) ? v : null;
}

/** Windows: Chrome/Edge keep a `<version>` folder next to the exe (no process spawn needed). */
export function winAppVersion(exe: string, deps: Pick<DetectDeps, 'readdir'>): string | null {
  const versions = deps.readdir(path.win32.dirname(exe)).filter((n) => /^\d+(\.\d+){3}$/.test(n));
  if (!versions.length) return null;
  const key = (v: string) => v.split('.').map(Number);
  versions.sort((a, b) => {
    const ka = key(a);
    const kb = key(b);
    for (let i = 0; i < 4; i++) if (ka[i] !== kb[i]) return ka[i]! - kb[i]!;
    return 0;
  });
  return versions[versions.length - 1]!;
}

export function browserVersion(exe: string, deps: DetectDeps): string | null {
  if (deps.platform === 'darwin') return macAppVersion(exe, deps);
  if (deps.platform === 'win32') return winAppVersion(exe, deps);
  const out = deps.exec(exe, ['--version']);
  return out ? (VERSION_RE.exec(out)?.[1] ?? null) : null;
}

/** Executable inside one ms-playwright `chromium-<rev>` dir, across the layouts Playwright has used. */
function cachedChromiumExe(buildDir: string, deps: DetectDeps): string | undefined {
  const p = pathFor(deps.platform);
  const subs = deps.readdir(buildDir).filter((n) => n.startsWith('chrome-'));
  for (const sub of subs) {
    const base = p.join(buildDir, sub);
    const candidates =
      deps.platform === 'darwin'
        ? [
            p.join(base, 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
            p.join(base, 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
          ]
        : deps.platform === 'win32'
          ? [p.join(base, 'chrome.exe')]
          : [p.join(base, 'chrome')];
    const hit = candidates.find((c) => deps.exists(c));
    if (hit) return hit;
  }
  return undefined;
}

function cachedChromiumBuilds(deps: DetectDeps): DetectedBrowser[] {
  const p = pathFor(deps.platform);
  const builds: DetectedBrowser[] = [];
  for (const entry of deps.readdir(deps.playwrightBrowsersDir)) {
    const m = /^chromium-(\d+)$/.exec(entry);
    if (!m) continue;
    const dir = p.join(deps.playwrightBrowsersDir, entry);
    const exe = cachedChromiumExe(dir, deps);
    if (!exe) continue;
    const rel = (e: string) => p.relative(deps.playwrightBrowsersDir, e).split(/[\\/]/)[0];
    const usedBy = deps.driverExecutables.filter((d) => rel(d.executablePath) === entry).map((d) => d.driver);
    builds.push({
      name: `Chromium (Playwright r${m[1]})`,
      channel: 'chromium',
      executablePath: exe,
      version: browserVersion(exe, deps),
      source: 'playwright',
      revision: Number(m[1]),
      usedBy,
      stale: usedBy.length === 0,
    });
  }
  return builds.sort((a, b) => (b.revision ?? 0) - (a.revision ?? 0));
}

/** Installed Chrome channels + Edge only (what the launch policy needs; no cache scan). */
export function detectInstalledBrowsers(deps: Partial<DetectDeps> = {}): DetectedBrowser[] {
  const d = { ...defaultDetectDeps(), ...deps };
  return installedCandidates(d).map((c) => ({ ...c, version: browserVersion(c.executablePath, d) }));
}

/** Every usable browser: installed Chrome channels + Edge, then the Playwright Chromium cache. */
export function detectBrowsers(deps: Partial<DetectDeps> = {}): DetectedBrowser[] {
  const d = { ...defaultDetectDeps(), ...deps };
  return [...detectInstalledBrowsers(d), ...cachedChromiumBuilds(d)];
}

export function defaultDetectDeps(): DetectDeps {
  return {
    platform: process.platform,
    env: process.env,
    home: process.env.HOME || os.homedir(),
    exists: (p) => fs.existsSync(p),
    readFile: (p) => {
      try {
        return fs.readFileSync(p, 'utf8');
      } catch {
        return undefined;
      }
    },
    readdir: (p) => {
      try {
        return fs.readdirSync(p);
      } catch {
        return [];
      }
    },
    exec: (cmd, args) => {
      const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 15000 });
      if (r.error || r.status !== 0) return undefined;
      return `${r.stdout ?? ''}${r.stderr ?? ''}`;
    },
    playwrightBrowsersDir: playwrightBrowsersDir(),
    // Callers that want `usedBy`/`stale` pass driverChromiumExecutables() from playwright.ts (kept
    // out of here so importing browsers.ts never loads a driver package).
    driverExecutables: [],
  };
}

// ---------------------------------------------------------------------------------------------
// Channel policy

/** Recorded next to a persistent profile's data: which browser created it. */
export interface ProfileBrowserMeta {
  channel: Channel;
  executablePath?: string;
  version?: string | null;
  recordedAt: string;
  /** created = bro created the profile with this channel; assumed = pre-#49 profile, channel inferred */
  origin: 'created' | 'assumed';
}

export const PROFILE_META_FILE = 'bro-browser.json';

export interface ProfileState {
  exists: boolean;
  meta?: ProfileBrowserMeta;
}

export function readProfileState(dir: string): ProfileState {
  if (!fs.existsSync(dir)) return { exists: false };
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(dir, PROFILE_META_FILE), 'utf8')) as ProfileBrowserMeta;
    if (meta && typeof meta.channel === 'string' && meta.channel) return { exists: true, meta };
  } catch {
    /* no record yet */
  }
  return { exists: true };
}

export function writeProfileMeta(dir: string, meta: ProfileBrowserMeta): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, PROFILE_META_FILE), JSON.stringify(meta, null, 2) + '\n');
}

export interface PreferredBrowser {
  channel: Channel;
  executablePath?: string;
  version?: string | null;
}

/** Chrome (stable), else Edge on Windows, else Playwright's Chromium. */
export function preferredBrowser(browsers: DetectedBrowser[], platform: NodeJS.Platform): PreferredBrowser {
  const pick = (channel: string) => browsers.find((b) => b.channel === channel && b.source !== 'playwright');
  const hit = pick('chrome') ?? (platform === 'win32' ? pick('msedge') : undefined);
  if (!hit) return { channel: 'chromium' };
  return {
    channel: hit.channel,
    version: hit.version,
    ...(playwrightFindsByChannel(hit.channel, hit.executablePath, platform) ? {} : { executablePath: hit.executablePath }),
  };
}

export type LaunchReason = 'env-override' | 'profile-record' | 'profile-legacy' | 'preferred' | 'configured';

export interface LaunchChoice {
  channel: Channel;
  /** set only when Playwright would not find the browser by channel (e.g. Mac ~/Applications) */
  executablePath?: string;
  version?: string | null;
  reason: LaunchReason;
  /** persistent launches: the user-data-dir to use */
  profileDir?: string;
  /** persistent launches: write this record after a successful launch (profile had none) */
  record?: ProfileBrowserMeta;
}

export interface ResolveInput {
  site: Pick<SiteConfig, 'id' | 'browser' | 'public'>;
  /** persistent = launchPersistentContext on a per-site profile; launch = fresh browser */
  mode: 'persistent' | 'launch';
  /** loadConfig().browserChannel: BRO_BROWSER_CHANNEL or the platform default (what bro used before #49) */
  configuredChannel: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  browsers: DetectedBrowser[];
  /** persistent: the site's base profile dir */
  profileDir?: string;
  /** persistent: reads a profile dir's state (injectable for tests) */
  profile?: (dir: string) => ProfileState;
  now?: string;
}

/** Locate the executable for a channel: Playwright's own lookup when it works, else the detected path. */
function locate(channel: string, browsers: DetectedBrowser[], platform: NodeJS.Platform, recordedExe?: string): PreferredBrowser {
  const installed = browsers.filter((b) => b.channel === channel && b.source !== 'playwright');
  const recorded = recordedExe ? installed.find((b) => b.executablePath === recordedExe) : undefined;
  const hit = recorded ?? installed[0];
  if (!hit) return { channel };
  return {
    channel,
    version: hit.version,
    ...(playwrightFindsByChannel(channel, hit.executablePath, platform) ? {} : { executablePath: hit.executablePath }),
  };
}

/** The one launch-channel resolver every launch path in session.ts uses. Pure. */
export function resolveLaunch(input: ResolveInput): LaunchChoice {
  const { site, env, platform, browsers } = input;
  const override = (env.BRO_BROWSER_CHANNEL ?? '').trim();
  const now = input.now ?? new Date().toISOString();

  if (input.mode === 'launch') {
    if (override) return { ...locate(override, browsers, platform), reason: 'env-override' };
    if (site.public) return { ...preferredBrowser(browsers, platform), reason: 'preferred' };
    return { ...locate(input.configuredChannel, browsers, platform), reason: 'configured' };
  }

  const base = input.profileDir;
  if (!base) throw new Error('resolveLaunch: persistent mode needs profileDir');
  const read = input.profile ?? readProfileState;
  const state = read(base);
  const recordFor = (c: PreferredBrowser, origin: ProfileBrowserMeta['origin']): ProfileBrowserMeta => ({
    channel: c.channel,
    ...(c.executablePath ? { executablePath: c.executablePath } : {}),
    version: c.version ?? null,
    recordedAt: now,
    origin,
  });

  if (!site.public) {
    // Logged-in profile: never switch the browser under a login.
    if (override) {
      const c = locate(override, browsers, platform, state.meta?.executablePath);
      return { ...c, reason: 'env-override', profileDir: base, ...(state.meta ? {} : { record: recordFor(c, state.exists ? 'assumed' : 'created') }) };
    }
    if (state.meta) {
      const c = locate(state.meta.channel, browsers, platform, state.meta.executablePath);
      return { ...c, reason: 'profile-record', profileDir: base };
    }
    if (state.exists) {
      const c = locate(input.configuredChannel, browsers, platform);
      return { ...c, reason: 'profile-legacy', profileDir: base, record: recordFor(c, 'assumed') };
    }
    const c = preferredBrowser(browsers, platform);
    return { ...c, reason: 'preferred', profileDir: base, record: recordFor(c, 'created') };
  }

  // Public persistent profile (scratch): follow the policy; keep one profile dir per channel.
  const want = override ? locate(override, browsers, platform) : preferredBrowser(browsers, platform);
  const reason: LaunchReason = override ? 'env-override' : 'preferred';
  const recordedChannel = state.meta?.channel ?? (state.exists ? input.configuredChannel : undefined);
  if (recordedChannel === undefined || recordedChannel === want.channel) {
    return { ...want, reason, profileDir: base, ...(state.meta ? {} : { record: recordFor(want, state.exists ? 'assumed' : 'created') }) };
  }
  const alt = `${base}-${want.channel}`;
  const altState = read(alt);
  return { ...want, reason, profileDir: alt, ...(altState.meta ? {} : { record: recordFor(want, altState.exists ? 'assumed' : 'created') }) };
}

/**
 * #46 compatibility: under patchright, swap the bundled `chromium` default for an installed Chrome
 * unless BRO_BROWSER_CHANNEL pins one. Superseded by `resolveLaunch`; kept for existing callers.
 */
export function effectiveChannel(
  channel: string,
  opts: { driver: 'playwright' | 'patchright'; env: NodeJS.ProcessEnv; chromeInstalled: boolean },
): string {
  if (opts.driver !== 'patchright') return channel;
  if (opts.env.BRO_BROWSER_CHANNEL) return channel;
  if (channel === 'chromium' && opts.chromeInstalled) return 'chrome';
  return channel;
}

/** `bro browser list` payload. */
export function browserList(
  opts: { activeDriver: string; driverExecutables: DetectDeps['driverExecutables'] },
  deps: Partial<DetectDeps> = {},
): Record<string, unknown> {
  const d = { ...defaultDetectDeps(), ...deps, driverExecutables: opts.driverExecutables };
  const browsers = detectBrowsers(d);
  const override = (d.env.BRO_BROWSER_CHANNEL ?? '').trim();
  return {
    platform: d.platform,
    browsers,
    driver: { active: opts.activeDriver, chromium: opts.driverExecutables },
    // what a public/scratch/search launch gets now (persistent logged-in profiles keep their record)
    publicChannel: override ? { channel: override, reason: 'env-override' } : { ...preferredBrowser(browsers, d.platform), reason: 'preferred' },
    override: override || null,
  };
}

/**
 * Browser shown for a `session list` row: what the host recorded at launch, else the profile's record
 * (rows written before #49 carry no browser field).
 */
export function sessionBrowserInfo(siteId: string, row: { browser?: Record<string, unknown> }): Record<string, unknown> | null {
  if (row.browser) return row.browser;
  try {
    const meta = readProfileState(profileDir(siteId)).meta;
    return meta ? { channel: meta.channel, version: meta.version ?? null, origin: meta.origin } : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------
// Guided Chrome install

export const CHROME_DOWNLOAD_URL = 'https://www.google.com/chrome/';
export const CHROME_MAC_DMG_URL = 'https://dl.google.com/chrome/mac/universal/stable/GGRO/googlechrome.dmg';
/** Google LLC's Apple Developer Team ID (signs Google Chrome.app). */
export const GOOGLE_TEAM_ID = 'EQHXZ8M8AV';

/** The one-line command a human with admin rights can run instead. */
export function adminInstallCommand(platform: NodeJS.Platform): string {
  if (platform === 'darwin') {
    return (
      `curl -fL -o /tmp/googlechrome.dmg ${CHROME_MAC_DMG_URL} && ` +
      'hdiutil attach -nobrowse -readonly -mountpoint /tmp/googlechrome /tmp/googlechrome.dmg && ' +
      'sudo ditto "/tmp/googlechrome/Google Chrome.app" "/Applications/Google Chrome.app" && ' +
      'hdiutil detach /tmp/googlechrome'
    );
  }
  if (platform === 'win32') return 'winget install --exact --id Google.Chrome';
  return (
    'curl -fLO https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb && ' +
    'sudo apt-get install -y ./google-chrome-stable_current_amd64.deb'
  );
}

export interface InstallPlan {
  browser: 'chrome';
  platform: NodeJS.Platform;
  /** none = already installed; install = bro can do it unprivileged; needs-human = admin needed */
  action: 'none' | 'install' | 'needs-human';
  installed?: DetectedBrowser;
  target?: string;
  downloadUrl: string;
  steps?: string[];
  command?: string;
  reason?: string;
}

export function macUserChromeApp(home: string): string {
  return path.posix.join(home, 'Applications', 'Google Chrome.app');
}

export function planChromeInstall(deps: Pick<DetectDeps, 'platform' | 'home' | 'exists'>, browsers: DetectedBrowser[]): InstallPlan {
  const installed = browsers.find((b) => b.channel === 'chrome' && b.source !== 'playwright');
  const common = { browser: 'chrome' as const, platform: deps.platform };
  if (installed) return { ...common, action: 'none', installed, downloadUrl: CHROME_DOWNLOAD_URL };
  if (deps.platform === 'darwin') {
    const target = macUserChromeApp(deps.home);
    if (deps.exists(target)) {
      return {
        ...common,
        action: 'needs-human',
        target,
        downloadUrl: CHROME_DOWNLOAD_URL,
        command: adminInstallCommand('darwin'),
        reason: `${target} exists but has no Chrome executable; bro will not overwrite it`,
      };
    }
    return {
      ...common,
      action: 'install',
      target,
      downloadUrl: CHROME_MAC_DMG_URL,
      steps: [
        `download ${CHROME_MAC_DMG_URL} to a temp dir`,
        'hdiutil attach -nobrowse -readonly -noautoopen -mountpoint <tmp>/mnt',
        'codesign --verify --deep "Google Chrome.app" on the image (its FinderInfo xattrs fail --strict)',
        `codesign -dv: TeamIdentifier must be ${GOOGLE_TEAM_ID} (Google LLC), Identifier com.google.Chrome`,
        'ditto --norsrc --noextattr --noqtn to <tmp>/stage; hdiutil detach',
        'codesign --verify --deep --strict + Team ID on the staged copy',
        `ditto --norsrc --noextattr --noqtn <stage> "${target}"`,
        `verify the installed copy (codesign --strict + Team ID, "${target}/Contents/MacOS/Google Chrome" --version); remove the temp dir`,
      ],
    };
  }
  return {
    ...common,
    action: 'needs-human',
    downloadUrl: CHROME_DOWNLOAD_URL,
    command: adminInstallCommand(deps.platform),
    reason:
      deps.platform === 'win32'
        ? 'no verified unprivileged installer path on Windows yet (the per-user ChromeSetup.exe is not signature-checked by bro)'
        : 'Linux packages install system-wide and need root',
  };
}

export function needsHumanInstall(plan: InstallPlan, why: string): BroError {
  const command = plan.command ?? adminInstallCommand(plan.platform);
  // 'needs-human' is the kind the issue specifies; errors.ts (outside this change) types the union.
  return new BroError('needs-human' as BroErrorKind, `Google Chrome needs a human to install: ${why}`, {
    needsHuman: true,
    hint: `install Chrome from ${CHROME_DOWNLOAD_URL} (or run as an admin: ${command}), then re-run \`bro browser list\``,
    detail: {
      browser: 'chrome',
      platform: plan.platform,
      downloadUrl: CHROME_DOWNLOAD_URL,
      command,
      after: 'bro re-detects on the next launch; check with `bro browser list` (or `bim bro browser list`)',
      reason: why,
    },
  });
}

export interface RunResult {
  status: number;
  output: string;
}

export interface InstallDeps extends DetectDeps {
  run(cmd: string, args: string[]): RunResult;
  download(url: string, dest: string): Promise<void>;
  tmpdir: string;
}

export function defaultInstallDeps(): InstallDeps {
  return {
    ...defaultDetectDeps(),
    run: (cmd, args) => {
      const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 300_000 });
      return { status: r.error ? -1 : (r.status ?? -1), output: `${r.stdout ?? ''}${r.stderr ?? ''}${r.error ? String(r.error) : ''}` };
    },
    download: async (url, dest) => {
      const res = await fetch(url, { redirect: 'follow' });
      if (!res.ok || !res.body) throw new Error(`download failed: HTTP ${res.status}`);
      await pipeline(Readable.fromWeb(res.body as never), fs.createWriteStream(dest));
    },
    tmpdir: os.tmpdir(),
  };
}

export interface InstallResult {
  status: 'already-installed' | 'installed' | 'would-install' | 'needs-human';
  plan: InstallPlan;
  browser?: DetectedBrowser;
}

/** Parse `codesign -dv` output for the signing team and bundle id. */
export function parseCodesign(output: string): { teamId?: string; identifier?: string } {
  return {
    teamId: /^TeamIdentifier=(\S+)/m.exec(output)?.[1],
    identifier: /^Identifier=(\S+)/m.exec(output)?.[1],
  };
}

/**
 * Google's DMG is an HFS image whose bundle files carry (empty) com.apple.FinderInfo xattrs, which
 * `codesign --strict` rejects as "detritus" while the signature itself is fine. So the mounted copy
 * gets a full deep verify without --strict, and the xattr-free staged copy gets the strict one.
 */
function verifyGoogleSignature(app: string, deps: InstallDeps, strict: boolean): string | null {
  const v = deps.run('codesign', ['--verify', '--deep', ...(strict ? ['--strict'] : []), app]);
  if (v.status !== 0) return `codesign --verify${strict ? ' --strict' : ''} failed for ${app}: ${v.output.trim().slice(0, 200)}`;
  const d = deps.run('codesign', ['-dv', '--verbose=2', app]);
  const sig = parseCodesign(d.output);
  if (sig.teamId !== GOOGLE_TEAM_ID) return `unexpected signing team ${sig.teamId ?? '(none)'} (want ${GOOGLE_TEAM_ID})`;
  if (sig.identifier !== 'com.google.Chrome') return `unexpected bundle identifier ${sig.identifier ?? '(none)'}`;
  return null;
}

/** ditto without resource forks, xattrs or quarantine (bundle signatures live in the files themselves). */
const DITTO_FLAGS = ['--norsrc', '--noextattr', '--noqtn'];

/**
 * `bro browser install chrome [--check]`. --check returns the plan only. Otherwise: already
 * installed -> no-op; Mac -> unprivileged DMG install into ~/Applications with signature checks;
 * anything that can't be done safely -> throws the needs-human envelope. Never sudo, never a prompt.
 */
export async function installChrome(opts: { check?: boolean } = {}, deps: InstallDeps = defaultInstallDeps()): Promise<InstallResult> {
  const plan = planChromeInstall(deps, detectBrowsers(deps));
  if (plan.action === 'none') return { status: 'already-installed', plan, browser: plan.installed };
  if (opts.check) return { status: plan.action === 'install' ? 'would-install' : 'needs-human', plan };
  if (plan.action === 'needs-human') throw needsHumanInstall(plan, plan.reason ?? 'admin rights needed');

  const target = plan.target!;
  const tmp = fs.mkdtempSync(path.join(deps.tmpdir, 'bro-chrome-'));
  const dmg = path.join(tmp, 'googlechrome.dmg');
  const mnt = path.join(tmp, 'mnt');
  const staged = path.join(tmp, 'stage', 'Google Chrome.app');
  let attached = false;
  let copied = false;
  const fail = (why: string): never => {
    throw needsHumanInstall(plan, why);
  };
  const detach = () => {
    const det = deps.run('hdiutil', ['detach', mnt]);
    if (det.status !== 0) deps.run('hdiutil', ['detach', mnt, '-force']);
    attached = false;
  };
  try {
    try {
      await deps.download(CHROME_MAC_DMG_URL, dmg);
    } catch (e) {
      fail(`download failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    const a = deps.run('hdiutil', ['attach', '-nobrowse', '-readonly', '-noautoopen', '-mountpoint', mnt, dmg]);
    if (a.status !== 0) fail(`hdiutil attach failed: ${a.output.trim().slice(0, 200)}`);
    attached = true;
    const app = path.join(mnt, 'Google Chrome.app');
    if (!deps.exists(app)) fail('the disk image has no Google Chrome.app');
    const bad = verifyGoogleSignature(app, deps, false);
    if (bad) fail(bad);
    fs.mkdirSync(path.dirname(staged), { recursive: true });
    const st = deps.run('ditto', [...DITTO_FLAGS, app, staged]);
    if (st.status !== 0) fail(`ditto (stage) failed: ${st.output.trim().slice(0, 200)}`);
    detach();
    const badStaged = verifyGoogleSignature(staged, deps, true);
    if (badStaged) fail(`staged copy failed verification: ${badStaged}`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    copied = true;
    const c = deps.run('ditto', [...DITTO_FLAGS, staged, target]);
    if (c.status !== 0) fail(`ditto failed: ${c.output.trim().slice(0, 200)}`);
    const bad2 = verifyGoogleSignature(target, deps, true);
    if (bad2) fail(`installed copy failed verification: ${bad2}`);
    const exe = path.posix.join(target, 'Contents', 'MacOS', 'Google Chrome');
    const ver = deps.run(exe, ['--version']);
    if (ver.status !== 0 || !/Google Chrome \d+\./.test(ver.output)) fail(`"${exe} --version" did not report Google Chrome: ${ver.output.trim().slice(0, 200)}`);
    copied = false; // keep it
    const browser = detectBrowsers(deps).find((b) => b.channel === 'chrome' && b.executablePath === exe);
    if (!browser) fail('installed, but detection does not see it');
    return { status: 'installed', plan, browser };
  } finally {
    if (attached) detach();
    // a copy bro made that failed verification is removed (the target did not exist before: see plan)
    if (copied) fs.rmSync(target, { recursive: true, force: true });
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
