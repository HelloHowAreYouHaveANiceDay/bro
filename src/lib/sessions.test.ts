import http from 'node:http';
import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { cdpBase, pickPort, portBound, probeCDPHost, resolveCDP } from './sessions.ts';

/** True when this machine can bind IPv6 loopback (CI runners without IPv6 skip those cases). */
async function hasIPv6(): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.listen({ port: 0, host: '::1', ipv6Only: true }, () => s.close(() => resolve(true)));
  });
}

const servers: Array<http.Server | net.Server> = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
});

/** A fake CDP /json/version server bound ONLY to `host`; resolves its port. */
function fakeCDP(host: string, port = 0): Promise<number> {
  const srv = http.createServer((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://${host.includes(':') ? `[${host}]` : host}/devtools/browser/abc` }));
  });
  servers.push(srv);
  return new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen({ port, host, ipv6Only: host.includes(':') }, () => resolve((srv.address() as net.AddressInfo).port));
  });
}

describe('cdpBase', () => {
  it('brackets IPv6 hosts', () => {
    expect(cdpBase(9222)).toBe('http://127.0.0.1:9222');
    expect(cdpBase(9226, '::1')).toBe('http://[::1]:9226');
  });
});

describe('resolveCDP', () => {
  const answers = (alive: Record<string, string>) => async (_port: number, host: string) => alive[host] ?? null;

  it('tries 127.0.0.1 first, then [::1]', async () => {
    expect(await resolveCDP(9226, { probe: answers({ '::1': 'ws://v6' }) })).toEqual({ host: '::1', wsUrl: 'ws://v6', http: 'http://[::1]:9226' });
    expect((await resolveCDP(9226, { probe: answers({ '127.0.0.1': 'ws://v4', '::1': 'ws://v6' }) }))?.host).toBe('127.0.0.1');
    expect(await resolveCDP(9226, { probe: answers({}) })).toBeNull();
  });

  it('with a recorded host, never falls back to the other family (another browser)', async () => {
    expect(await resolveCDP(9226, { host: '::1', probe: answers({ '127.0.0.1': 'ws://other' }) })).toBeNull();
    expect((await resolveCDP(9226, { host: '::1', probe: answers({ '127.0.0.1': 'ws://other', '::1': 'ws://mine' }) }))?.wsUrl).toBe('ws://mine');
  });
});

describe('pickPort', () => {
  it('treats a port as busy when only [::1] answers CDP', async () => {
    const port = await pickPort(9226, {
      bound: async () => false,
      probe: async (p, host) => (p === 9226 && host === '::1' ? 'ws://gsc' : null),
    });
    expect(port).toBe(9227);
  });

  it('treats a port as busy when bound on either family, even without CDP', async () => {
    const port = await pickPort(9226, {
      bound: async (p, host) => (p === 9226 && host === '127.0.0.1') || (p === 9227 && host === '::1'),
      probe: async () => null,
    });
    expect(port).toBe(9228);
  });

  it('returns the base when it is free on both families', async () => {
    expect(await pickPort(9300, { bound: async () => false, probe: async () => null })).toBe(9300);
  });
});

describe('real sockets', () => {
  it('portBound sees a listener on 127.0.0.1 and leaves a free port free', async () => {
    const port = await fakeCDP('127.0.0.1');
    expect(await portBound(port, '127.0.0.1')).toBe(true);
    const free = await new Promise<number>((r) => {
      const s = net.createServer().listen({ port: 0, host: '127.0.0.1' }, () => {
        const p = (s.address() as net.AddressInfo).port;
        s.close(() => r(p));
      });
    });
    expect(await portBound(free, '127.0.0.1')).toBe(false);
  });

  it('finds a CDP server bound only to [::1] and pickPort skips its port', async () => {
    if (!(await hasIPv6())) return;
    const port = await fakeCDP('::1');
    expect(await probeCDPHost(port, '127.0.0.1', 400)).toBeNull();
    expect(await probeCDPHost(port, '::1', 400)).toMatch(/^ws:\/\/\[::1\]/);
    expect(await portBound(port, '::1')).toBe(true);
    expect((await resolveCDP(port))?.host).toBe('::1');
    expect(await pickPort(port)).not.toBe(port);
  });
});
