/**
 * URL helpers for search results: absolutize, unwrap engine redirect links that carry the target
 * in the clear (DDG /l/?uddg=, Google /url?q=, Bing /ck/a?u=a1<base64>). Pure, no requests.
 */

export function absolute(href: string, base: string): string | null {
  try {
    return new URL(href, base).href;
  } catch {
    return null;
  }
}

export function isHttp(u: string | null | undefined): u is string {
  return !!u && /^https?:\/\//i.test(u);
}

function hostOf(u: string): string {
  try {
    return new URL(u).hostname.toLowerCase();
  } catch {
    return '';
  }
}

/** true when `u` points at one of the given engine hosts (or a subdomain) */
export function onHost(u: string, ...hosts: string[]): boolean {
  const h = hostOf(u);
  return hosts.some((x) => h === x || h.endsWith(`.${x}`));
}

/** DuckDuckGo click redirect: https://duckduckgo.com/l/?uddg=<encoded target> */
export function unwrapDdg(href: string): string | null {
  try {
    const u = new URL(href);
    if (!onHost(href, 'duckduckgo.com')) return null;
    const t = u.searchParams.get('uddg');
    return isHttp(t) ? t : null;
  } catch {
    return null;
  }
}

/** Google redirect with the target in the clear: /url?q=<target> or /url?url=<http target> */
export function unwrapGoogleUrl(href: string): string | null {
  try {
    const u = new URL(href);
    if (!/(^|\.)google\.[a-z.]+$/.test(u.hostname) || u.pathname !== '/url') return null;
    for (const k of ['q', 'url']) {
      const t = u.searchParams.get(k);
      if (isHttp(t)) return t;
    }
    return null;
  } catch {
    return null;
  }
}

/** Google opaque redirect (/goto?url=CAES...): only a request can resolve it */
export function isGoogleGoto(href: string): boolean {
  try {
    const u = new URL(href);
    return /(^|\.)google\.[a-z.]+$/.test(u.hostname) && u.pathname === '/goto' && u.searchParams.has('url');
  } catch {
    return false;
  }
}

/**
 * Bing click-tracking link: https://www.bing.com/ck/a?!&&p=...&u=a1<base64url(target)>&ntb=1.
 * The `u` param is "a1" + URL-safe base64 of the target (same decoding as ddgs' bing engine, MIT).
 */
export function unwrapBing(href: string): string | null {
  try {
    const u = new URL(href);
    if (!onHost(href, 'bing.com') || !u.pathname.startsWith('/ck/')) return null;
    const enc = u.searchParams.get('u');
    if (!enc || !enc.startsWith('a1')) return null;
    const b64 = enc.slice(2).replace(/-/g, '+').replace(/_/g, '/');
    const t = Buffer.from(b64 + '='.repeat((4 - (b64.length % 4)) % 4), 'base64').toString('utf8');
    return isHttp(t) ? t : null;
  } catch {
    return null;
  }
}
