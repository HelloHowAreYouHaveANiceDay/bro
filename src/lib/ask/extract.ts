import { createHash } from 'node:crypto';
import { attr, closest, matches, parseHtml, querySelector, querySelectorAll, textOf, type HNode } from '../search/html.ts';
import { absolute, isHttp, onHost } from '../search/urls.ts';
import type { AskAdapter, Citation, CitationSurface, Extracted, RawCitation } from './types.ts';

/** hosts that are never citations on any engine (app stores, consent / account pages) */
export const NOISE_HOSTS = ['apps.apple.com', 'play.google.com', 'accounts.google.com', 'support.google.com', 'policies.google.com', 'login.microsoftonline.com', 'go.microsoft.com', 'privacy.microsoft.com'];

/**
 * Pure extraction helpers shared by the AI-engine adapters: answer text with paragraph breaks
 * (search/html.ts `textOf` collapses everything onto one line), source anchors by surface, and
 * citation finalization (unwrap, de-dup by URL, ord, domain). No browser, no I/O.
 */

const INVISIBLE = new Set(['script', 'style', 'noscript', 'template', 'head', 'title', 'svg', 'button', 'img', 'input', 'textarea', 'select']);
const BLOCK = /^(p|div|li|ul|ol|h[1-6]|tr|table|section|article|blockquote|pre|header|footer|aside|nav|main|dl|dt|dd|figure|figcaption|hr|br)$/;

function hidden(n: HNode): boolean {
  return 'hidden' in n.attrs || n.attrs['aria-hidden'] === 'true' || /display:\s*none/i.test(n.attrs['style'] ?? '');
}

/** Visible text of `root` with a line break per block element and a tab between table cells. */
export function blockText(root: HNode | null | undefined, opts: { skip?: (n: HNode) => boolean } = {}): string {
  if (!root) return '';
  const out: string[] = [];
  const rec = (x: HNode | string) => {
    if (typeof x === 'string') {
      out.push(x.replace(/[\u200b\u2060\ufeff]/g, ''));
      return;
    }
    if (INVISIBLE.has(x.tag) || hidden(x) || opts.skip?.(x)) return;
    const block = BLOCK.test(x.tag);
    const cell = x.tag === 'td' || x.tag === 'th';
    if (block) out.push('\n');
    if (x.tag === 'li') out.push('- ');
    for (const c of x.children) rec(c);
    if (cell) out.push('\t');
    if (block) out.push('\n');
  };
  rec(root);
  return out.join('')
    .split('\n')
    .map((l) => l.replace(/[ \u00a0\f\r\v]+/g, ' ').replace(/ *\t */g, '\t').replace(/\t+$/, '').trim())
    .join('\n')
    .replace(/^- *\n+(?=\S)/gm, '- ') // "- " + a block child (li > p) belongs on one line
    .replace(/^(- )+/gm, '- ') // li nested in li
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** host without a leading www. ('' when not a URL) */
export function domainOf(u: string): string {
  try {
    return new URL(u).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

/** host-looking prefix of an engine display string ("example.com › path", "https://x.org/...") */
export function domainFromDisplay(display: string | undefined): string {
  const m = /^(?:https?:\/\/)?((?:[a-z0-9-]+\.)+[a-z]{2,})/i.exec((display ?? '').trim());
  return m ? m[1]!.toLowerCase().replace(/^www\./, '') : '';
}

export interface SourceSpec {
  /** anchors (or containers of anchors) to read */
  selector: string;
  surface: CitationSurface;
  /** read the URL from this attribute of each match instead of from anchors (Perplexity chips) */
  hrefAttr?: string;
  /** title element inside the anchor (default: the anchor's title/aria-label/text) */
  title?: string;
  /** custom title reader (markup without stable class names) */
  titleOf?: (a: HNode) => string;
  /** display element (breadcrumb / site name) inside the anchor */
  display?: string;
  /** custom display reader (e.g. the source's site name next to an overlay link) */
  displayOf?: (a: HNode) => string;
}

/** Collect http anchors under `scope` that match `spec.selector` (or sit inside a match). */
export function anchorsOf(scope: HNode, spec: SourceSpec, pageUrl: string, internal: (u: string) => boolean): RawCitation[] {
  const out: RawCitation[] = [];
  for (const hit of querySelectorAll(scope, spec.selector)) {
    if (spec.hrefAttr) {
      // a chip that carries its URL in a data attribute: no anchor text worth keeping as a title
      const href = absolute(attr(hit, spec.hrefAttr) ?? '', pageUrl);
      if (isHttp(href) && !internal(href)) out.push({ href, title: (attr(hit, 'aria-label') ?? '').slice(0, 300), surface: spec.surface });
      continue;
    }
    const anchors = hit.tag === 'a' ? [hit] : querySelectorAll(hit, 'a[href]');
    for (const a of anchors) {
      const href = absolute(attr(a, 'href') ?? '', pageUrl);
      if (!isHttp(href) || internal(href)) continue;
      const t = spec.titleOf ? spec.titleOf(a) : spec.title ? textOf(querySelector(a, spec.title)) : '';
      // a custom reader is authoritative ('' = "no title here, take it from another surface")
      const title = spec.titleOf ? t : t || attr(a, 'title') || attr(a, 'aria-label') || textOf(a);
      const display = spec.displayOf ? spec.displayOf(a) : spec.display ? textOf(querySelector(a, spec.display)) : '';
      out.push({ href, title: title.slice(0, 300), surface: spec.surface, ...(display ? { display } : {}) });
    }
  }
  return out;
}

export interface ExtractSpec {
  /** answer container candidates, tried in order; the first selector that hits wins */
  answer: string[];
  /** join EVERY outermost match (an answer rendered as several blocks) instead of taking the last one */
  all?: boolean;
  /** elements inside the answer that are not answer text (citation chips, toolbars) */
  skip?: string;
  sources: SourceSpec[];
  /** engine-owned hosts: links there are navigation, not citations */
  internalHosts: string[];
  /** engine redirect links that ARE citations even though they sit on an internal host */
  keepInternal?: (href: string) => boolean;
  /** markers present while the answer is still streaming */
  busy?: string;
}

/** Build a pure `extract(html, url)` from selectors. */
export function selectorExtract(spec: ExtractSpec): (html: string, pageUrl: string) => Extracted {
  return (html, pageUrl) => {
    const doc = parseHtml(html);
    let roots: HNode[] = [];
    for (const sel of spec.answer) {
      // outermost matches only (an answer block may nest another match)
      const all = querySelectorAll(doc, sel).filter((n) => !n.parent || !closest(n.parent, sel));
      if (all.length) {
        // one prompt per tab: either every match (an answer split into blocks) or the last one
        roots = spec.all ? all : [all[all.length - 1]!];
        break;
      }
    }
    const skipSel = spec.skip;
    const text = roots.map((r) => blockText(r, skipSel ? { skip: (n) => matches(n, skipSel) } : {})).filter(Boolean).join('\n\n');
    const internal = (u: string) => (onHost(u, ...spec.internalHosts) || onHost(u, ...NOISE_HOSTS)) && !(spec.keepInternal?.(u) ?? false);
    const citations: RawCitation[] = [];
    for (const s of spec.sources) {
      // 'inline' sources are read inside the answer only; the others page-wide
      const scopes = s.surface === 'inline' ? roots : [doc];
      for (const scope of scopes) citations.push(...anchorsOf(scope, s, pageUrl, internal));
    }
    const busy = !!spec.busy && querySelectorAll(doc, spec.busy).length > 0;
    return { text, citations, ...(busy ? { busy } : {}) };
  };
}

/** Unwrap, de-duplicate by URL (first surface wins), number, attach domains. */
export function finalizeCitations(adapter: Pick<AskAdapter, 'unwrapUrl' | 'isOpaque'>, raw: RawCitation[], max = 100): Citation[] {
  const out: Citation[] = [];
  const seen = new Map<string, Citation>();
  for (const r of raw) {
    const local = adapter.unwrapUrl?.(r.href) ?? null;
    const url = local ?? r.href;
    const opaque = !local && (adapter.isOpaque?.(r.href) ?? false);
    const prev = seen.get(url);
    if (prev) {
      if (!prev.title && r.title) prev.title = r.title;
      continue;
    }
    if (out.length >= max) break;
    const domain = opaque ? domainFromDisplay(r.display) || domainFromDisplay(r.title) : domainOf(url);
    // an opaque redirect with no host in sight keeps the engine's site label instead
    const site = opaque && !domain && r.display ? r.display.slice(0, 120) : undefined;
    const c: Citation = {
      ord: out.length + 1,
      url,
      domain,
      title: r.title,
      surface: r.surface,
      ...(site ? { site } : {}),
      ...(opaque ? { resolved: false } : {}),
    };
    seen.set(url, c);
    out.push(c);
  }
  return out;
}
