import path from 'node:path';
import type { DownloadedFile, Row } from './types.ts';
import { loadConfig } from './config.ts';
import { loadSite, loadWorkflow } from './registry.ts';
import { openSession, persistState, pickLoginPage } from './session.ts';
import { authGuard, awaitInteractiveLogin } from './authGuard.ts';
import { buildContext } from './context.ts';
import { createSink, type Sink } from './sink.ts';
import { RunLog, runId } from './log.ts';
import { resolveMonth, REPO_ROOT } from './paths.ts';
import { noDownloads, BroError } from './errors.ts';

export interface RunManifest {
  site: string;
  workflow: string;
  kind: string;
  month: string;
  sink: string;
  location: string;
  files: DownloadedFile[];
  /** present for `read`-mode workflows: the scraped rows (JSON) instead of shipped files. */
  rows?: Row[];
  count: number;
  runLog: string;
}

export interface RunOptions {
  siteId: string;
  workflowName: string;
  cliParams: Record<string, string>;
  month?: string;
  dateStamp?: string;
  headed?: boolean;
  dryRun?: boolean;
  /** ISO stamp supplied by the CLI (Date is created at the process entrypoint, not in lib) */
  stampIso: string;
  now: Date;
  mirror: boolean;
}

export async function runWorkflow(opts: RunOptions): Promise<RunManifest> {
  const site = loadSite(opts.siteId);
  const wf = await loadWorkflow(opts.siteId, opts.workflowName);
  const cfg = loadConfig();
  const { year, month, ym } = resolveMonth(opts.month, opts.now);
  const defaultDateStamp = opts.dateStamp && /^\d{4}-\d{2}-\d{2}$/.test(opts.dateStamp) ? opts.dateStamp : undefined;

  // assemble params: injected month fields + declared defaults + CLI overrides
  const params: Record<string, string> = { year, month, ym, ...opts.cliParams };
  for (const p of wf.params ?? []) {
    if (params[p.name] === undefined && p.default !== undefined) params[p.name] = p.default;
    if (p.required && params[p.name] === undefined) {
      throw new BroError('bad-args', `workflow "${opts.workflowName}" requires --${p.name}`, {
        detail: { param: p.name },
      });
    }
  }

  const log = new RunLog(runId(opts.stampIso, opts.siteId, opts.workflowName), { mirror: opts.mirror });
  log.line('start', { site: opts.siteId, workflow: opts.workflowName, kind: wf.kind, month: ym, dryRun: !!opts.dryRun });

  // Per-(source, year, month) sink factory (cached): a multi-account login files each account under
  // its own source folder, and a multi-month backfill files each statement under its own month
  // folder -- all from ONE run. Sinks are cheap to construct (folder resolution is lazy), so cache.
  const sinkCache = new Map<string, Sink>();
  const sinkFor = (source: string, y: string, m: string): Sink | null => {
    if (opts.dryRun) return null;
    const key = `${source}/${y}/${m}`;
    let s = sinkCache.get(key);
    if (!s) {
      s = createSink(cfg, source, y, m);
      sinkCache.set(key, s);
    }
    return s;
  };
  const session = await openSession(site, { channel: cfg.browserChannel, headed: opts.headed });
  // A live session can have a non-site tab first (e.g. Chrome's chrome://signin intercept bubble):
  // drive the tab already on the site's domain, else the first, else a new one.
  const page = pickLoginPage(session.context.pages(), site) ?? (await session.context.newPage());
  const consoleErrors: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error') consoleErrors.push(m.text());
  });

  try {
    if (site.interactive) {
      await awaitInteractiveLogin(page, site, (m, e) => log.line(m, e));
    } else {
      await authGuard(page, site);
    }
    log.line('authed', { url: page.url() });

    const tmpDir = path.join(REPO_ROOT, '.bro', 'tmp', runId(opts.stampIso, opts.siteId, opts.workflowName));
    const ctx = buildContext({
      page,
      context: session.context,
      site,
      params,
      sinkFor,
      defaultSource: site.source,
      defaultYear: year,
      defaultMonth: month,
      defaultDateStamp,
      log,
      tmpDir,
      browserChannel: cfg.browserChannel,
      downloads: session.downloads,
    });
    const result = await wf.run(ctx);

    const minExpected = wf.minExpected ?? 1;
    if (result.length < minExpected) {
      throw noDownloads(opts.siteId, opts.workflowName, result.length, minExpected);
    }

    // read-mode: return scraped rows (JSON), nothing shipped to the sink.
    if (wf.mode === 'read') {
      const rows = result as Row[];
      log.line('done', { rows: rows.length });
      return {
        site: opts.siteId,
        workflow: opts.workflowName,
        kind: wf.kind,
        month: ym,
        sink: 'none(read)',
        location: `(read — ${rows.length} rows)`,
        files: [],
        rows,
        count: rows.length,
        runLog: log.file,
      };
    }

    const files = result as DownloadedFile[];
    if (!opts.dryRun && site.browser !== 'persistent' && !site.public) await persistState(site, session.context, opts.stampIso);
    log.line('done', { count: files.length });

    return {
      site: opts.siteId,
      workflow: opts.workflowName,
      kind: wf.kind,
      month: ym,
      sink: opts.dryRun ? 'none(dry-run)' : (sinkCache.values().next().value?.kind ?? cfg.sink),
      location: opts.dryRun
        ? '(dry-run — nothing shipped)'
        : [...new Set([...sinkCache.values()].map((s) => s.location()))].join('; ') ||
          `(no files; base source ${site.source})`,
      files,
      count: files.length,
      runLog: log.file,
    };
  } catch (err) {
    // capture failure artifacts so an agent can diagnose without a human
    try {
      await page.screenshot({ path: log.artifact('failure.png'), fullPage: true });
    } catch {
      /* page may be gone */
    }
    if (consoleErrors.length) log.line('console-errors', { errors: consoleErrors.slice(0, 20) });
    log.line('error', { message: err instanceof Error ? err.message : String(err) });
    throw err;
  } finally {
    await session.close();
  }
}
