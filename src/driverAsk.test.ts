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

/** bim-cli's methodFromArgs, re-implemented as in driverSearch.test.ts (the #37 lesson). */
function route(verbs: Row[], argv: string[]): { method: string; params: Record<string, unknown> } {
  const byName = new Map(verbs.map((v) => [v.name, v]));
  const [a, b] = argv;
  const one = byName.get(a ?? '');
  const twoWord = b !== undefined && byName.has(`${a} ${b}`);
  const useTwo = twoWord && !one?.args?.some((x) => x.positional);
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

describe('ask verb through the dispatcher', () => {
  const verbs = describeDoc().verbs as Row[];
  const row = verbs.find((v) => v.name === 'ask' && !v.is_alias)!;

  it('is described once, read-only, with one positional prompt and typed flags', () => {
    expect(verbs.filter((v) => v.name === 'ask')).toHaveLength(1);
    expect(row.effect).toBe('read');
    expect(row.args!.map((a) => [a.name, a.type, !!a.positional])).toEqual([
      ['prompt', 'string', true], ['engine', 'string', false], ['max-wait', 'int', false],
    ]);
    expect(verbs.some((v) => v.name.startsWith('ask '))).toBe(false);
  });

  it('`bim bro ask "best robot vacuum 2026" --engine brave-ask` routes to method ask with the whole prompt', () => {
    expect(route(verbs, ['ask', 'best robot vacuum 2026', '--engine', 'brave-ask', '--max-wait', '0'])).toEqual({
      method: 'ask', params: { prompt: 'best robot vacuum 2026', engine: 'brave-ask', 'max-wait': '0' },
    });
    expect(route(verbs, ['ask', 'search for me']).method).toBe('ask');
    expect(route(verbs, ['search', 'ask me anything']).method).toBe('search');
  });

  it('dispatch wires ask (bad input fails fast with bad-args, before any browser)', async () => {
    await expect(dispatch('ask', {})).rejects.toMatchObject({ kind: 'bad-args' });
    await expect(dispatch('ask', { prompt: 'q', engine: 'yahoo' })).rejects.toMatchObject({ kind: 'bad-args', detail: { available: expect.arrayContaining(['perplexity', 'kagi']) } });
    await expect(dispatch('ask', { prompt: 'q', 'max-wait': -5 })).rejects.toMatchObject({ kind: 'bad-args' });
  });

  it('CLI: `bro ask` joins the words; errors are the JSON envelope', () => {
    expect(parseCliVerb(['ask', 'best', 'robot', 'vacuum'])).toEqual({ verb: 'ask', rest: ['best', 'robot', 'vacuum'], dryRun: false });
    const r = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'ask', '--engine', 'yahoo', 'q', '--json'], { cwd: process.cwd(), encoding: 'utf8', timeout: 30000 });
    expect(r.status).toBe(1);
    expect(JSON.parse(r.stdout.split('\n')[0]!).error).toMatchObject({ kind: 'bad-args', message: 'unknown engine "yahoo"' });
  });

  it('opt-in engine not implemented: driver frame kind unsupported, no browser', () => {
    const state = mkdtempSync(join(tmpdir(), 'bro-ask-state-'));
    try {
      const drv = spawnSync(process.execPath, ['--import', 'tsx', 'src/driver.ts'], {
        cwd: process.cwd(), encoding: 'utf8', timeout: 30000, env: { ...process.env, BRO_STATE_DIR: state },
        input: JSON.stringify({ jsonrpc: '2.0', method: 'ask', params: { prompt: 'q', engine: 'kagi' }, id: 3 }) + '\n',
      });
      const frame = JSON.parse(drv.stdout.trim().split('\n').pop()!);
      expect(frame.error.code).toBe(-32602);
      expect(frame.error.data).toMatchObject({ kind: 'unsupported', reason: 'unsupported', retriable: false });
    } finally {
      rmSync(state, { recursive: true, force: true });
    }
  });

  it('every default engine suspended: driver frame and CLI envelope carry {kind, reason, retry_after, screenshot}; no browser is touched', async () => {
    const state = mkdtempSync(join(tmpdir(), 'bro-ask-state-'));
    const home = mkdtempSync(join(tmpdir(), 'bro-ask-home-'));
    try {
      for (const e of ['perplexity', 'brave-ask', 'bing-copilot', 'google-ai-mode']) await recordOutcome(e, 'captcha', { stateDir: state });
      const env = { ...process.env, BRO_STATE_DIR: state, BRO_HOME: home, BRO_SITES_DIR: join(home, 'sites') };
      const drv = spawnSync(process.execPath, ['--import', 'tsx', 'src/driver.ts'], {
        cwd: process.cwd(), encoding: 'utf8', timeout: 30000, env,
        input: JSON.stringify({ jsonrpc: '2.0', method: 'ask', params: { prompt: 'best robot vacuum 2026' }, id: 9 }) + '\n',
      });
      const frame = JSON.parse(drv.stdout.trim().split('\n').pop()!);
      expect(frame.id).toBe(9);
      expect(frame.error.data).toMatchObject({ kind: 'bot-blocked', reason: 'suspended', retriable: true, screenshot: null });
      expect(frame.error.data.retry_after).toBeGreaterThan(3500);
      expect(frame.error.data.attempts.map((a: { engine: string; reason: string }) => `${a.engine}:${a.reason}`)).toEqual([
        'perplexity:suspended', 'brave-ask:suspended', 'bing-copilot:suspended', 'google-ai-mode:suspended',
      ]);
      const cli = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'ask', 'best', 'robot', 'vacuum', '--json'], { cwd: process.cwd(), encoding: 'utf8', timeout: 30000, env });
      expect(cli.status).toBe(1);
      const out = JSON.parse(cli.stdout.split('\n')[0]!);
      expect(out).toMatchObject({ ok: false, error: { kind: 'bot-blocked', reason: 'suspended', screenshot: null } });
      expect(out.error.message).toMatch(/"best robot vacuum"/);
    } finally {
      rmSync(state, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });
});
