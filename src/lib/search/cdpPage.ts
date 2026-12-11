import { BroError } from '../errors.ts';
import { loadSite } from '../registry.ts';
import { startDetached, liveSession } from '../detach.ts';
import { openTab, closeTab, PageCDP, clickSelector, typeText, pressKey, screenshot, selectorTarget } from '../page.ts';
import { thinkPause } from '../human.ts';
import type { ResolveReport, SearchFacts, SearchPage } from './types.ts';

/**
 * The real SearchPage: its OWN tab in the scratch session (started detached on demand), driven over
 * raw CDP with bro's human input layer (curved mouse click, per-key typing, held Enter). Never a
 * vendor's logged-in profile, never Runtime.enable. `close()` closes only this tab.
 */

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const FACTS_JS = `JSON.stringify({
  url: location.href,
  title: document.title,
  status: ((performance.getEntriesByType('navigation') || [])[0] || {}).responseStatus || undefined,
  html: document.documentElement ? document.documentElement.outerHTML : ''
})`;

const FOCUSED_VALUE_JS = `(() => { const e = document.activeElement; return e && 'value' in e ? String(e.value) : ''; })()`;

function sameUrl(a: string, b: string): boolean {
  try {
    return new URL(a).href === new URL(b).href;
  } catch {
    return a === b;
  }
}

export async function openSearchPage(homeUrl: string, site = 'scratch'): Promise<SearchPage> {
  loadSite(site);
  let live = await liveSession(site);
  if (!live) {
    if (site !== 'scratch') throw new BroError('no-session', `no LIVE session for "${site}"`, { retriable: true, hint: `bro session launch ${site} --detach` });
    await startDetached(site);
    live = await liveSession(site);
    if (!live) throw new BroError('internal', 'scratch session did not come up');
  }
  const { port, host } = live;
  const tab = await openTab(port, homeUrl, host);
  let cdp: PageCDP;
  try {
    cdp = await PageCDP.connect(tab);
  } catch (e) {
    await closeTab(port, tab.id, host).catch(() => undefined);
    throw e;
  }
  let closed = false;
  const page: SearchPage = {
    async waitForVisible(selector, timeoutMs) {
      const target = selectorTarget(cdp, selector);
      const end = Date.now() + timeoutMs;
      while (Date.now() < end) {
        try {
          if (await target.box()) return true;
        } catch { /* navigating: context gone for a moment */ }
        await sleep(250);
      }
      return false;
    },
    click: (selector) => clickSelector(cdp, selector),
    type: (text) => typeText(cdp, text),
    press: (key) => pressKey(cdp, key),
    async focusedValue() {
      try {
        return String((await cdp.evaluate(FOCUSED_VALUE_JS)) ?? '');
      } catch {
        return '';
      }
    },
    async facts(): Promise<SearchFacts> {
      for (let i = 0; i < 3; i++) {
        try {
          const raw = await cdp.evaluate(FACTS_JS, 15_000);
          const f = JSON.parse(String(raw)) as SearchFacts;
          return { url: f.url ?? '', title: f.title ?? '', html: f.html ?? '', ...(typeof f.status === 'number' && f.status > 0 ? { status: f.status } : {}) };
        } catch {
          await sleep(300); // mid-navigation: the execution context was replaced
        }
      }
      return { url: '', title: '', html: '' };
    },
    async screenshot(file) {
      await screenshot(cdp, file);
    },
    /**
     * Google /goto?url=... carries no target; only the 302 Location does. Fetch each link from the
     * results page itself (same origin, same cookies) with redirect:'manual' so the target site is
     * never contacted, and read the Location from CDP Network.responseReceivedExtraInfo (JS only
     * sees an opaqueredirect). Sequential, jittered gaps, bounded count and wall time; stops at the
     * first sign of a block (Location to /sorry, or a non-redirect answer).
     */
    async resolveRedirects(links, opts) {
      const out = new Map<string, string>();
      const report: ResolveReport = { resolved: out, attempted: 0 };
      const want = links.slice(0, opts.max);
      if (!want.length) return report;
      const reqUrl = new Map<string, string>();
      const loc = new Map<string, { status: number; location?: string }>();
      cdp.on((method, p) => {
        if (method === 'Network.requestWillBeSent') {
          const r = p['request'] as { url?: string } | undefined;
          if (r?.url) reqUrl.set(String(p['requestId']), r.url);
        } else if (method === 'Network.responseReceivedExtraInfo') {
          const h = (p['headers'] ?? {}) as Record<string, string>;
          const location = h['location'] ?? h['Location'];
          loc.set(String(p['requestId']), { status: Number(p['statusCode']), ...(location ? { location } : {}) });
        }
      });
      const answer = (link: string) => {
        for (const [id, u] of reqUrl) {
          if (sameUrl(u, link) && loc.has(id)) return loc.get(id)!;
        }
        return undefined;
      };
      await cdp.send('Network.enable', {});
      try {
        const end = Date.now() + opts.deadlineMs;
        for (let i = 0; i < want.length; i++) {
          if (Date.now() > end) {
            report.stop = 'deadline';
            break;
          }
          if (i > 0) await sleep(opts.gapMs[0] + Math.floor(Math.random() * (opts.gapMs[1] - opts.gapMs[0] + 1)));
          const link = want[i]!;
          report.attempted++;
          await cdp.evaluate(`fetch(${JSON.stringify(link)}, {redirect: 'manual', credentials: 'include'}).then(() => 1, () => 0)`, 8_000).catch(() => 0);
          let a: { status: number; location?: string } | undefined;
          for (let k = 0; k < 20 && !(a = answer(link)); k++) await sleep(100);
          // anything but a plain redirect: stop, never push on
          if (!a) {
            report.stop = 'no-answer';
            break;
          }
          if (a.status < 300 || a.status >= 400 || !a.location) {
            report.stop = a.status === 429 ? 'blocked' : 'not-redirect';
            report.status = a.status;
            break;
          }
          let target: string;
          try {
            target = new URL(a.location, link).href;
          } catch {
            continue;
          }
          if (/\/sorry\//.test(target)) {
            report.stop = 'blocked';
            break;
          }
          if (!/^https?:/.test(target)) continue;
          out.set(link, target);
        }
      } finally {
        await cdp.send('Network.disable', {}).catch(() => undefined);
      }
      return report;
    },
    pause: (kind) => thinkPause(kind),
    async close() {
      if (closed) return;
      closed = true;
      cdp.close();
      await closeTab(port, tab.id, host);
    },
  };
  return page;
}
