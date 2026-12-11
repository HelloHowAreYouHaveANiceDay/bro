import { BroError } from '../errors.ts';
import { loadSite } from '../registry.ts';
import { startDetached, liveSession } from '../detach.ts';
import { openTab, closeTab, listTabs, PageCDP, typeText, pressKey, screenshot } from '../page.ts';
import { Human, thinkPause, type Box, type HumanTarget } from '../human.ts';
import type { SearchFacts } from '../search/types.ts';
import type { AskPage, ClickSpec } from './types.ts';

/**
 * The real AskPage: its OWN tab in the scratch session (started detached on demand), raw CDP, bro's
 * human input layer -- the same posture as search/cdpPage.ts (no vendor profile, no Runtime.enable,
 * nothing written into the page). Additions an answer engine needs: click-by-text targets (Google's
 * "AI Mode", Perplexity's "N sources"), contenteditable prompt boxes, and cleanup of tabs a
 * citation chip opened (Target.getTargets openerId == our tab).
 */

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const FACTS_JS = `JSON.stringify({
  url: location.href,
  title: document.title,
  status: ((performance.getEntriesByType('navigation') || [])[0] || {}).responseStatus || undefined,
  html: document.documentElement ? document.documentElement.outerHTML : ''
})`;

const FOCUSED_VALUE_JS = `(() => { const e = document.activeElement; if (!e) return ''; if ('value' in e) return String(e.value); return e.isContentEditable ? String(e.innerText || '') : ''; })()`;

/** first VISIBLE element matching the spec (text = innerText regex); returns its box; no DOM writes */
const FIND_JS = (spec: ClickSpec, scroll: boolean) => `(() => {
  const re = ${spec.text ? `new RegExp(${JSON.stringify(spec.text.source)}, ${JSON.stringify(spec.text.flags)})` : 'null'};
  const el = [...document.querySelectorAll(${JSON.stringify(spec.selector)})].find(e => {
    const r = e.getBoundingClientRect(); const s = getComputedStyle(e);
    if (!(r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none')) return false;
    return !re || re.test((e.innerText || e.getAttribute('aria-label') || '').trim());
  });
  if (!el) return null;
  ${scroll ? "el.scrollIntoView({block: 'center', inline: 'center'}); return null;" : ''}
  const r = el.getBoundingClientRect();
  return {x: r.left, y: r.top, width: r.width, height: r.height};
})()`;

function specTarget(cdp: PageCDP, spec: ClickSpec): HumanTarget {
  return {
    box: async () => (await cdp.evaluate(FIND_JS(spec, false))) as Box | null,
    scrollIntoView: async () => {
      await cdp.evaluate(FIND_JS(spec, true));
    },
  };
}

export async function openAskPage(homeUrl: string, site = 'scratch'): Promise<AskPage> {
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
  const page: AskPage = {
    async waitForVisible(spec, timeoutMs) {
      const target = specTarget(cdp, spec);
      const end = Date.now() + timeoutMs;
      while (Date.now() < end) {
        try {
          if (await target.box()) return true;
        } catch { /* navigating: context gone for a moment */ }
        await sleep(250);
      }
      return false;
    },
    async click(spec) {
      const target = specTarget(cdp, spec);
      if (!(await target.box().catch(() => null))) return false;
      await new Human(cdp).click(target);
      return true;
    },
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
    pause: (kind) => thinkPause(kind),
    async tabCount() {
      return (await listTabs(port, host)).length;
    },
    async closeStrayTabs() {
      // every page whose opener chain leads back to our tab (a chip with target=_blank)
      const r = await cdp.send<{ targetInfos: Array<{ targetId: string; type: string; openerId?: string }> }>('Target.getTargets', {});
      const pages = r.targetInfos.filter((t) => t.type === 'page');
      const ours = new Set<string>([tab.id]);
      for (let grew = true; grew;) {
        grew = false;
        for (const t of pages) {
          if (t.openerId && ours.has(t.openerId) && !ours.has(t.targetId)) {
            ours.add(t.targetId);
            grew = true;
          }
        }
      }
      ours.delete(tab.id);
      let n = 0;
      for (const id of ours) {
        try {
          await closeTab(port, id, host);
          n++;
        } catch { /* already gone */ }
      }
      return n;
    },
    async close() {
      if (closed) return;
      closed = true;
      cdp.close();
      await closeTab(port, tab.id, host);
    },
  };
  return page;
}
