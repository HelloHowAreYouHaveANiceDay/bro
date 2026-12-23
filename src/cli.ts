#!/usr/bin/env -S npx tsx
import fs from 'node:fs';
import { BroError } from './lib/errors.ts';
import { LEGACY_VERBS, parseCliVerb, warnLegacyVerb } from './lib/verbs.ts';
import { loadConfig } from './lib/config.ts';
import { listSites, listWorkflows, loadSite, loadWorkflow } from './lib/registry.ts';
import { authMetaPath, authPath, profileDir } from './lib/paths.ts';
import { recordFlow } from './lib/codegen.ts';
import { authCapture } from './lib/auth.ts';
import { scaffoldWorkflow } from './lib/scaffold.ts';
import { runWorkflow } from './lib/runner.ts';
import { awaitInteractiveLogin, DEFAULT_INTERACTIVE_LOGIN_TIMEOUT_MS } from './lib/authGuard.ts';
import { readSessions, setSession, removeSession, getSession, sessionEndpoint, probeCDPHost, CDP_HOSTS } from './lib/sessions.ts';
import { startDetached, liveSession } from './lib/detach.ts';
import { hostSession } from './lib/sessionHost.ts';
import { pidAlive } from './lib/page.ts';
import { openUrl, pageAction } from './lib/pageActions.ts';
import { chromium } from 'playwright';

import { warnRawDeprecated } from './lib/human.ts';
interface Args {
  _: string[];
  json: boolean;
  headed: boolean;
  detach: boolean;
  reload: boolean;
  full: boolean;
  yolo: boolean;
  typos: boolean;
  dryRun: boolean;
  month?: string;
  dateStamp?: string;
  kind?: string;
  params: Record<string, string>;
}

function parseArgs(argv: string[]): Args {
  const out: Args = { _: [], json: false, headed: false, detach: false, reload: false, full: false, yolo: false, typos: false, dryRun: false, params: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '-n') {
      // `bro search <query> -n 5` (the only short flag)
      out.params['n'] = argv[++i] ?? '';
      continue;
    }
    if (!a.startsWith('--')) {
      out._.push(a);
      continue;
    }
    const body = a.slice(2);
    const eq = body.indexOf('=');
    const key = eq === -1 ? body : body.slice(0, eq);
    const inlineVal = eq === -1 ? undefined : body.slice(eq + 1);
    if (key === 'json') out.json = true;
    else if (key === 'headed') out.headed = true;
    else if (key === 'detach') out.detach = true;
    else if (key === 'reload') out.reload = true;
    else if (key === 'full') out.full = true;
    else if (key === 'raw') {
      warnRawDeprecated();
      out.yolo = true;
    } else if (key === 'yolo') out.yolo = true;
    else if (key === 'typos') out.typos = true;
    else if (key === 'dry-run') out.dryRun = true;
    else if (key === 'month') out.month = inlineVal ?? argv[++i];
    else if (key === 'date-stamp') out.dateStamp = inlineVal ?? 'today';
    else if (key === 'kind') out.kind = inlineVal ?? argv[++i];
    else if (key === 'resolve') out.params['resolve'] = 'true'; // bool flag: never eat the next arg
    else if (key === 'check') out.params['check'] = 'true'; // bool flag (browser install --check)
    else out.params[key] = inlineVal ?? argv[++i] ?? '';
  }
  return out;
}

function emit(args: Args, ok: boolean, payload: Record<string, unknown>): void {
  if (args.json) {
    process.stdout.write(JSON.stringify(ok ? { ok, result: payload } : { ok, error: payload }, null, 2) + '\n');
  }
}

function localDateStamp(now: Date): string {
  const year = String(now.getFullYear());
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const args = parseArgs(argv);
  const parsed = parseCliVerb(args._);
  { const f = args._[0] ?? ''; const g = args._[1] ?? ''; const modern = ({ session: ['list', 'launch', 'quit'], page: ['open', 'exec'], auth: ['login'] } as Record<string, string[]>)[f]; if (Object.prototype.hasOwnProperty.call(LEGACY_VERBS, f) && !modern?.includes(g)) warnLegacyVerb(f); }
  const verb = parsed.verb;
  const [a, b, pageArg] = parsed.rest;
  const dryRun = args.dryRun || parsed.dryRun;
  const stampIso = new Date().toISOString().replace(/[:.]/g, '-');
  const now = new Date();
  const cfg = loadConfig();

  switch (verb) {
    case 'auth.login': {
      if (!a) throw new BroError('bad-args', 'usage: bro auth login <site>');
      const site = loadSite(a);
      await authCapture(site, cfg.browserChannel, new Date().toISOString());
      const res = { site: site.id, authFile: authPath(site.id) };
      if (!args.json) process.stderr.write(`Saved auth for ${site.id}.\n`);
      emit(args, true, res);
      return 0;
    }

    case 'record': {
      if (!a || !b) throw new BroError('bad-args', 'usage: bro record <site> <workflow>');
      const site = loadSite(a);
      const file = recordFlow(site, b, cfg.browserChannel);
      if (!args.json) process.stderr.write(`Recorded transcript: ${file}\n`);
      emit(args, true, { site: site.id, workflow: b, recordedFile: file });
      return 0;
    }

    case 'new': {
      if (!a || !b) throw new BroError('bad-args', 'usage: bro new <site> <workflow> --kind <kind>');
      if (!args.kind) throw new BroError('bad-args', 'bro new requires --kind <kind>');
      loadSite(a); // validate site exists
      const file = scaffoldWorkflow(a, b, args.kind);
      if (!args.json) process.stderr.write(`Scaffolded ${file}\n`);
      emit(args, true, { site: a, workflow: b, kind: args.kind, file });
      return 0;
    }

    case 'workflow.run': {
      if (!a || !b) throw new BroError('bad-args', `usage: bro workflow run <site> <workflow> [--dry-run] [--month YYYY-MM] [--date-stamp[=YYYY-MM-DD]]`);
      const manifest = await runWorkflow({
        siteId: a,
        workflowName: b,
        cliParams: args.params,
        month: args.month,
        dateStamp: args.dateStamp === 'today' ? localDateStamp(now) : args.dateStamp,
        headed: args.headed,
        dryRun,
        stampIso,
        now,
        mirror: !args.json,
      });
      if (!args.json) {
        process.stderr.write(`\n${verb} ${a}/${b} (${manifest.month}) -> ${manifest.location}\n`);
        for (const f of manifest.files) {
          process.stderr.write(`  ${f.status}  ${f.name} (${f.bytes} bytes)\n`);
        }
        process.stderr.write(`  ${manifest.count} file(s)\n`);
      }
      emit(args, true, (dryRun ? { ...manifest, dry_run: true } : manifest) as unknown as Record<string, unknown>);
      return 0;
    }

    case 'workflow.run-all': {
      if (!args.kind) throw new BroError('bad-args', 'usage: bro workflow run-all --kind <kind> [--month YYYY-MM]');
      const summary: Array<Record<string, unknown>> = [];
      let anyFailed = false;
      for (const siteId of listSites()) {
        if (siteId === '_example') continue;
        for (const wfName of listWorkflows(siteId)) {
          let wfKind: string;
          try {
            wfKind = (await loadWorkflow(siteId, wfName)).kind;
          } catch {
            continue;
          }
          if (wfKind !== args.kind) continue;
          try {
            const m = await runWorkflow({
              siteId,
              workflowName: wfName,
              cliParams: {},
              month: args.month,
              headed: args.headed,
              dryRun,
              stampIso,
              now,
              mirror: !args.json,
            });
            summary.push({ site: siteId, workflow: wfName, status: 'ok', count: m.count });
            if (!args.json) process.stderr.write(`-> ${siteId}/${wfName}  OK (${m.count} files)\n`);
          } catch (err) {
            anyFailed = true;
            const e = err instanceof BroError ? err.toEnvelope() : { kind: 'internal', message: String(err) };
            const label = e['kind'] === 'auth-expired' ? 'AUTH EXPIRED (skipped)' : `ERROR (${e['kind']})`;
            summary.push({ site: siteId, workflow: wfName, status: 'skipped', error: e });
            if (!args.json) process.stderr.write(`-> ${siteId}/${wfName}  ${label}\n`);
          }
        }
      }
      const result = dryRun ? { summary, dry_run: true } : { summary };
      emit(args, !anyFailed, anyFailed ? { kind: 'partial', message: 'one or more sites skipped/failed', ...result } : result);
      return anyFailed ? 1 : 0;
    }

    case 'site.list': {
      const sites = listSites({ builtins: true }).map((id) => {
        let mode: string | undefined;
        try {
          mode = loadSite(id).browser;
        } catch {
          /* site config unreadable */
        }
        const present = mode === 'persistent' ? fs.existsSync(profileDir(id)) : fs.existsSync(authPath(id));
        let auth: Record<string, unknown> = { present, ...(mode ? { mode } : {}) };
        try {
          auth = { ...auth, ...JSON.parse(fs.readFileSync(authMetaPath(id), 'utf8')) };
        } catch {
          /* no meta yet */
        }
        return { site: id, workflows: listWorkflows(id), auth };
      });
      if (!args.json) {
        for (const s of sites) {
          const a2 = s.auth as { present?: boolean; capturedAt?: string; refreshedAt?: string };
          const fresh = a2.present ? a2.refreshedAt || a2.capturedAt || 'unknown' : 'NO AUTH';
          process.stderr.write(`${s.site}  [auth: ${fresh}]  workflows: ${s.workflows.join(', ') || '(none)'}\n`);
        }
      }
      emit(args, true, { sites });
      return 0;
    }

    case 'describe': {
      const doc = capabilityDoc();
      emit(args, true, doc);
      if (!args.json) process.stdout.write(JSON.stringify(doc, null, 2) + '\n');
      return 0;
    }

    case 'session.launch':
    case 'session.quit': {
      const sub = verb === 'session.launch' ? 'start' : 'stop';
      const siteId = a;
      if (sub === 'start') {
        if (!siteId) throw new BroError('bad-args', 'usage: bro session launch <site> [--detach]');
        const site = loadSite(siteId);
        if (args.detach) {
          const r = await startDetached(siteId);
          if (!args.json)
            process.stderr.write(
              `[bro] session for ${siteId} is LIVE on CDP port ${r.port} (${r.status}, detached pid ${r.pid}).\n` +
                `      It survives this shell; end it with \`bro session quit ${siteId}\`. Log: ${r.log}\n`,
            );
          emit(args, true, { ...r });
          return 0;
        }
        const existing = await liveSession(siteId);
        if (existing) {
          if (!args.json) process.stderr.write(`[bro] session for ${siteId} is already LIVE on CDP port ${existing.port}.\n`);
          emit(args, true, { site: siteId, port: existing.port, pid: existing.pid, status: 'already-running' });
          return 0;
        }
        await hostSession(site, cfg.browserChannel, (port) => {
          if (!args.json)
            process.stderr.write(
              `\n[bro] session for ${siteId} is LIVE on CDP port ${port}.\n` +
                `      Run workflows with \`bro workflow run ${siteId} <workflow>\` (they attach, they don't close).\n` +
                `      Leave this process running; end it with \`bro session quit ${siteId}\` or Ctrl-C.\n`,
            );
          emit(args, true, { site: siteId, port, status: 'live' });
        });
        return 0;
      }
      if (sub === 'stop') {
        if (!siteId) throw new BroError('bad-args', 'usage: bro session quit <site>');
        const live = getSession(siteId);
        if (!live) {
          if (!args.json) process.stderr.write(`no live session for ${siteId}\n`);
          emit(args, true, { site: siteId, status: 'not-running' });
          return 0;
        }
        // Only close the browser on that port if THIS site's host is still running: a stale row's port
        // may now belong to another site's session, which must not be closed.
        // A row is ours only while its host pid runs AND its port answers; otherwise it is stale (the
        // port may be another site's browser, the pid may be reused) and we just drop the row.
        const ep = pidAlive(live.pid) ? await sessionEndpoint(live) : null;
        const ours = !!ep;
        if (ep) {
          // A legacy row (no recorded host) on a port where BOTH loopback families answer is two
          // browsers sharing a port number: we cannot tell which is ours, so skip the CDP close and
          // let the host pid's SIGTERM handler close its own context.
          let ambiguous = false;
          if (!live.host) {
            const answering = await Promise.all(CDP_HOSTS.map((h) => probeCDPHost(live.port, h, 800)));
            ambiguous = answering.filter(Boolean).length > 1;
          }
          if (!ambiguous) {
            try {
              const b = await chromium.connectOverCDP(ep.http);
              await b.close();
            } catch {
              /* fall through to pid kill */
            }
          }
          try {
            process.kill(live.pid);
          } catch {
            /* already gone */
          }
        }
        removeSession(siteId);
        if (!args.json) process.stderr.write(`stopped session for ${siteId}\n`);
        emit(args, true, { site: siteId, status: ours ? 'stopped' : 'stale-removed' });
        return 0;
      }
      throw new BroError('bad-args', 'usage: bro session launch|quit <site>');
    }

    case 'page.open': {
      // `bro page open <url> [--site <id>]` defaults to the built-in scratch browser.
      const r = await openUrl(a ?? '', args.params['site'] || 'scratch');
      if (!args.json) process.stderr.write(`[bro] opened ${r['url']} in ${r['site']} (tab ${r['tab']}). Next: bro page exec ${r['site']} text --tab ${r['tab']}\n`);
      emit(args, true, r);
      return 0;
    }

    case 'page.exec': {
      // `bro page exec <site> <action> [arg] [--tab <id|url-substr>]` drives a LIVE session tab.
      const action = b ?? '';
      const r = await pageAction(a ?? '', action, pageArg, {
        tab: args.params['tab'],
        wait: args.params['wait'] ? Number(args.params['wait']) : undefined,
        max: args.params['max'] ? Number(args.params['max']) : undefined,
        reload: args.reload,
        full: args.full,
        yolo: args.yolo,
        typos: args.typos,
        out: args.params['out'],
        click: args.params['click'],
        files: parsed.rest.slice(3),
      });
      emit(args, true, r);
      if (!args.json) {
        if (action === 'text') process.stdout.write(String(r['text'] ?? '') + '\n');
        else if (action === 'eval') process.stdout.write((typeof r['value'] === 'string' ? (r['value'] as string) : JSON.stringify(r['value'])) + '\n');
        else if (action === 'tabs') for (const t of r['tabs'] as Array<{ id: string; url: string }>) process.stdout.write(`${t.id}  ${t.url}\n`);
        else process.stdout.write(JSON.stringify(r) + '\n');
      }
      return 0;
    }

    case 'read': {
      const { readPage } = await import('./lib/read.ts');
      const out = await readPage(parsed.rest[0] ?? '');
      emit(args, true, out);
      if (!args.json) process.stdout.write(out.text + '\n');
      return 0;
    }
    case 'search': {
      // `bro search <query...> [--engine ddg|bing|google|brave[,..]] [-n N] [--max-wait ms] [--resolve] [--json]`
      const { search, parseEngines } = await import('./lib/search/search.ts');
      const query = parsed.rest.join(' ');
      const n = args.params['n'] !== undefined ? Number(args.params['n']) : undefined;
      const maxWait = args.params['max-wait'] !== undefined ? Number(args.params['max-wait']) : undefined;
      const out = await search(query, {
        engines: parseEngines(args.params['engine']),
        n,
        maxWaitMs: maxWait,
        resolve: 'resolve' in args.params,
        saveHtmlDir: process.env.BRO_SEARCH_SAVE_HTML || undefined,
      });
      emit(args, true, out as unknown as Record<string, unknown>);
      if (!args.json) {
        process.stdout.write(`# ${out.engine}: ${out.query}  (${out.results.length} results, ${out.timing.total_ms} ms)\n`);
        for (const s of out.skipped) process.stdout.write(`# skipped ${s.engine}: ${s.reason}${s.retry_after !== undefined ? ` (retry after ${s.retry_after}s)` : ''}\n`);
        for (const r of out.results) {
          process.stdout.write(`${r.rank}. ${r.title}\n   ${r.url}${r.resolved === false ? '  (unresolved redirect)' : ''}\n${r.snippet ? `   ${r.snippet}\n` : ''}`);
        }
      }
      return 0;
    }

    case 'ask': {
      // `bro ask <prompt...> [--engine perplexity|brave-ask|bing-copilot|google-ai-mode[,..]] [--max-wait ms] [--json]`
      const { ask, parseAskEngines } = await import('./lib/ask/ask.ts');
      const prompt = parsed.rest.join(' ');
      const maxWait = args.params['max-wait'] !== undefined ? Number(args.params['max-wait']) : undefined;
      const out = await ask(prompt, {
        engines: parseAskEngines(args.params['engine']),
        maxWaitMs: maxWait,
        saveHtmlDir: process.env.BRO_ASK_SAVE_HTML || undefined,
      });
      emit(args, true, out as unknown as Record<string, unknown>);
      if (!args.json) {
        process.stdout.write(`# ${out.engine}: ${out.prompt}  (${out.answer.chars} chars, ${out.citations.length} citations, ${out.timing.total_ms} ms${out.answer.complete ? '' : ', cut at the deadline'})\n`);
        for (const s of out.skipped) process.stdout.write(`# skipped ${s.engine}: ${s.reason}${s.retry_after !== undefined ? ` (retry after ${s.retry_after}s)` : ''}\n`);
        process.stdout.write(`\n${out.answer.text}\n\n`);
        for (const c of out.citations) process.stdout.write(`[${c.ord}] ${c.title || c.domain}\n    ${c.url}${c.resolved === false ? '  (unresolved redirect)' : ''}  (${c.surface})\n`);
      }
      return 0;
    }

    case 'browser.list': {
      const { browserList } = await import('./lib/browsers.ts');
      const { activeDriver, driverChromiumExecutables } = await import('./lib/playwright.ts');
      const out = browserList({ activeDriver: activeDriver(), driverExecutables: driverChromiumExecutables() });
      emit(args, true, out);
      if (!args.json) {
        for (const br of out['browsers'] as Array<Record<string, unknown>>) {
          const tag = br['source'] === 'playwright' ? `  [${(br['usedBy'] as string[]).join(',') || 'unused by this bro (stale)'}]` : '';
          process.stderr.write(`${String(br['channel']).padEnd(14)} ${String(br['version'] ?? '?').padEnd(16)} ${String(br['source']).padEnd(10)} ${br['executablePath']}${tag}\n`);
        }
        const pub = out['publicChannel'] as Record<string, unknown>;
        process.stderr.write(`public/scratch launches use: ${pub['channel']}${pub['executablePath'] ? ` (${pub['executablePath']})` : ''} [${pub['reason']}]\n`);
      }
      return 0;
    }

    case 'browser.install': {
      const which = a ?? '';
      if (which !== 'chrome') throw new BroError('bad-args', 'usage: bro browser install chrome [--check]', { detail: { available: ['chrome'] } });
      const { installChrome } = await import('./lib/browsers.ts');
      const r = await installChrome({ check: args.params['check'] === 'true' });
      emit(args, true, r as unknown as Record<string, unknown>);
      if (!args.json) {
        if (r.status === 'installed' || r.status === 'already-installed') process.stderr.write(`Chrome ${r.status}: ${r.browser?.executablePath} (${r.browser?.version ?? '?'})\n`);
        else process.stderr.write(`${r.status}: ${JSON.stringify(r.plan, null, 2)}\n`);
      }
      return 0;
    }

    case 'session.list': {
      const { sessionBrowserInfo } = await import('./lib/browsers.ts');
      const all = readSessions();
      const rows: Array<Record<string, unknown>> = [];
      for (const [id, sctx] of Object.entries(all)) {
        // LIVE = host pid running AND the port answers CDP. A dead pid on a live port means another
        // site's browser now owns that port: the row is stale, not this site's session.
        const hostAlive = pidAlive(sctx.pid);
        const ep = hostAlive ? await sessionEndpoint(sctx) : null;
        const alive = !!ep;
        const host = ep?.host ?? sctx.host ?? null;
        const browser = sessionBrowserInfo(id, sctx);
        rows.push({ site: id, port: sctx.port, host, pid: sctx.pid, startedAt: sctx.startedAt, alive, hostAlive, browser });
        const brText = browser ? `  ${browser['channel']}${browser['version'] ? ` ${browser['version']}` : ''}` : '';
        if (!args.json) process.stderr.write(`${id}  port ${sctx.port}${host ? ` (${host})` : ''}  ${alive ? 'LIVE' : hostAlive ? 'dead (port closed)' : 'stale (host gone)'}${brText}\n`);
      }
      emit(args, true, { sessions: rows });
      return 0;
    }

    default:
      throw new BroError('bad-args', `unknown verb "${verb ?? ''}"`, {
        hint: 'verbs: auth login, session list|launch|quit, page open|exec, workflow run|run-all, search, read, ask, browser list|install, site list, record, new, describe',
      });
  }
}

function capabilityDoc(): Record<string, unknown> {
  return {
    name: 'bro',
    description: 'general browser workflow runner',
    verbs: [
      { name: 'auth login', args: '<site>', interactive: true, needsHuman: true },
      { name: 'session list', args: '', interactive: false },
      { name: 'session launch', args: '<site> [--detach]', interactive: true, needsHuman: true },
      { name: 'session quit', args: '<site>', interactive: true, needsHuman: true },
      { name: 'page open', args: '<url> [--site <id>]  (default site: built-in scratch, started detached on demand)', interactive: false },
      {
        name: 'page exec',
        args: '<site> tabs|text|eval <js>|goto <url>|click <css>|type <text>|key <Key>|shot <png>|capture <url-substr>|upload <input-css> <file...>|upload --click <button-css> <file...>|close [--tab <id|url-substr>] [--wait ms] [--reload] [--out file] [--full] [--max N]',
        interactive: false,
      },
      { name: 'record', args: '<site> <workflow>', interactive: true, needsHuman: false },
      { name: 'new', args: '<site> <workflow> --kind <kind>', interactive: false },
      { name: 'workflow run', args: '<site> <workflow> [--dry-run] [--month] [--date-stamp[=YYYY-MM-DD]] [--headed]', interactive: false },
      { name: 'workflow run-all', args: '--kind <kind> [--month] [--dry-run]', interactive: false },
      { name: 'read', args: '<https-url>  (public page text, fresh browser)', interactive: false },
      { name: 'search', args: '<query> [--engine ddg|bing|google|brave[,..]] [-n N] [--max-wait ms] [--resolve]  (own tab in the scratch browser; host-wide pacing; a bot check stops that engine)', interactive: false },
      { name: 'ask', args: '<prompt> [--engine perplexity|brave-ask|bing-copilot|google-ai-mode[,..]] [--max-wait ms]  (logged-out AI answer + citations; own scratch tab; AI pacing; a bot check or wall stops that engine)', interactive: false },
      { name: 'browser list', args: '  (installed Chrome/Edge + Playwright Chromium builds; what public launches use)', interactive: false },
      { name: 'browser install', args: 'chrome [--check]  (Mac: unprivileged signed install into ~/Applications; else a needs-human envelope)', interactive: false },
      { name: 'site list', args: '', interactive: false },
      { name: 'describe', args: '', interactive: false },
    ],
    sinks: ['local', 'drive-raw'],
    sites: listSites({ builtins: true }).map((id) => {
      let source = '';
      try {
        source = loadSite(id).source;
      } catch {
        /* skip */
      }
      return { id, source, workflows: listWorkflows(id) };
    }),
  };
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    const envelope =
      err instanceof BroError
        ? err.toEnvelope()
        : { kind: 'internal', message: err instanceof Error ? err.message : String(err), retriable: false, needsHuman: false };
    // JSON envelope always goes to stdout on failure so agents can parse it regardless of --json
    process.stdout.write(JSON.stringify({ ok: false, error: envelope }) + '\n');
    process.stderr.write(`\nbro: ${envelope['kind']}: ${envelope['message']}${envelope['hint'] ? `\n  hint: ${envelope['hint']}` : ''}\n`);
    process.exit(1);
  });
