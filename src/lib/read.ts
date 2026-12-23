import { lookup } from 'node:dns/promises';
import { BlockList, isIPv4 } from 'node:net';
import { get } from 'node:https';
import { BroError } from './errors.ts';
import { loadPlaywright } from './playwright.ts';

const reserved = new BlockList();
for (const range of ['0.0.0.0/8','10.0.0.0/8','100.64.0.0/10','127.0.0.0/8','169.254.0.0/16',
  '172.16.0.0/12','192.0.0.0/24','192.0.2.0/24','192.88.99.0/24','192.168.0.0/16',
  '198.18.0.0/15','198.51.100.0/24','203.0.113.0/24','224.0.0.0/3']) {
  const [ip, bits] = range.split('/');
  reserved.addSubnet(ip!, Number(bits));
}

export function publicUrl(raw: string): URL {
  let u: URL;
  try { u = new URL(raw); } catch { throw new BroError('bad-args', 'Expected a public HTTPS URL'); }
  if (u.protocol !== 'https:' || u.port || u.username || u.password || !u.hostname.includes('.') ||
      isIPv4(u.hostname) || u.hostname.endsWith('.local') || raw.length > 4096) {
    throw new BroError('bad-args', 'Use a public HTTPS hostname without credentials or a custom port');
  }
  return u;
}

export function publicAddress(ip: string): boolean {
  return isIPv4(ip) && !reserved.check(ip);
}

// Fetch each request (including redirects) without ambient headers, cookies or proxy credentials.
// Connect to the checked address directly but keep TLS verification and Host bound to the URL.
async function load(url: URL, signal: AbortSignal, consume: (n: number) => void) {
  const { address } = await lookup(url.hostname, { family: 4 });
  if (!publicAddress(address)) throw new Error('Non-public address');
  return new Promise<{status: number; headers: Record<string, string>; body: Buffer}>((resolve, reject) => {
    const req = get({
      hostname: address, servername: url.hostname, path: url.pathname + url.search,
      headers: { host: url.hostname, 'accept-encoding': 'identity', 'user-agent': 'Mozilla/5.0 (compatible; BroReader/1.0)' },
      agent: false, signal,
    }, res => {
      const headers: Record<string, string> = {};
      for (const key of ['content-type', 'content-security-policy', 'access-control-allow-origin', 'location']) {
        const value = res.headers[key];
        if (typeof value === 'string') headers[key] = value;
      }
      const chunks: Buffer[] = [];
      res.on('error', reject);
      res.on('data', (chunk: Buffer) => {
        try { consume(chunk.length); chunks.push(chunk); }
        catch { res.destroy(new Error('Response limit exceeded')); }
      });
      res.on('end', () => resolve({ status: res.statusCode ?? 502, headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
  });
}

export async function readPage(raw: string) {
  let url = publicUrl(raw);
  // Never attach to a session. Only intercepted GETs have a network path.
  const browser = await loadPlaywright().chromium.launch({
    chromiumSandbox: true, headless: true, proxy: { server: 'http://127.0.0.1:1', bypass: '<-loopback>' },
  });
  const controller = new AbortController();
  try {
    const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: false });
    await context.routeWebSocket('**/*', ws => ws.close());
    const page = await context.newPage();
    let bytes = 0, requests = 0;
    let redirect: URL | undefined;
    await context.route('**/*', async route => {
      const r = route.request();
      try {
        if (r.method() !== 'GET' || ++requests > 100 ||
            !['document','stylesheet','script','xhr','fetch'].includes(r.resourceType())) throw new Error();
        const result = await load(publicUrl(r.url()), controller.signal, n => {
          bytes += n;
          if (bytes > 16 * 1024 * 1024) throw new Error();
        });
        // Chromium can follow a fulfilled redirect without a second route callback.
        // Re-enter navigation explicitly so each new destination gets the same checks.
        if (result.status >= 300 && result.status < 400) {
          if (!result.headers.location || !r.isNavigationRequest() || r.frame() !== page.mainFrame()) throw new Error();
          redirect = publicUrl(new URL(result.headers.location, r.url()).href);
          await route.fulfill({ status: 200, contentType: 'text/html', body: '<body></body>' });
          return;
        }
        await route.fulfill(result);
      } catch { await route.abort().catch(() => {}); }
    });
    const deadline = Date.now() + 25000;
    for (let hop = 0; ; hop++) {
      redirect = undefined;
      const response = await page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: Math.max(1, deadline - Date.now()) });
      if (!response?.ok()) throw new BroError('page-error', 'Page returned HTTP ' + response?.status());
      if (!redirect) break;
      if (hop >= 5) throw new BroError('page-error', 'Too many redirects');
      url = redirect;
    }
    await page.waitForLoadState('networkidle', { timeout: 3000 }).catch(() => {});
    const text = (await page.locator('body').innerText({ timeout: 3000 })).trim();
    if (!text) throw new BroError('page-error', 'Page had no visible text');
    return { url: publicUrl(page.url()).href, title: (await page.title()).slice(0, 300),
      text: text.slice(0, 40000), truncated: text.length > 40000 };
  } catch (error) {
    if (error instanceof BroError) throw error;
    throw new BroError('page-error', 'Could not load a public HTTPS page');
  } finally {
    controller.abort();
    await browser.close();
  }
}
