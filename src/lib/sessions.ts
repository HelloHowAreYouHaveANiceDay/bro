import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { dataRoot } from './paths.ts';

/**
 * Long-lived browser sessions. A `bro session start <site>` process launches the real browser with
 * a CDP port and stays alive holding it open (logged in); separate `bro run` invocations attach over
 * CDP and drive it without closing. The registry maps siteId -> { port, pid } so runs can find them.
 */
export interface LiveSession {
  site: string;
  port: number;
  pid: number;
  startedAt: string;
  /**
   * Loopback address the browser's CDP server actually bound ('127.0.0.1' or '::1'). Chrome binds
   * "localhost" and falls back to [::1] when 127.0.0.1:<port> is taken, so the port alone does not
   * identify a browser. Absent on rows written before this field existed (resolved at attach).
   */
  host?: string;
  /** browser the session host launched (channel policy, browsers.ts); absent on older rows */
  browser?: {
    channel: string;
    version?: string | null;
    executablePath?: string;
    profileDir?: string;
    reason?: string;
  };
}

function sessionsFile(): string {
  // The OS data dir (not a cwd-relative REPO_ROOT), so the CLI (`bro session start`, run from a
  // checkout) and the standalone driver (`bim bro run`, spawned by bim from an arbitrary cwd) agree
  // on the registry path — otherwise the driver can never attach to a human-started session.
  return path.join(dataRoot(), 'sessions.json');
}

export function readSessions(): Record<string, LiveSession> {
  try {
    return JSON.parse(fs.readFileSync(sessionsFile(), 'utf8')) as Record<string, LiveSession>;
  } catch {
    return {};
  }
}

function writeSessions(all: Record<string, LiveSession>): void {
  fs.mkdirSync(path.dirname(sessionsFile()), { recursive: true });
  fs.writeFileSync(sessionsFile(), JSON.stringify(all, null, 2) + '\n');
}

export function setSession(sess: LiveSession): void {
  const all = readSessions();
  all[sess.site] = sess;
  writeSessions(all);
}

export function removeSession(site: string): void {
  const all = readSessions();
  delete all[site];
  writeSessions(all);
}

export function getSession(site: string): LiveSession | undefined {
  return readSessions()[site];
}

/** Loopback hosts a local CDP server may bind, in the order bro tries them. */
export const CDP_HOSTS = ['127.0.0.1', '::1'] as const;

/** `http://127.0.0.1:9222` / `http://[::1]:9222` -- the CDP HTTP base for a host + port. */
export function cdpBase(port: number, host: string = CDP_HOSTS[0]): string {
  return `http://${host.includes(':') ? `[${host}]` : host}:${port}`;
}

/** Probe ONE host's CDP endpoint; resolves the ws debugger URL if alive, else null. */
export function probeCDPHost(port: number, host: string, timeoutMs = 1500): Promise<string | null> {
  return new Promise((resolve) => {
    const req = http.get({ host, port, path: '/json/version', timeout: timeoutMs }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        try {
          resolve((JSON.parse(body).webSocketDebuggerUrl as string) || cdpBase(port, host));
        } catch {
          resolve(cdpBase(port, host));
        }
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
  });
}

export interface CDPEndpoint {
  host: string;
  /** browser ws debugger URL (or the http base when /json/version had none) */
  wsUrl: string;
  /** http base to hand to connectOverCDP / the /json endpoints */
  http: string;
}

type HostProbe = (port: number, host: string, timeoutMs: number) => Promise<string | null>;

/**
 * Find the CDP server on `port`. With a known `host` (a registry row that recorded where its browser
 * bound) ONLY that host is tried, so a different browser on the other loopback family is never
 * mistaken for this session. Without one, 127.0.0.1 then [::1].
 */
export async function resolveCDP(
  port: number,
  opts: { host?: string; timeoutMs?: number; probe?: HostProbe } = {},
): Promise<CDPEndpoint | null> {
  const probe = opts.probe ?? probeCDPHost;
  const hosts = opts.host ? [opts.host] : [...CDP_HOSTS];
  for (const host of hosts) {
    const wsUrl = await probe(port, host, opts.timeoutMs ?? 1500);
    if (wsUrl) return { host, wsUrl, http: cdpBase(port, host) };
  }
  return null;
}

/**
 * Probe a CDP endpoint; resolves the ws debugger URL if alive, else null. Tries `host` only when
 * given, else 127.0.0.1 then [::1] (a browser bound only to IPv6 loopback is still found).
 */
export async function probeCDP(port: number, timeoutMs = 1500, host?: string): Promise<string | null> {
  return (await resolveCDP(port, { host, timeoutMs }))?.wsUrl ?? null;
}

/** The CDP endpoint of a registry row (honours the recorded host; legacy rows try both). */
export function sessionEndpoint(live: Pick<LiveSession, 'port' | 'host'>, timeoutMs = 1500): Promise<CDPEndpoint | null> {
  return resolveCDP(live.port, { host: live.host, timeoutMs });
}

/**
 * True if something already holds TCP `port` on `host` (we cannot bind it). An address family the
 * machine lacks (no IPv6: EADDRNOTAVAIL / EAFNOSUPPORT) counts as free -- nothing can be bound there.
 */
export function portBound(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', (err: NodeJS.ErrnoException) => {
      resolve(err.code === 'EADDRINUSE' || err.code === 'EACCES');
    });
    srv.listen({ port, host, exclusive: true, ipv6Only: host.includes(':') }, () => {
      srv.close(() => resolve(false));
    });
  });
}

/**
 * First free CDP port at/above `base` (one browser per port). A port is busy if EITHER loopback
 * family answers CDP or has the TCP port bound: Chrome falls back to [::1] when 127.0.0.1 is taken
 * (and vice versa), so probing only 127.0.0.1 let two sessions share one port number.
 */
export async function pickPort(
  base = 9222,
  deps: { probe?: HostProbe; bound?: (port: number, host: string) => Promise<boolean> } = {},
): Promise<number> {
  const probe = deps.probe ?? probeCDPHost;
  const bound = deps.bound ?? portBound;
  for (let p = base; p < base + 60; p++) {
    let busy = false;
    for (const host of CDP_HOSTS) {
      if ((await bound(p, host)) || (await probe(p, host, 400))) {
        busy = true;
        break;
      }
    }
    if (!busy) return p;
  }
  return base;
}
