import { BroError } from './errors.ts';
import type { PageOpts } from './pageActions.ts';

import { warnRawDeprecated } from './human.ts';
export function resolveDateStamp(params: Record<string, unknown>, now: Date): string | undefined {
  const requested = Object.prototype.hasOwnProperty.call(params, 'date-stamp') ? params['date-stamp'] : params.dateStamp;
  if (requested === true) {
    const year = String(now.getFullYear());
    const month = String(now.getMonth() + 1).padStart(2, '0');
    const day = String(now.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }
  return typeof requested === 'string' ? requested : undefined;
}

export function pageOptsFromParams(params: Record<string, unknown>): PageOpts {
  const num = (value: unknown) => (value === undefined || value === null || value === '' ? undefined : Number(value));
  return {
    tab: params.tab ? String(params.tab) : undefined,
    wait: num(params.wait),
    max: num(params.max),
    reload: params.reload === true || params.reload === 'true',
    full: params.full === true || params.full === 'true',
    out: params.out ? String(params.out) : undefined,
    click: params.click ? String(params.click) : undefined,
    files: Array.isArray(params.files)
      ? params.files.map(String)
      : params.files
        ? String(params.files).split(',').map((s) => s.trim()).filter(Boolean)
        : undefined,
    ...(params.yolo === true || params.yolo === 'true' ? { yolo: true } : {}),
    ...(params.raw === true || params.raw === 'true' ? (warnRawDeprecated(), { yolo: true }) : {}),
    ...(params.typos === true || params.typos === 'true' ? { typos: true } : {}),
  };
}

/** Old verb name -> the canonical spaced name that replaced it (describe alias rows + deprecation text). */
export const LEGACY_VERBS: Record<string, string> = {
  list: 'site list', sessions: 'session list', open: 'page open', page: 'page exec',
  run: 'workflow run', test: 'workflow run --dry-run', 'run-all': 'workflow run-all', auth: 'auth login',
  session: 'session launch|quit',
};

/** One stderr line per old-name invocation (stdout stays the JSON envelope). */
export function warnLegacyVerb(old: string): void {
  const next = LEGACY_VERBS[old];
  if (next) process.stderr.write(`bro: \`${old}\` is deprecated, use \`${next}\`\n`);
}

export function canonicalMethod(method: string, params: Record<string, unknown>): { method: string; params: Record<string, unknown> } {
  if (Object.prototype.hasOwnProperty.call(LEGACY_VERBS, method)) warnLegacyVerb(method);
  const aliases: Record<string, string> = {
    list: 'site.list', sessions: 'session.list', open: 'page.open', page: 'page.exec',
    run: 'workflow.run', test: 'workflow.run', 'run-all': 'workflow.run-all', auth: 'auth.login',
  };
  if (method === 'session') {
    const { op, ...rest } = params;
    if (op === 'start') return { method: 'session.launch', params: rest };
    if (op === 'stop') return { method: 'session.quit', params: rest };
    throw new BroError('bad-args', 'session op must be start|stop', { hint: 'bro session launch <site> --detach | bro session quit <site>' });
  }
  if (method === 'test') return { method: 'workflow.run', params: { ...params, 'dry-run': true } };
  return { method: aliases[method] ?? method, params };
}

export function parseCliVerb(positionals: string[]): { verb: string; rest: string[]; dryRun: boolean } {
  const [first, second] = positionals;
  const twoWord: Record<string, string[]> = {
    site: ['list'], session: ['list', 'launch', 'quit', 'start', 'stop'],
    page: ['open', 'exec'], workflow: ['run', 'run-all'], auth: ['login'],
    browser: ['list', 'install'],
  };
  if (first && twoWord[first]?.includes(second ?? '')) {
    const aliases: Record<string, string> = { start: 'launch', stop: 'quit' };
    const action = aliases[second!] ?? second!;
    return { verb: `${first}.${action}`, rest: positionals.slice(2), dryRun: false };
  }
  if (first === 'page') return { verb: 'page.exec', rest: positionals.slice(1), dryRun: false };
  if (first === 'auth') return { verb: 'auth.login', rest: positionals.slice(1), dryRun: false };
  const oneWord: Record<string, string> = {
    list: 'site.list', sessions: 'session.list', open: 'page.open', page: 'page.exec',
    run: 'workflow.run', test: 'workflow.run', 'run-all': 'workflow.run-all', auth: 'auth.login',
  };
  return { verb: oneWord[first ?? ''] ?? first ?? '', rest: positionals.slice(1), dryRun: first === 'test' };
}
