import { describe, it, expect } from 'vitest';
import http from 'node:http';
import { WebSocketServer } from './testWsServer.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pickTab, resolveLive, pidAlive, PageCDP, listTabs, captureResponses, uploadFiles, type TabInfo } from './page.ts';
import { detachedArgv, startDetached, DETACHED_ENV } from './detach.ts';
import { pickLoginPage } from './session.ts';
import { loadSite, listSites } from './registry.ts';
import { BroError } from './errors.ts';

const tab = (id: string, url: string): TabInfo => ({ id, type: 'page', url, title: '' });

describe('pickTab', () => {
  const tabs = [tab('AAA111', 'https://login.portal.example/login'), tab('BBB222', 'https://www.example.org/'), tab('CCC333', 'https://news.example.net/a')];

  it('picks by id, id prefix, or unique URL substring', () => {
    expect(pickTab(tabs, 'BBB222').id).toBe('BBB222');
    expect(pickTab(tabs, 'CCC').id).toBe('CCC333');
    expect(pickTab(tabs, 'portal.example').id).toBe('AAA111');
  });

  it("defaults to the single tab on the site's own domain (subdomains tie together)", () => {
    expect(pickTab(tabs, undefined, ['https://members.portal.example/']).id).toBe('AAA111');
  });

  it('refuses to guess between several candidates and lists them', () => {
    const two = [...tabs, tab('DDD444', 'https://members.portal.example/directory')];
    expect(() => pickTab(two, undefined, ['https://members.portal.example/'])).toThrow(/2 tabs/);
    expect(() => pickTab(two, 'portal.example')).toThrow(/matches 2 tabs/);
    expect(() => pickTab(tabs, undefined, ['about:blank'])).toThrow(/3 tabs open/);
    try {
      pickTab(tabs, 'nope');
    } catch (e) {
      expect((e as BroError).detail?.['tabs']).toHaveLength(3);
    }
  });

  it('uses the only tab when there is one', () => {
    expect(pickTab([tabs[1]!], undefined, ['about:blank']).id).toBe('BBB222');
  });
});

describe('resolveLive', () => {
  const sess = { site: 'x', port: 9333, pid: 4242, startedAt: '' };

  it('returns a session whose host pid is alive and port answers', async () => {
    const live = await resolveLive('x', { get: () => sess, alive: () => true, probe: async () => 'ws://x' });
    expect(live.port).toBe(9333);
  });

  it('treats a dead host pid as no session even if the port answers (another browser took it)', async () => {
    await expect(resolveLive('x', { get: () => sess, alive: () => false, probe: async () => 'ws://x' })).rejects.toMatchObject({
      kind: 'no-session',
      hint: 'bro session start x --detach',
    });
  });

  it('treats a closed port or a missing row as no session', async () => {
    await expect(resolveLive('x', { get: () => sess, alive: () => true, probe: async () => null })).rejects.toMatchObject({ kind: 'no-session' });
    await expect(resolveLive('x', { get: () => undefined })).rejects.toMatchObject({ kind: 'no-session' });
  });

  it('resolves a legacy row whose browser bound only [::1] and reports that host', async () => {
    const live = await resolveLive('x', { get: () => sess, alive: () => true, probe: async (_p, h) => (h === '::1' ? 'ws://v6' : null) });
    expect(live.host).toBe('::1');
  });

  it('honours a recorded host and ignores another browser on the other family', async () => {
    const v6 = { ...sess, host: '::1' };
    await expect(
      resolveLive('x', { get: () => v6, alive: () => true, probe: async (_p, h) => (h === '127.0.0.1' ? 'ws://other' : null) }),
    ).rejects.toMatchObject({ kind: 'no-session' });
  });
});

describe('pidAlive', () => {
  it('is true for this process and false for nonsense pids', () => {
    expect(pidAlive(process.pid)).toBe(true);
    expect(pidAlive(0)).toBe(false);
    expect(pidAlive(-5)).toBe(false);
  });
});

describe('detachedArgv', () => {
  it('always launches `session start <site>`, never the caller\'s verb (no recursive bro open)', () => {
    expect(detachedArgv('scratch', ['node', '/x/bin/bro.mjs', 'open', 'https://e.test/', '--json'], ['--no-warnings'], false)).toEqual([
      '--no-warnings',
      '/x/bin/bro.mjs',
      'session',
      'start',
      'scratch',
    ]);
  });

  it('passes only the subcommand in SEA mode', () => {
    expect(detachedArgv('a', ['bim-bro.exe', 'bim-bro.exe', 'session', 'start', 'a', '--detach'], [], true)).toEqual(['session', 'start', 'a']);
  });

  it('refuses to detach again from inside a detached host', async () => {
    process.env[DETACHED_ENV] = '1';
    try {
      await expect(startDetached('scratch')).rejects.toThrow(/recurse/);
    } finally {
      delete process.env[DETACHED_ENV];
    }
  });
});

describe('pickLoginPage', () => {
  const p = (url: string) => ({ url: () => url });
  it("reuses a restored tab on the site's domain instead of the first tab", () => {
    const pages = [p('https://other.example.com/'), p('https://login.portal.example/login')];
    expect(pickLoginPage(pages, { homeUrl: 'https://members.portal.example/', loginUrl: 'https://members.portal.example/' })!.url()).toContain('login.portal.example');
  });
  it('falls back to the first tab, or none', () => {
    expect(pickLoginPage([p('https://a.test/')], { homeUrl: 'https://b.test/', loginUrl: 'https://b.test/' })!.url()).toBe('https://a.test/');
    expect(pickLoginPage([], { homeUrl: 'https://b.test/', loginUrl: 'https://b.test/' })).toBeUndefined();
  });
});

describe('built-in scratch site', () => {
  it('loads without a site.json and is listed', () => {
    const s = loadSite('scratch');
    expect(s).toMatchObject({ id: 'scratch', public: true, browser: 'persistent', headed: true });
    expect(listSites({ builtins: true })).toContain('scratch');
    expect(listSites()).not.toContain('scratch');
  });
});

describe('PageCDP against a fake CDP target', () => {
  it('evaluates, surfaces page exceptions, and captures matching response bodies', async () => {
    const srv = await WebSocketServer.start((msg, send) => {
      const { id, method, params } = msg as { id: number; method: string; params: Record<string, unknown> };
      if (method === 'Runtime.evaluate') {
        if (String(params['expression']).includes('throw'))
          return send({ id, result: { result: {}, exceptionDetails: { text: 'Uncaught', exception: { description: 'Error: boom' } } } });
        return send({ id, result: { result: { value: 42 } } });
      }
      if (method === 'Network.enable') {
        send({ id, result: {} });
        send({ method: 'Network.responseReceived', params: { requestId: 'r1', response: { url: 'https://x.test/api/v1/dir?a=1', status: 200, mimeType: 'application/json' } } });
        send({ method: 'Network.responseReceived', params: { requestId: 'r2', response: { url: 'https://x.test/other', status: 200, mimeType: 'text/html' } } });
        send({ method: 'Network.loadingFinished', params: { requestId: 'r1' } });
        send({ method: 'Network.loadingFinished', params: { requestId: 'r2' } });
        return;
      }
      if (method === 'Network.getResponseBody') return send({ id, result: { body: '[{"name":"A"}]', base64Encoded: false } });
      send({ id, result: {} });
    });
    try {
      const cdp = await PageCDP.connect({ ...tab('T', 'https://x.test/'), webSocketDebuggerUrl: srv.url });
      expect(await cdp.evaluate('6*7')).toBe(42);
      await expect(cdp.evaluate('throw 1')).rejects.toMatchObject({ kind: 'page-error', message: 'Error: boom' });
      const rows = await captureResponses(cdp, '/api/v1/dir', { reload: false, waitMs: 300 });
      expect(rows).toEqual([{ url: 'https://x.test/api/v1/dir?a=1', status: 200, mimeType: 'application/json', body: [{ name: 'A' }] }]);
      cdp.close();
    } finally {
      await srv.stop();
    }
  });

  it('listTabs keeps only page targets', async () => {
    const server = http.createServer((req, res) => {
      res.end(JSON.stringify([tab('1', 'https://a.test/'), { id: '2', type: 'service_worker', url: 'x', title: '' }]));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as { port: number }).port;
    try {
      expect((await listTabs(port)).map((t) => t.id)).toEqual(['1']);
    } finally {
      server.close();
    }
  });
});

describe('uploadFiles against a fake CDP target', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro-upload-'));
  const a = path.join(dir, 'a.png');
  const b = path.join(dir, 'b.png');
  fs.writeFileSync(a, 'x');
  fs.writeFileSync(b, 'y');

  /** fake page: `input` = what document.querySelector finds; `chooser` = what a click opens. */
  async function fakePage(page: { input?: { type: string; multiple: boolean } | null; chooser?: { mode: string } | null }) {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const srv = await WebSocketServer.start((msg, send) => {
      const { id, method, params } = msg as { id: number; method: string; params: Record<string, unknown> };
      calls.push({ method, params });
      if (method === 'Runtime.evaluate') {
        if (String(params['expression']).startsWith('document.querySelector'))
          return send({ id, result: { result: page.input ? { type: 'object', objectId: 'obj-1' } : { type: 'object', subtype: 'null' } } });
        return send({ id, result: { result: { value: { x: 10, y: 20 } } } }); // CENTER_JS for --click
      }
      if (method === 'Runtime.callFunctionOn') return send({ id, result: { result: { value: page.input } } });
      send({ id, result: {} });
      if (method === 'Input.dispatchMouseEvent' && params['type'] === 'mouseReleased' && page.chooser)
        send({ method: 'Page.fileChooserOpened', params: { frameId: 'f', mode: page.chooser.mode, backendNodeId: 77 } });
    });
    const cdp = await PageCDP.connect({ ...tab('T', 'https://x.test/'), webSocketDebuggerUrl: srv.url });
    return { cdp, calls, stop: async () => (cdp.close(), srv.stop()) };
  }

  it('sets absolute paths on a (possibly hidden) file input via DOM.setFileInputFiles', async () => {
    const f = await fakePage({ input: { type: 'file', multiple: true } });
    try {
      const r = await uploadFiles(f.cdp, 'input[type=file]', [a, path.relative(process.cwd(), b)]);
      expect(r).toEqual({ files: [a, b], via: 'input' });
      expect(f.calls.find((c) => c.method === 'DOM.setFileInputFiles')?.params).toEqual({ files: [a, b], objectId: 'obj-1' });
      expect(f.calls.some((c) => c.method === 'Input.dispatchMouseEvent')).toBe(false);
    } finally {
      await f.stop();
    }
  });

  it('refuses a non-file element, a missing element, several files on a single input, and missing files', async () => {
    const notFile = await fakePage({ input: { type: 'button', multiple: false } });
    try {
      await expect(uploadFiles(notFile.cdp, 'button', [a])).rejects.toMatchObject({ kind: 'bad-args', message: /not an <input type=file>/ });
    } finally {
      await notFile.stop();
    }
    const single = await fakePage({ input: { type: 'file', multiple: false } });
    try {
      await expect(uploadFiles(single.cdp, 'input', [a, b])).rejects.toMatchObject({ kind: 'bad-args', message: /takes one file/ });
      await expect(uploadFiles(single.cdp, 'input', [path.join(dir, 'nope.png')])).rejects.toMatchObject({ kind: 'bad-args', message: /file not found/ });
      expect(single.calls.some((c) => c.method === 'DOM.setFileInputFiles')).toBe(false);
    } finally {
      await single.stop();
    }
    const none = await fakePage({ input: null });
    try {
      await expect(uploadFiles(none.cdp, '#missing', [a])).rejects.toMatchObject({ kind: 'not-found' });
    } finally {
      await none.stop();
    }
  });

  it('--click: intercepts the file chooser the button opens and fills it (no native dialog)', async () => {
    const f = await fakePage({ chooser: { mode: 'selectMultiple' } });
    try {
      const r = await uploadFiles(f.cdp, undefined, [a, b], { click: 'button.upload' });
      expect(r).toEqual({ files: [a, b], via: 'filechooser', mode: 'selectMultiple' });
      const order = f.calls.map((c) => c.method);
      expect(order.indexOf('Page.setInterceptFileChooserDialog')).toBeLessThan(order.indexOf('Input.dispatchMouseEvent'));
      expect(f.calls.find((c) => c.method === 'DOM.setFileInputFiles')?.params).toEqual({ files: [a, b], backendNodeId: 77 });
      // interception is switched off again so a later human click gets the normal dialog
      expect(f.calls.filter((c) => c.method === 'Page.setInterceptFileChooserDialog').map((c) => c.params['enabled'])).toEqual([true, false]);
    } finally {
      await f.stop();
    }
  });

  it('--click: a click that opens no chooser is a retriable not-found; a single chooser refuses two files', async () => {
    const f = await fakePage({ chooser: null });
    try {
      await expect(uploadFiles(f.cdp, undefined, [a], { click: 'button', waitMs: 200 })).rejects.toMatchObject({ kind: 'not-found', retriable: true });
    } finally {
      await f.stop();
    }
    const s = await fakePage({ chooser: { mode: 'selectSingle' } });
    try {
      await expect(uploadFiles(s.cdp, undefined, [a, b], { click: 'button' })).rejects.toMatchObject({ kind: 'bad-args' });
      expect(s.calls.some((c) => c.method === 'DOM.setFileInputFiles')).toBe(false);
    } finally {
      await s.stop();
    }
  });
});
