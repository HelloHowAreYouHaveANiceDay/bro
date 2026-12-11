import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { isSea } from 'node:sea';
import { runtimeDir, isInsideDir } from './paths.ts';

/**
 * Which automation driver package bro loads. `playwright` (default) or `patchright` -- an Apache-2.0
 * drop-in fork of Playwright that drives Chromium without `Runtime.enable` (the CDP leak bot-detectors
 * look for), adds `--disable-blink-features=AutomationControlled` itself and drops `--enable-automation`.
 * Opt in with BRO_DRIVER=patchright. Anything else unset/empty/`playwright` keeps today's behavior.
 */
export type DriverName = 'playwright' | 'patchright';

export function activeDriver(env: NodeJS.ProcessEnv = process.env): DriverName {
  const raw = (env.BRO_DRIVER ?? '').trim().toLowerCase();
  if (raw === '' || raw === 'playwright') return 'playwright';
  if (raw === 'patchright') return 'patchright';
  throw new Error(`BRO_DRIVER must be "playwright" or "patchright" (got "${env.BRO_DRIVER}")`);
}

/**
 * Load the playwright package through CJS require, so in the standalone SEA it is subject to the
 * `_resolveFilename` pin installed by sea-entry.ts (which forces resolution from the managed runtime
 * dir, never a checkout that happens to sit at the SEA's build-time path). In dev/tsx this resolves
 * from the checkout's node_modules as usual. Use this instead of `import('playwright')` anywhere the
 * package is loaded lazily (e.g. `doctor`), so ESM dynamic-import resolution — which ignores the pin —
 * is never used for playwright.
 *
 * The require base differs by mode: inside the SEA, `import.meta.url` is undefined, so use the exe
 * path (the pin makes the base irrelevant anyway); in dev/tsx, use this module's own URL so the
 * checkout's node_modules resolves.
 *
 * With BRO_DRIVER=patchright the `patchright` package is loaded instead (same API surface).
 */
export function loadPlaywright(): typeof import('playwright') {
  return loadDriverPackage(activeDriver());
}

/** Load a specific driver package (same resolution rules as loadPlaywright). */
export function loadDriverPackage(driver: DriverName): typeof import('playwright') {
  if (driver === 'patchright') return loadPatchright();
  const base = seaMode() ? process.execPath : fileURLToPath(import.meta.url);
  return createRequire(base)('playwright') as typeof import('playwright');
}

/**
 * Where `require('patchright')` is tried, in order: the managed runtime dir first (same place the SEA
 * finds playwright), then -- outside the SEA only -- the checkout's node_modules. The SEA never falls
 * back to a checkout, matching the playwright pin in sea-entry.ts.
 */
export function patchrightRequireBases(sea: boolean, rtDir: string, moduleFile: string | undefined): string[] {
  const bases = [path.join(rtDir, 'package.json')];
  if (!sea && moduleFile) bases.push(moduleFile);
  return bases;
}

function loadPatchright(): typeof import('playwright') {
  const sea = seaMode();
  const rt = runtimeDir();
  const moduleFile = sea ? undefined : fileURLToPath(import.meta.url);
  const tried: string[] = [];
  for (const base of patchrightRequireBases(sea, rt, moduleFile)) {
    const req = createRequire(base);
    let resolved: string;
    try {
      resolved = req.resolve('patchright');
    } catch {
      tried.push(path.dirname(base));
      continue;
    }
    // A runtime-dir base still walks UP (e.g. ~/node_modules); only accept a hit inside the runtime dir.
    // (require.resolve returns a realpath, so compare against the runtime dir's realpath too.)
    if (base.startsWith(rt) && !isInsideDir(resolved, rt) && !isInsideDir(resolved, realpathOr(rt))) {
      tried.push(path.dirname(base));
      continue;
    }
    return req(resolved) as typeof import('playwright');
  }
  throw Object.assign(
    new Error(
      `BRO_DRIVER=patchright but the patchright package was not found (looked in: ${tried.join(', ')}). ` +
        `Install it with: npm i --prefix "${rt}" patchright`,
    ),
    { code: 'MODULE_NOT_FOUND' },
  );
}

/**
 * Extra Chromium args bro adds to hide automation. Patchright already adds
 * `--disable-blink-features=AutomationControlled` (and removes `--enable-automation`) in its default
 * args, so bro adds nothing on top of it.
 */
export function automationArgs(driver: DriverName): string[] {
  return driver === 'patchright' ? [] : ['--disable-blink-features=AutomationControlled'];
}

/**
 * Whether bro injects its JS `navigator.webdriver` override init script. Not under patchright: the
 * launch flag already yields a native `false`, and a redefined getter can itself read as tampering
 * (and patchright implements init scripts via request routing).
 */
export function wantsWebdriverOverride(driver: DriverName): boolean {
  return driver === 'playwright';
}

// Chrome detection + the #46 channel helper now live in browsers.ts (one resolver for every launch
// path); re-exported here so existing callers/tests keep working.
export { chromeInstallPaths, chromeInstalled, effectiveChannel } from './browsers.ts';

/**
 * The chromium executable each installed driver package would launch for channel 'chromium'
 * (for `bro browser list`: which ms-playwright build is in use, which are stale). Never launches.
 */
export function driverChromiumExecutables(): Array<{ driver: DriverName; executablePath: string }> {
  const out: Array<{ driver: DriverName; executablePath: string }> = [];
  for (const driver of ['playwright', 'patchright'] as const) {
    try {
      out.push({ driver, executablePath: loadDriverPackage(driver).chromium.executablePath() });
    } catch {
      /* package not installed */
    }
  }
  return out;
}

function realpathOr(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

function seaMode(): boolean {
  try {
    return isSea();
  } catch {
    return false;
  }
}
