/**
 * A small, dependency-free HTML tree + CSS-selector subset for parsing search result pages in Node.
 *
 * Input is always a browser-serialized `document.documentElement.outerHTML` (or a fixture saved
 * from one), so the markup is well-formed: every non-void element has an explicit end tag and
 * attribute values are double-quoted. That lets the parser stay a simple stack machine (no HTML5
 * tree-construction recovery) while still tolerating stray end tags.
 *
 * Selector subset: `tag`, `*`, `#id`, `.class`, `[attr]`, `[attr=v]`, `[attr^=v]`, `[attr$=v]`,
 * `[attr*=v]`, `[attr~=v]`, compounds of those, the descendant (` `) and child (`>`) combinators,
 * and `,` groups. Enough for SERP parsers; anything else throws so a typo is loud.
 */

export interface HNode {
  tag: string;
  attrs: Record<string, string>;
  children: Array<HNode | string>;
  parent: HNode | null;
}

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
/** elements whose content is serialized raw (no child tags) */
const RAW = new Set(['script', 'style', 'textarea', 'title', 'noscript', 'xmp', 'iframe', 'noembed', 'noframes', 'template']);
/** elements whose text is never visible */
const INVISIBLE = new Set(['script', 'style', 'noscript', 'template', 'head', 'title', 'svg']);

const NAMED: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '\u2013', mdash: '\u2014',
  hellip: '\u2026', rsquo: '\u2019', lsquo: '\u2018', rdquo: '\u201d', ldquo: '\u201c', middot: '\u00b7',
  rsaquo: '\u203a', lsaquo: '\u2039', raquo: '\u00bb', laquo: '\u00ab', copy: '\u00a9', reg: '\u00ae', trade: '\u2122', bull: '\u2022',
};

export function decodeEntities(s: string): string {
  if (!s.includes('&')) return s;
  return s.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z][a-z0-9]*);/gi, (m, body: string) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      try { return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : m; } catch { return m; }
    }
    return NAMED[body.toLowerCase()] ?? m;
  });
}

function el(tag: string, parent: HNode | null, attrs: Record<string, string> = {}): HNode {
  return { tag, attrs, children: [], parent };
}

const ATTR_RE = /([^\s"'>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;

function parseAttrs(src: string): Record<string, string> {
  const out: Record<string, string> = {};
  ATTR_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ATTR_RE.exec(src))) {
    const name = m[1]!.toLowerCase();
    if (name in out) continue;
    out[name] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? '');
  }
  return out;
}

/** Parse serialized HTML into a tree rooted at a `#document` node. */
export function parseHtml(html: string): HNode {
  const root = el('#document', null);
  let cur = root;
  let i = 0;
  const n = html.length;
  const lower = html.toLowerCase();
  const pushText = (t: string) => {
    if (t) cur.children.push(decodeEntities(t));
  };
  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt === -1) {
      pushText(html.slice(i));
      break;
    }
    if (lt > i) pushText(html.slice(i, lt));
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      i = end === -1 ? n : end + 3;
      continue;
    }
    if (html[lt + 1] === '!' || html[lt + 1] === '?') {
      const end = html.indexOf('>', lt);
      i = end === -1 ? n : end + 1;
      continue;
    }
    if (html[lt + 1] === '/') {
      const end = html.indexOf('>', lt);
      const name = html.slice(lt + 2, end === -1 ? n : end).trim().toLowerCase();
      i = end === -1 ? n : end + 1;
      // pop to the nearest matching open element; ignore a stray end tag
      for (let k: HNode | null = cur; k && k !== root; k = k.parent) {
        if (k.tag === name) {
          cur = k.parent ?? root;
          break;
        }
      }
      continue;
    }
    const m = /^<([a-zA-Z][^\s\/>]*)/.exec(html.slice(lt, lt + 64));
    if (!m) {
      pushText('<');
      i = lt + 1;
      continue;
    }
    // find the end of the tag, honoring quoted attribute values
    let j = lt + m[0].length;
    let q: string | null = null;
    for (; j < n; j++) {
      const c = html[j];
      if (q) {
        if (c === q) q = null;
      } else if (c === '"' || c === "'") q = c;
      else if (c === '>') break;
    }
    const tag = m[1]!.toLowerCase();
    let attrSrc = html.slice(lt + m[0].length, j);
    const selfClosing = attrSrc.endsWith('/');
    if (selfClosing) attrSrc = attrSrc.slice(0, -1);
    const node = el(tag, cur, parseAttrs(attrSrc));
    cur.children.push(node);
    i = j + 1;
    if (VOID.has(tag) || selfClosing) continue;
    if (RAW.has(tag)) {
      const close = lower.indexOf(`</${tag}`, i);
      const end = close === -1 ? n : close;
      // raw text: keep as-is (no entity decoding for script/style; textarea/title decode)
      const raw = html.slice(i, end);
      if (raw) node.children.push(tag === 'textarea' || tag === 'title' ? decodeEntities(raw) : raw);
      const gt = close === -1 ? n : html.indexOf('>', close);
      i = gt === -1 ? n : gt + 1;
      continue;
    }
    cur = node;
  }
  return root;
}

// ---------------------------------------------------------------------------------------------
// selectors
// ---------------------------------------------------------------------------------------------

interface AttrTest { name: string; op: '' | '=' | '^=' | '$=' | '*=' | '~='; value: string }
interface Compound { tag: string | null; id: string | null; classes: string[]; attrs: AttrTest[] }
interface Step { compound: Compound; combinator: ' ' | '>' | null } // combinator joining to the PREVIOUS step
type Complex = Step[];

const cache = new Map<string, Complex[]>();

function parseCompound(src: string, whole: string): Compound {
  const c: Compound = { tag: null, id: null, classes: [], attrs: [] };
  let i = 0;
  const ident = () => {
    const m = /^[a-zA-Z0-9_\-\u00a0-\uffff]+/.exec(src.slice(i));
    if (!m) throw new Error(`bad selector "${whole}"`);
    i += m[0].length;
    return m[0];
  };
  if (src[0] === '*') i = 1;
  else if (/^[a-zA-Z]/.test(src)) c.tag = ident().toLowerCase();
  while (i < src.length) {
    const ch = src[i];
    if (ch === '#') { i++; c.id = ident(); }
    else if (ch === '.') { i++; c.classes.push(ident()); }
    else if (ch === '[') {
      const end = src.indexOf(']', i);
      if (end === -1) throw new Error(`bad selector "${whole}"`);
      const body = src.slice(i + 1, end);
      const m = /^\s*([^\s~^$*=\]]+)\s*(?:([~^$*]?=)\s*(?:"([^"]*)"|'([^']*)'|([^\s\]]+)))?\s*$/.exec(body);
      if (!m) throw new Error(`bad selector "${whole}"`);
      c.attrs.push({ name: m[1]!.toLowerCase(), op: (m[2] ?? '') as AttrTest['op'], value: m[3] ?? m[4] ?? m[5] ?? '' });
      i = end + 1;
    } else throw new Error(`unsupported selector "${whole}"`);
  }
  return c;
}

/** split on top-level separators, ignoring those inside [...] or quotes */
function splitTop(s: string, sep: (ch: string) => boolean): string[] {
  const out: string[] = [];
  let depth = 0;
  let q: string | null = null;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (q) { if (ch === q) q = null; continue; }
    if (ch === '"' || ch === "'") q = ch;
    else if (ch === '[') depth++;
    else if (ch === ']') depth--;
    else if (depth === 0 && sep(ch)) { out.push(s.slice(start, i)); start = i + 1; }
  }
  out.push(s.slice(start));
  return out;
}

function parseSelector(sel: string): Complex[] {
  const hit = cache.get(sel);
  if (hit) return hit;
  const groups = splitTop(sel, (c) => c === ',').map((g) => g.trim()).filter(Boolean);
  const out = groups.map((g) => {
    // normalize ' > ' to '>' then split on whitespace / '>' outside brackets
    const norm = g.replace(/\s*>\s*/g, '>');
    const steps: Step[] = [];
    let comb: ' ' | '>' | null = null;
    let buf = '';
    let depth = 0;
    let q: string | null = null;
    const flush = () => {
      if (!buf) return;
      steps.push({ compound: parseCompound(buf, sel), combinator: steps.length ? comb ?? ' ' : null });
      buf = '';
      comb = null;
    };
    for (const ch of norm) {
      if (q) { buf += ch; if (ch === q) q = null; continue; }
      if (ch === '"' || ch === "'") { q = ch; buf += ch; continue; }
      if (ch === '[') depth++;
      if (ch === ']') depth--;
      if (depth === 0 && (ch === ' ' || ch === '>')) {
        flush();
        if (ch === '>') comb = '>';
        else if (comb !== '>') comb = ' ';
        continue;
      }
      buf += ch;
    }
    flush();
    if (!steps.length) throw new Error(`bad selector "${sel}"`);
    return steps;
  });
  cache.set(sel, out);
  return out;
}

function matchCompound(n: HNode, c: Compound): boolean {
  if (c.tag && n.tag !== c.tag) return false;
  if (c.id !== null && n.attrs.id !== c.id) return false;
  if (c.classes.length) {
    const cls = (n.attrs.class ?? '').split(/\s+/);
    for (const k of c.classes) if (!cls.includes(k)) return false;
  }
  for (const a of c.attrs) {
    const v = n.attrs[a.name];
    if (v === undefined) return false;
    switch (a.op) {
      case '': break;
      case '=': if (v !== a.value) return false; break;
      case '^=': if (!a.value || !v.startsWith(a.value)) return false; break;
      case '$=': if (!a.value || !v.endsWith(a.value)) return false; break;
      case '*=': if (!a.value || !v.includes(a.value)) return false; break;
      case '~=': if (!v.split(/\s+/).includes(a.value)) return false; break;
    }
  }
  return true;
}

function matchComplex(n: HNode, steps: Complex, idx = steps.length - 1, scope: HNode | null = null): boolean {
  const step = steps[idx]!;
  if (!matchCompound(n, step.compound)) return false;
  if (idx === 0) return true;
  const isScoped = (p: HNode) => !scope || p === scope || isDescendant(p, scope);
  if (step.combinator === '>') {
    const p = n.parent;
    return !!p && p.tag !== '#document' && isScoped(p) && matchComplex(p, steps, idx - 1, scope);
  }
  for (let p = n.parent; p && p.tag !== '#document'; p = p.parent) {
    if (!isScoped(p)) return false;
    if (matchComplex(p, steps, idx - 1, scope)) return true;
  }
  return false;
}

function isDescendant(n: HNode, ancestor: HNode): boolean {
  for (let p = n.parent; p; p = p.parent) if (p === ancestor) return true;
  return false;
}

export function matches(n: HNode, sel: string): boolean {
  return parseSelector(sel).some((c) => matchComplex(n, c));
}

function* walk(n: HNode): Generator<HNode> {
  for (const c of n.children) {
    if (typeof c === 'string') continue;
    yield c;
    yield* walk(c);
  }
}

/** document-order elements under `root` (exclusive) matching `sel`; ancestors in the selector may lie above root, like Element.querySelectorAll. */
export function querySelectorAll(root: HNode, sel: string): HNode[] {
  const groups = parseSelector(sel);
  const out: HNode[] = [];
  for (const n of walk(root)) if (groups.some((c) => matchComplex(n, c))) out.push(n);
  return out;
}

export function querySelector(root: HNode, sel: string): HNode | null {
  const groups = parseSelector(sel);
  for (const n of walk(root)) if (groups.some((c) => matchComplex(n, c))) return n;
  return null;
}

/** nearest inclusive ancestor matching `sel` */
export function closest(n: HNode, sel: string): HNode | null {
  for (let p: HNode | null = n; p && p.tag !== '#document'; p = p.parent) if (matches(p, sel)) return p;
  return null;
}

/** visible-ish text: skips script/style/etc., whitespace-collapsed, trimmed */
export function textOf(n: HNode | string | null | undefined): string {
  if (!n) return '';
  const parts: string[] = [];
  const rec = (x: HNode | string) => {
    if (typeof x === 'string') { parts.push(x); return; }
    if (INVISIBLE.has(x.tag)) return;
    const block = /^(p|div|li|br|h[1-6]|tr|section|article)$/.test(x.tag);
    if (block) parts.push(' ');
    for (const c of x.children) rec(c);
    if (block) parts.push(' ');
  };
  rec(n);
  return parts.join('').replace(/\s+/g, ' ').trim();
}

export function attr(n: HNode | null | undefined, name: string): string | undefined {
  return n?.attrs[name.toLowerCase()];
}
