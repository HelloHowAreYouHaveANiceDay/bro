// Bot-detection self-test for a LIVE bro browser.
//
// Opens https://bot-detector.rebrowser.net/ in a NEW tab of an already-running browser (by CDP port or
// by bro site id), waits for the detector's checks to settle, reads its results JSON and closes the tab.
// It never touches the human's other tabs.
//
//   node scripts/selftest-detection.mjs --site scratch [--wait 10000]
//   node scripts/selftest-detection.mjs --port 9333 [--host 127.0.0.1]
//
// Output (stdout, ASCII JSON): { ok, result: { url, endpoint, checks: [{ type, status, rating, note }],
// failing: [type...], summary: { pass, warn, fail, neutral } } } or { ok: false, error }.
// Exit code 0 when the run completed (even if checks fail), 1 when the self-test itself could not run.
//
// What it measures: the page is opened through the browser's /json/new endpoint, so the tab is driven
// by whatever automation is already attached (the bro session host: playwright, or patchright with
// BRO_DRIVER=patchright). This script itself never calls Runtime.enable: it reads the results from an
// isolated world (Page.createIsolatedWorld + Runtime.evaluate with a contextId), so it does not trip
// runtimeEnableLeak / mainWorldExecution on its own.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const DETECTOR_URL = 'https://bot-detector.rebrowser.net/';

/** rebrowser ratings: -1 green, 0 neutral/not triggered, 0.5 yellow, 1 red. */
export function statusOf(rating) {
  if (rating === -1) return 'pass';
  if (rating === 1) return 'fail';
  if (typeof rating === 'number' && rating > 0) return 'warn';
  return 'neutral';
}

function plain(html) {
  return String(html ?? '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/[^\x20-\x7e]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Turn the detector's `detections` array into per-check pass/fail records + a summary. */
export function summarize(detections) {
  const checks = (Array.isArray(detections) ? detections : []).map((d) => ({
    type: String(d.type),
    status: statusOf(d.rating),
    rating: d.rating,
    note: plain(d.note),
  }));
  checks.sort((a, b) => a.type.localeCompare(b.type));
  const summary = { pass: 0, warn: 0, fail: 0, neutral: 0 };
  for (const c of checks) summary[c.status] += 1;
  return { checks, failing: checks.filter((c) => c.status === 'fail').map((c) => c.type), summary };
}

/** bro's per-user data root (mirrors src/lib/paths.ts dataRoot). */
export function dataRoot(env = process.env, platform = process.platform) {
  if (env.BRO_HOME) return path.resolve(env.BRO_HOME);
  // path semantics follow the target platform argument, not the host running the test
  const p = platform === 'win32' ? path.win32 : path.posix;
  const base =
    platform === 'win32'
      ? env.LOCALAPPDATA || p.join(env.USERPROFILE || '.', 'AppData', 'Local')
      : p.join(env.HOME || '.', '.local', 'share');
  return p.join(base, 'bro');
}

/** http base of the CDP endpoint, from --port/--host or the bro sessions registry (--site). */
export function resolveEndpoint(args, readSessions) {
  let port = args.port;
  let host = args.host;
  if (port === undefined) {
    if (!args.site) throw new Error('give --port <n> or --site <id>');
    const row = readSessions()[args.site];
    if (!row) throw new Error(`no live bro session for site "${args.site}" (start one: bro session launch ${args.site} --detach)`);
    port = row.port;
    host = host ?? row.host;
  }
  if (!Number.isInteger(Number(port)) || Number(port) <= 0) throw new Error(`bad port: ${port}`);
  host = host || '127.0.0.1';
  const h = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `http://${h}:${Number(port)}`;
}

export function parseArgs(argv) {
  const out = { wait: 10000 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === '--port') out.port = Number(next());
    else if (a === '--host') out.host = next();
    else if (a === '--site') out.site = next();
    else if (a === '--wait') out.wait = Number(next());
    else if (a === '--url') out.url = next();
    else throw new Error(`unknown argument: ${a}`);
  }
  return out;
}

/** Minimal CDP client over one page websocket. */
function cdpClient(ws) {
  let nextId = 1;
  const pending = new Map();
  ws.addEventListener('message', (ev) => {
    let msg;
    try {
      msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data));
    } catch {
      return;
    }
    const p = msg.id !== undefined ? pending.get(msg.id) : undefined;
    if (!p) return;
    pending.delete(msg.id);
    if (msg.error) p.reject(new Error(`${p.method}: ${msg.error.message}`));
    else p.resolve(msg.result);
  });
  return {
    send(method, params = {}) {
      return new Promise((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject, method });
        ws.send(JSON.stringify({ id, method, params }));
      });
    },
  };
}

function openSocket(WS, url) {
  return new Promise((resolve, reject) => {
    const ws = new WS(url);
    ws.addEventListener('open', () => resolve(ws));
    ws.addEventListener('error', () => reject(new Error(`websocket connect failed: ${url}`)));
  });
}

/** Read the detector's JSON textarea from an isolated world (no Runtime.enable, no main-world calls). */
async function readDetections(cdp) {
  const tree = await cdp.send('Page.getFrameTree');
  const frameId = tree.frameTree.frame.id;
  const world = await cdp.send('Page.createIsolatedWorld', { frameId, worldName: 'bro-selftest' });
  const r = await cdp.send('Runtime.evaluate', {
    contextId: world.executionContextId,
    expression: "(document.querySelector('#detections-json') || {}).value || ''",
    returnByValue: true,
  });
  const raw = r?.result?.value;
  if (!raw) return null;
  return JSON.parse(raw);
}

/**
 * Open the detector in a new tab, wait, read results, close the tab (always).
 * deps: { fetch, WebSocket, sleep } -- injectable so unit tests never touch the network or a browser.
 */
export async function runSelftest({ endpoint, url = DETECTOR_URL, waitMs = 10000, pollMs = 1000 }, deps = {}) {
  const doFetch = deps.fetch ?? globalThis.fetch;
  const WS = deps.WebSocket ?? globalThis.WebSocket;
  const sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));

  const res = await doFetch(`${endpoint}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' });
  if (!res.ok) throw new Error(`/json/new failed: HTTP ${res.status}`);
  const target = await res.json();
  let ws;
  try {
    ws = await openSocket(WS, target.webSocketDebuggerUrl);
    const cdp = cdpClient(ws);
    // Let the page load and its timed checks fire, then poll until the result count stops changing.
    await sleep(waitMs);
    let detections = null;
    let lastCount = -1;
    for (let i = 0; i < 10; i++) {
      detections = await readDetections(cdp).catch(() => null);
      const count = Array.isArray(detections) ? detections.length : -1;
      if (count > 0 && count === lastCount) break;
      lastCount = count;
      await sleep(pollMs);
    }
    if (!Array.isArray(detections)) throw new Error('detector results not found on the page (#detections-json empty)');
    return { url, endpoint, targetId: target.id, ...summarize(detections) };
  } finally {
    try {
      ws?.close();
    } catch {
      /* already closed */
    }
    await doFetch(`${endpoint}/json/close/${target.id}`).catch(() => undefined);
  }
}

function readSessionsFile() {
  try {
    return JSON.parse(fs.readFileSync(path.join(dataRoot(), 'sessions.json'), 'utf8'));
  } catch {
    return {};
  }
}

async function main() {
  try {
    const args = parseArgs(process.argv.slice(2));
    const endpoint = resolveEndpoint(args, readSessionsFile);
    const result = await runSelftest({ endpoint, url: args.url, waitMs: args.wait });
    process.stdout.write(JSON.stringify({ ok: true, result }, null, 2) + '\n');
  } catch (e) {
    process.stdout.write(JSON.stringify({ ok: false, error: { message: e instanceof Error ? e.message : String(e) } }) + '\n');
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await main();
}
