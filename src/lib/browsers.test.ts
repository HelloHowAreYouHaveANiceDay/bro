import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CHROME_MAC_DMG_URL, GOOGLE_TEAM_ID, PROFILE_META_FILE, adminInstallCommand, browserList, detectBrowsers, detectInstalledBrowsers,
  installChrome, parseCodesign, planChromeInstall, preferredBrowser, readProfileState, resolveLaunch, writeProfileMeta,
  type DetectDeps, type DetectedBrowser, type InstallDeps, type ProfileState, type RunResult,
} from './browsers.ts';
import { BroError } from './errors.ts';
import { describeDoc, dispatch, remediationFor } from '../driver.ts';
import { parseCliVerb } from './verbs.ts';

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'browsers');
const PLIST = fs.readFileSync(path.join(FIX, 'Info.plist'), 'utf8');
const CODESIGN_GOOGLE = fs.readFileSync(path.join(FIX, 'codesign-google.txt'), 'utf8');
const CODESIGN_OTHER = fs.readFileSync(path.join(FIX, 'codesign-other.txt'), 'utf8');

/** In-memory machine: files (with optional text) and directory listings. */
function fakeFs(platform: NodeJS.Platform, files: Record<string, string>, extra: Partial<DetectDeps> = {}): DetectDeps {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const dirs = new Map<string, Set<string>>();
  for (const f of Object.keys(files)) {
    let child = f;
    let parent = p.dirname(f);
    while (parent !== child) {
      if (!dirs.has(parent)) dirs.set(parent, new Set());
      dirs.get(parent)!.add(p.basename(child));
      child = parent;
      parent = p.dirname(parent);
    }
  }
  return {
    platform,
    env: {},
    home: '/Users/x',
    exists: (f) => f in files || dirs.has(f),
    readFile: (f) => files[f],
    readdir: (d) => [...(dirs.get(d) ?? [])],
    exec: () => undefined,
    playwrightBrowsersDir: platform === 'win32' ? 'C:\\Users\\x\\AppData\\Local\\ms-playwright' : '/Users/x/Library/Caches/ms-playwright',
    driverExecutables: [],
    ...extra,
  };
}

const MAC_SYS_CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const MAC_USER_CHROME = '/Users/x/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const CFT = (rev: number) =>
  `/Users/x/Library/Caches/ms-playwright/chromium-${rev}/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`;
const plistFor = (exe: string) => path.posix.join(path.posix.dirname(path.posix.dirname(exe)), 'Info.plist');

describe('detectBrowsers (injected fs/exec, no real browsers)', () => {
  it('Mac: /Applications + ~/Applications Chrome, Edge, Info.plist versions, cached Chromium builds with usedBy/stale', () => {
    const deps = fakeFs('darwin', {
      [MAC_USER_CHROME]: '',
      [plistFor(MAC_USER_CHROME)]: PLIST,
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge': '',
      [CFT(1228)]: '',
      [plistFor(CFT(1228))]: PLIST.replace('150.0.7871.42', '149.0.7827.55'),
      [CFT(1208)]: '',
      '/Users/x/Library/Caches/ms-playwright/chromium_headless_shell-1228/chrome-headless-shell-mac-arm64/chrome-headless-shell': '',
    }, { driverExecutables: [{ driver: 'playwright', executablePath: CFT(1228) }] });
    const found = detectBrowsers(deps);
    expect(found.map((b) => [b.channel, b.source, b.version])).toEqual([
      ['chrome', 'user', '150.0.7871.42'],
      ['msedge', 'system', null],
      ['chromium', 'playwright', '149.0.7827.55'],
      ['chromium', 'playwright', null],
    ]);
    expect(found[0]!.executablePath).toBe(MAC_USER_CHROME);
    expect(found[2]).toMatchObject({ revision: 1228, usedBy: ['playwright'], stale: false });
    expect(found[3]).toMatchObject({ revision: 1208, usedBy: [], stale: true });
  });

  it('Mac: a binary Info.plist falls back to plutil', () => {
    const calls: string[][] = [];
    const deps = fakeFs('darwin', { [MAC_SYS_CHROME]: '', [plistFor(MAC_SYS_CHROME)]: 'bplist00...' }, {
      exec: (cmd, args) => (calls.push([cmd, ...args]), '151.0.1.2\n'),
    });
    expect(detectInstalledBrowsers(deps)[0]).toMatchObject({ channel: 'chrome', source: 'system', version: '151.0.1.2' });
    expect(calls[0]![0]).toBe('/usr/bin/plutil');
  });

  it('Windows: Program Files + LocalAppData Chrome/Edge, version from the sibling version folder', () => {
    const env = { PROGRAMFILES: 'C:\\Program Files', 'PROGRAMFILES(X86)': 'C:\\Program Files (x86)', LOCALAPPDATA: 'C:\\Users\\x\\AppData\\Local' };
    const deps = fakeFs('win32', {
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe': '',
      'C:\\Program Files\\Google\\Chrome\\Application\\149.0.7827.55\\chrome.dll': '',
      'C:\\Program Files\\Google\\Chrome\\Application\\150.0.7871.42\\chrome.dll': '',
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe': '',
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\150.0.3000.1\\msedge.dll': '',
      'C:\\Users\\x\\AppData\\Local\\Google\\Chrome SxS\\Application\\chrome.exe': '',
      'C:\\Users\\x\\AppData\\Local\\ms-playwright\\chromium-1228\\chrome-win64\\chrome.exe': '',
    }, { env });
    const found = detectBrowsers(deps);
    expect(found.map((b) => [b.channel, b.source, b.version])).toEqual([
      ['chrome', 'system', '150.0.7871.42'],
      ['chrome-canary', 'user', null],
      ['msedge', 'system', '150.0.3000.1'],
      ['chromium', 'playwright', null],
    ]);
  });

  it('Linux: /opt first, PATH only when /opt has nothing; version from --version', () => {
    const deps = fakeFs('linux', { '/opt/google/chrome/chrome': '', '/usr/bin/google-chrome': '', '/usr/local/bin/microsoft-edge': '' }, {
      env: { PATH: '/usr/local/bin:/usr/bin' },
      exec: (cmd) => (cmd.includes('chrome') ? 'Google Chrome 150.0.7871.42 \n' : 'Microsoft Edge 150.0.3000.1'),
    });
    expect(detectInstalledBrowsers(deps).map((b) => [b.channel, b.executablePath, b.version])).toEqual([
      ['chrome', '/opt/google/chrome/chrome', '150.0.7871.42'],
      ['msedge', '/usr/local/bin/microsoft-edge', '150.0.3000.1'],
    ]);
  });

  it('browserList reports what public launches use and the override', () => {
    const deps = fakeFs('darwin', { [MAC_USER_CHROME]: '' });
    expect(browserList({ activeDriver: 'patchright', driverExecutables: [] }, deps)).toMatchObject({
      platform: 'darwin', override: null,
      publicChannel: { channel: 'chrome', executablePath: MAC_USER_CHROME, reason: 'preferred' },
    });
    expect(browserList({ activeDriver: 'playwright', driverExecutables: [] }, { ...deps, env: { BRO_BROWSER_CHANNEL: 'chromium' } })).toMatchObject({
      override: 'chromium', publicChannel: { channel: 'chromium', reason: 'env-override' },
    });
  });
});

const chrome = (exe: string, source: DetectedBrowser['source'] = 'system'): DetectedBrowser => ({ name: 'Google Chrome', channel: 'chrome', executablePath: exe, version: '150.0.7871.42', source });
const edge = (exe: string): DetectedBrowser => ({ name: 'Microsoft Edge', channel: 'msedge', executablePath: exe, version: '150.0.3000.1', source: 'system' });
const cft: DetectedBrowser = { name: 'Chromium (Playwright r1228)', channel: 'chromium', executablePath: CFT(1228), version: '149', source: 'playwright' };

describe('preferredBrowser / resolveLaunch (the one channel policy)', () => {
  const NOW = '2026-12-11T00:00:00.000Z';
  const states = (m: Record<string, ProfileState>) => (dir: string) => m[dir] ?? { exists: false };
  const base = { env: {}, now: NOW, configuredChannel: 'chromium' };

  it('prefers Chrome, then Edge on Windows only, then Chromium; ~/Applications Chrome needs executablePath', () => {
    expect(preferredBrowser([chrome(MAC_SYS_CHROME), cft], 'darwin')).toEqual({ channel: 'chrome', version: '150.0.7871.42' });
    expect(preferredBrowser([chrome(MAC_USER_CHROME, 'user')], 'darwin')).toEqual({ channel: 'chrome', version: '150.0.7871.42', executablePath: MAC_USER_CHROME });
    expect(preferredBrowser([edge('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'), cft], 'darwin')).toEqual({ channel: 'chromium' });
    expect(preferredBrowser([edge('C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe')], 'win32')).toEqual({ channel: 'msedge', version: '150.0.3000.1' });
    expect(preferredBrowser([chrome('C:\\Users\\x\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe', 'user')], 'win32')).toEqual({ channel: 'chrome', version: '150.0.7871.42' });
    expect(preferredBrowser([cft], 'linux')).toEqual({ channel: 'chromium' });
  });

  it('launch mode: public -> preferred; authed (auth.json) -> configured; BRO_BROWSER_CHANNEL wins', () => {
    const browsers = [chrome(MAC_USER_CHROME, 'user')];
    const r = (site: { public?: boolean }, env = {}) =>
      resolveLaunch({ ...base, env, site: { id: 's', ...site }, mode: 'launch', platform: 'darwin', browsers });
    expect(r({ public: true })).toMatchObject({ channel: 'chrome', executablePath: MAC_USER_CHROME, reason: 'preferred' });
    expect(r({})).toEqual({ channel: 'chromium', reason: 'configured' });
    expect(r({ public: true }, { BRO_BROWSER_CHANNEL: 'msedge' })).toEqual({ channel: 'msedge', reason: 'env-override' });
    expect(r({}, { BRO_BROWSER_CHANNEL: 'chrome' })).toMatchObject({ channel: 'chrome', executablePath: MAC_USER_CHROME, reason: 'env-override' });
  });

  it('logged-in persistent: record wins; legacy profile keeps the configured channel (assumed record); new profile gets the preferred browser', () => {
    const browsers = [chrome(MAC_SYS_CHROME)];
    const r = (state: ProfileState, configuredChannel = 'chromium', platform: NodeJS.Platform = 'darwin') =>
      resolveLaunch({ ...base, configuredChannel, site: { id: 'gsc', browser: 'persistent' }, mode: 'persistent', platform, browsers, profileDir: '/p/gsc', profile: states({ '/p/gsc': state }) });
    expect(r({ exists: true, meta: { channel: 'msedge', recordedAt: NOW, origin: 'created' } })).toEqual({ channel: 'msedge', reason: 'profile-record', profileDir: '/p/gsc' });
    expect(r({ exists: true })).toEqual({
      channel: 'chromium', reason: 'profile-legacy', profileDir: '/p/gsc',
      record: { channel: 'chromium', version: null, recordedAt: NOW, origin: 'assumed' },
    });
    // Windows legacy default is msedge (config.ts), and it stays msedge even with Chrome installed
    expect(r({ exists: true }, 'msedge', 'win32')).toMatchObject({ channel: 'msedge', reason: 'profile-legacy' });
    expect(r({ exists: false })).toEqual({
      channel: 'chrome', version: '150.0.7871.42', reason: 'preferred', profileDir: '/p/gsc',
      record: { channel: 'chrome', version: '150.0.7871.42', recordedAt: NOW, origin: 'created' },
    });
  });

  it('logged-in persistent: a recorded ~/Applications Chrome relaunches by its recorded executablePath', () => {
    const meta = { channel: 'chrome', executablePath: MAC_USER_CHROME, recordedAt: NOW, origin: 'created' as const };
    const out = resolveLaunch({ ...base, site: { id: 'x', browser: 'persistent' }, mode: 'persistent', platform: 'darwin',
      browsers: [chrome(MAC_SYS_CHROME), chrome(MAC_USER_CHROME, 'user')], profileDir: '/p/x', profile: states({ '/p/x': { exists: true, meta } }) });
    expect(out).toMatchObject({ channel: 'chrome', executablePath: MAC_USER_CHROME, reason: 'profile-record' });
    expect(out.record).toBeUndefined();
  });

  it('logged-in persistent + BRO_BROWSER_CHANNEL: override wins, record only if none exists', () => {
    const r = (state: ProfileState) => resolveLaunch({ ...base, env: { BRO_BROWSER_CHANNEL: 'chromium' }, site: { id: 'x', browser: 'persistent' }, mode: 'persistent',
      platform: 'darwin', browsers: [chrome(MAC_SYS_CHROME)], profileDir: '/p/x', profile: states({ '/p/x': state }) });
    expect(r({ exists: true, meta: { channel: 'chrome', recordedAt: NOW, origin: 'created' } })).toEqual({ channel: 'chromium', reason: 'env-override', profileDir: '/p/x' });
    expect(r({ exists: true }).record).toMatchObject({ channel: 'chromium', origin: 'assumed' });
  });

  it('public persistent (scratch): same-channel profile reused; a different-channel profile is left alone for <dir>-<channel>', () => {
    const r = (m: Record<string, ProfileState>, env = {}) =>
      resolveLaunch({ ...base, env, site: { id: 'scratch', browser: 'persistent', public: true }, mode: 'persistent', platform: 'darwin',
        browsers: [chrome(MAC_USER_CHROME, 'user')], profileDir: '/p/scratch', profile: states(m) });
    expect(r({})).toMatchObject({ channel: 'chrome', profileDir: '/p/scratch', record: { channel: 'chrome', executablePath: MAC_USER_CHROME, origin: 'created' } });
    expect(r({ '/p/scratch': { exists: true } })).toMatchObject({ channel: 'chrome', executablePath: MAC_USER_CHROME, profileDir: '/p/scratch-chrome', record: { origin: 'created' } });
    const rec = { exists: true, meta: { channel: 'chrome', recordedAt: NOW, origin: 'created' as const } };
    expect(r({ '/p/scratch': { exists: true }, '/p/scratch-chrome': rec })).toMatchObject({ profileDir: '/p/scratch-chrome' });
    expect(r({ '/p/scratch': { exists: true }, '/p/scratch-chrome': rec }).record).toBeUndefined();
    expect(r({ '/p/scratch': rec })).toMatchObject({ channel: 'chrome', profileDir: '/p/scratch' });
    // isolated runs pin chromium: back to the old chromium profile, untouched
    expect(r({ '/p/scratch': { exists: true } }, { BRO_BROWSER_CHANNEL: 'chromium' })).toMatchObject({ channel: 'chromium', profileDir: '/p/scratch', reason: 'env-override' });
  });

  it('profile records round-trip on disk', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro-prof-'));
    try {
      expect(readProfileState(path.join(dir, 'missing'))).toEqual({ exists: false });
      expect(readProfileState(dir)).toEqual({ exists: true });
      writeProfileMeta(dir, { channel: 'chrome', version: '150', recordedAt: 'x', origin: 'created' });
      expect(fs.existsSync(path.join(dir, PROFILE_META_FILE))).toBe(true);
      expect(readProfileState(dir)).toEqual({ exists: true, meta: { channel: 'chrome', version: '150', recordedAt: 'x', origin: 'created' } });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// The Mac install flow runs real temp-dir fs ops with POSIX target paths (macUserChromeApp). It only
// ever executes on darwin; on Windows the mixed C:\ + POSIX paths make the fake runner's path
// matching meaningless, so those flow tests are skipped there (planning/parse tests still run).
const NOT_MAC_FS = process.platform === 'win32';

describe('Chrome install decision + Mac flow (fake runner, no network)', () => {
  const tmps: string[] = [];
  afterEach(() => {
    for (const t of tmps.splice(0)) fs.rmSync(t, { recursive: true, force: true });
  });

  function macInstall(over: { codesign?: string; verifyStatus?: number; attachStatus?: number; versionOut?: string; download?: () => Promise<void> } = {}) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bro-home-'));
    const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro-tmp-'));
    tmps.push(home, tmpdir);
    const target = path.posix.join(home, 'Applications', 'Google Chrome.app');
    const exe = path.posix.join(target, 'Contents', 'MacOS', 'Google Chrome');
    const installed = new Set<string>();
    const calls: string[][] = [];
    const deps: InstallDeps = {
      ...fakeFs('darwin', {}, { home }),
      exists: (p) => installed.has(p) || p.endsWith(path.join('mnt', 'Google Chrome.app')),
      readFile: (p) => (p === path.posix.join(target, 'Contents', 'Info.plist') ? PLIST : undefined),
      tmpdir,
      download: over.download ?? (async (url, dest) => {
        calls.push(['download', url]);
        fs.writeFileSync(dest, 'dmg');
      }),
      run: (cmd, args): RunResult => {
        calls.push([cmd, ...args]);
        if (cmd === 'hdiutil' && args[0] === 'attach') return { status: over.attachStatus ?? 0, output: '' };
        if (cmd === 'codesign' && args[0] === '--verify') return { status: over.verifyStatus ?? 0, output: '' };
        if (cmd === 'codesign') return { status: 0, output: over.codesign ?? CODESIGN_GOOGLE };
        if (cmd === 'ditto') {
          if (args[args.length - 1] === target) installed.add(exe);
          return { status: 0, output: '' };
        }
        if (cmd === exe) return { status: 0, output: over.versionOut ?? 'Google Chrome 150.0.7871.42 \n' };
        return { status: 0, output: '' };
      },
    };
    return { deps, calls, target, exe, tmpdir };
  }

  it('plans: none when installed, unprivileged install on Mac, needs-human on Windows/Linux', () => {
    const mac = fakeFs('darwin', {});
    expect(planChromeInstall(mac, [chrome(MAC_SYS_CHROME)])).toMatchObject({ action: 'none' });
    expect(planChromeInstall(mac, [cft])).toMatchObject({ action: 'install', target: '/Users/x/Applications/Google Chrome.app', downloadUrl: CHROME_MAC_DMG_URL });
    expect(planChromeInstall(fakeFs('darwin', { '/Users/x/Applications/Google Chrome.app/x': '' }), [])).toMatchObject({ action: 'needs-human' });
    expect(planChromeInstall(fakeFs('win32', {}), [])).toMatchObject({ action: 'needs-human', command: 'winget install --exact --id Google.Chrome' });
    expect(planChromeInstall(fakeFs('linux', {}), [])).toMatchObject({ action: 'needs-human', command: adminInstallCommand('linux') });
    expect(adminInstallCommand('darwin')).toContain('sudo ditto');
  });

  it('--check changes nothing', async () => {
    const { deps, calls } = macInstall();
    await expect(installChrome({ check: true }, deps)).resolves.toMatchObject({ status: 'would-install', plan: { action: 'install' } });
    expect(calls).toEqual([]);
    await expect(installChrome({ check: true }, { ...deps, platform: 'win32' })).resolves.toMatchObject({ status: 'needs-human' });
  });

  it.skipIf(NOT_MAC_FS)('Mac: download -> attach -> verify Google signature -> ditto -> detach -> verify copy + --version; temp dir removed', async () => {
    const { deps, calls, target, exe, tmpdir } = macInstall();
    const r = await installChrome({}, deps);
    expect(r).toMatchObject({ status: 'installed', browser: { channel: 'chrome', executablePath: exe, version: '150.0.7871.42', source: 'user' } });
    expect(calls.map((c) => c.slice(0, 2).join(' '))).toEqual([
      `download ${CHROME_MAC_DMG_URL}`, 'hdiutil attach', 'codesign --verify', 'codesign -dv', 'ditto --norsrc',
      'hdiutil detach', 'codesign --verify', 'codesign -dv', 'ditto --norsrc', 'codesign --verify', 'codesign -dv', `${exe} --version`,
    ]);
    expect(calls[1]).toEqual(expect.arrayContaining(['-nobrowse', '-readonly']));
    // the image is verified without --strict (FinderInfo xattrs), the staged + installed copies with it
    expect(calls[2]).not.toContain('--strict');
    expect(calls[6]).toContain('--strict');
    expect(calls[9]).toContain('--strict');
    expect(calls[4]).toEqual(expect.arrayContaining(['--noextattr', '--noqtn']));
    expect(calls[8]![calls[8]!.length - 1]).toBe(target);
    expect(fs.readdirSync(tmpdir)).toEqual([]);
    expect(calls.flat().join(' ')).not.toMatch(/sudo/);
  });

  it.skipIf(NOT_MAC_FS)('Mac: a non-Google signature never gets copied and returns needs-human with link + admin command', async () => {
    const { deps, calls, tmpdir } = macInstall({ codesign: CODESIGN_OTHER });
    const err = await installChrome({}, deps).catch((e) => e);
    expect(err).toBeInstanceOf(BroError);
    expect(err.toEnvelope()).toMatchObject({
      kind: 'needs-human', needsHuman: true,
      detail: { downloadUrl: 'https://www.google.com/chrome/', command: adminInstallCommand('darwin'), reason: expect.stringContaining('ABCDE12345') },
    });
    expect(calls.some((c) => c[0] === 'ditto')).toBe(false);
    expect(calls.some((c) => c[0] === 'hdiutil' && c[1] === 'detach')).toBe(true); // still detached
    expect(fs.readdirSync(tmpdir)).toEqual([]);
  });

  it.skipIf(NOT_MAC_FS)('Mac: download / attach / verify failures all end in needs-human', async () => {
    for (const over of [
      { download: async () => { throw new Error('offline'); } },
      { attachStatus: 1 },
      { verifyStatus: 1 },
      { versionOut: 'garbage' },
    ]) {
      const { deps } = macInstall(over);
      await expect(installChrome({}, deps)).rejects.toMatchObject({ kind: 'needs-human', needsHuman: true });
    }
  });

  it('parseCodesign reads the team id + identifier', () => {
    expect(parseCodesign(CODESIGN_GOOGLE)).toEqual({ teamId: GOOGLE_TEAM_ID, identifier: 'com.google.Chrome' });
    expect(parseCodesign('nothing')).toEqual({ teamId: undefined, identifier: undefined });
  });
});

type Arg = { name: string; type: string; positional?: boolean };
type Row = { name: string; args?: Arg[]; is_alias?: boolean; effect?: string; supports_dry_run?: boolean };

/** bim-cli's methodFromArgs (the #37 lesson), as in driverSearch.test.ts. */
function route(verbs: Row[], argv: string[]): { method: string; params: Record<string, unknown> } {
  const byName = new Map(verbs.map((v) => [v.name, v]));
  const [a, b] = argv;
  const one = byName.get(a ?? '');
  const useTwo = b !== undefined && byName.has(`${a} ${b}`) && !one?.args?.some((x) => x.positional);
  const name = useTwo ? `${a} ${b}` : a!;
  const row = byName.get(name)!;
  const rest = argv.slice(useTwo ? 2 : 1);
  const params: Record<string, unknown> = {};
  const positional = (row.args ?? []).filter((x) => x.positional);
  let p = 0;
  for (let i = 0; i < rest.length; i++) {
    const t = rest[i]!;
    if (t.startsWith('--')) {
      const key = t.slice(2);
      const def = row.args?.find((x) => x.name === key);
      if (def?.type === 'bool') params[key] = true;
      else params[key] = rest[++i];
    } else if (p < positional.length) params[positional[p++]!.name] = t;
  }
  return { method: name.replaceAll(' ', '.'), params };
}

describe('browser verbs through the dispatcher + CLI', () => {
  const verbs = describeDoc().verbs as Row[];

  it('described once each: list read, install mutate with --check dry run; nothing named `browser` alone', () => {
    expect(verbs.find((v) => v.name === 'browser list')).toMatchObject({ effect: 'read', args: [] });
    expect(verbs.find((v) => v.name === 'browser install')).toMatchObject({ effect: 'mutate', supports_dry_run: true });
    expect(verbs.some((v) => v.name === 'browser')).toBe(false);
  });

  it('`bim bro browser list` / `bim bro browser install chrome --check` route to the two-word verbs', () => {
    expect(route(verbs, ['browser', 'list'])).toEqual({ method: 'browser.list', params: {} });
    expect(route(verbs, ['browser', 'install', 'chrome', '--check'])).toEqual({ method: 'browser.install', params: { browser: 'chrome', check: true } });
    expect(route(verbs, ['session', 'list']).method).toBe('session.list');
  });

  it('dispatch: unknown browser is bad-args; CLI parses the two-word verbs', async () => {
    await expect(dispatch('browser.install', {})).rejects.toMatchObject({ kind: 'bad-args' });
    await expect(dispatch('browser.install', { browser: 'firefox' })).rejects.toMatchObject({ kind: 'bad-args', detail: { available: ['chrome'] } });
    expect(parseCliVerb(['browser', 'list'])).toEqual({ verb: 'browser.list', rest: [], dryRun: false });
    expect(parseCliVerb(['browser', 'install', 'chrome'])).toEqual({ verb: 'browser.install', rest: ['chrome'], dryRun: false });
  });

  it('needs-human remediation points at the admin command', () => {
    expect(remediationFor('needs-human', 'browser.install', {}, { needsHuman: true, detail: { command: 'winget install --exact --id Google.Chrome' } })).toEqual({
      remediation: { verb: 'winget install --exact --id Google.Chrome', interactive: true },
    });
  });
});
