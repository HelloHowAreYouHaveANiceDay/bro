import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recordOutcome } from './lib/engineState.ts';
import { describeDoc, dispatch } from './driver.ts';
import { parseCliVerb } from './lib/verbs.ts';

type Arg = { name: string; type: string; positional?: boolean; required?: boolean };
type Row = { name: string; args?: Arg[]; is_alias?: boolean; effect?: string };

/**
 * bim-cli's methodFromArgs (the #37 lesson): `bim bro <a> <b> ...` routes to the two-word verb
 * `a b` only when the row named `a` declares no positional arg; otherwise <b> is a's first
 * positional. Re-implemented here so the dispatcher's view of `search` is tested, not assumed.
 */
function route(verbs: Row[], argv: string[]): { method: string; params: Record<string, unknown> } {
  const byName = new Map(verbs.map((v) => [v.name, v]));
  const [a, b] = argv;
  const one = byName.get(a ?? '');
  const twoWord = b !== undefined && byName.has(`${a} ${b}`);
  const oneHasPositional = !!one?.args?.some((x) => x.positional);
  const useTwo = twoWord && !oneHasPositional;
  const name = useTwo ? `${a} ${b}` : a!;
  const row = byName.get(name)!;
  const rest = argv.slice(useTwo ? 2 : 1);
  const params: Record<string, unknown> = {};
  const positional = (row.args ?? []).filter((x) => x.positional);
  let p = 0;
  for (let i = 0; i < rest.length; i++) {
    const t = rest[i]!;
    if (t.startsWith('--')) {
      const key = t.slice(2);
      const def = row.args?.find((x) => x.name === key);
      if (def?.type === 'bool') params[key] = true;
      else params[key] = rest[++i];
    } else if (p < positional.length) params[positional[p++]!.name] = t;
  }
  return { method: name.replaceAll(' ', '.'), params };
}

describe('search verb through the dispatcher', () => {
  const verbs = describeDoc().verbs as Row[];
  const row = verbs.find((v) => v.name === 'search' && !v.is_alias)!;

  it('is described once, read-only, with one positional query and typed flags', () => {
    expect(verbs.filter((v) => v.name === 'search')).toHaveLength(1);
    expect(row.effect).toBe('read');
    expect(row.args!.map((a) => [a.name, a.type, !!a.positional])).toEqual([
      ['query', 'string', true], ['engine', 'string', false], ['n', 'int', false], ['max-wait', 'int', false], ['resolve', 'bool', false],
    ]);
  });

  it('cannot shadow or be shadowed: no `search <x>` two-word verb, no alias named search', () => {
    expect(verbs.some((v) => v.name.startsWith('search '))).toBe(false);
    expect(verbs.filter((v) => v.is_alias).map((v) => v.name)).not.toContain('search');
  });

  it('`bim bro search "best espresso grinder" --engine ddg --n 5` routes to method search with the whole query', () => {
    expect(route(verbs, ['search', 'best espresso grinder', '--engine', 'ddg', '--n', '5', '--resolve'])).toEqual({
      method: 'search', params: { query: 'best espresso grinder', engine: 'ddg', n: '5', resolve: true },
    });
    // a query whose first word is another verb's first word still routes to search
    expect(route(verbs, ['search', 'session list']).method).toBe('search');
    // and the existing two-word verbs keep routing
    expect(route(verbs, ['page', 'open', 'https://x.example/']).method).toBe('page.open');
    expect(route(verbs, ['auth', 'login', 'chase']).method).toBe('auth.login');
  });

  it('dispatch wires search (bad input fails fast with bad-args, before any browser)', async () => {
    await expect(dispatch('search', {})).rejects.toMatchObject({ kind: 'bad-args' });
    await expect(dispatch('search', { query: 'q', n: 0 })).rejects.toMatchObject({ kind: 'bad-args' });
    await expect(dispatch('search', { query: 'q', engine: 'yahoo' })).rejects.toMatchObject({ kind: 'bad-args', detail: { available: ['ddg', 'bing', 'google', 'brave'] } });
  });

  it('CLI: `bro search` joins the words, -n is a flag, errors are the JSON envelope', () => {
    expect(parseCliVerb(['search', 'best', 'espresso'])).toEqual({ verb: 'search', rest: ['best', 'espresso'], dryRun: false });
    const r = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'search', 'q', '-n', '0', '--json'], { cwd: process.cwd(), encoding: 'utf8', timeout: 30000 });
    expect(r.status).toBe(1);
    expect(JSON.parse(r.stdout.split('\n')[0]!).error).toMatchObject({ kind: 'bad-args', message: expect.stringMatching(/-n must be/) });
    const e = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'search', '--engine', 'yahoo', 'q', '--json'], { cwd: process.cwd(), encoding: 'utf8', timeout: 30000 });
    expect(JSON.parse(e.stdout.split('\n')[0]!).error).toMatchObject({ kind: 'bad-args', message: 'unknown engine "yahoo"' });
  });

  it('every engine suspended: driver frame and CLI envelope carry {kind, reason, retry_after, screenshot}; no browser is touched', async () => {
    const state = mkdtempSync(join(tmpdir(), 'bro-search-state-'));
    const home = mkdtempSync(join(tmpdir(), 'bro-search-home-'));
    try {
      for (const e of ['ddg', 'bing', 'google', 'brave']) await recordOutcome(e, 'captcha', { stateDir: state });
      const env = { ...process.env, BRO_STATE_DIR: state, BRO_HOME: home, BRO_SITES_DIR: join(home, 'sites') };
      const drv = spawnSync(process.execPath, ['--import', 'tsx', 'src/driver.ts'], {
        cwd: process.cwd(), encoding: 'utf8', timeout: 30000, env,
        input: JSON.stringify({ jsonrpc: '2.0', method: 'search', params: { query: 'best espresso grinder' }, id: 7 }) + '\n',
      });
      const frame = JSON.parse(drv.stdout.trim().split('\n').pop()!);
      expect(frame.id).toBe(7);
      expect(frame.error.data).toMatchObject({ kind: 'bot-blocked', reason: 'suspended', retriable: true, screenshot: null });
      expect(frame.error.data.retry_after).toBeGreaterThan(3500);
      expect(frame.error.data.attempts.map((a: { engine: string; reason: string }) => `${a.engine}:${a.reason}`)).toEqual([
        'ddg:suspended', 'bing:suspended', 'google:suspended', 'brave:suspended',
      ]);
      const cli = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'search', 'best', 'espresso', '--json'], { cwd: process.cwd(), encoding: 'utf8', timeout: 30000, env });
      expect(cli.status).toBe(1);
      const out = JSON.parse(cli.stdout.split('\n')[0]!);
      expect(out).toMatchObject({ ok: false, error: { kind: 'bot-blocked', reason: 'suspended', screenshot: null } });
      expect(out.error.message).toMatch(/"best espresso"/);
    } finally {
      rmSync(state, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });
});
