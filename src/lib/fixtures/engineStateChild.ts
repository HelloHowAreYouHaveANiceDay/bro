/**
 * Child-process helper for engineState.test.ts: a separate OS process contending for the shared
 * engine state, the way two bro invocations would. Not a test file itself.
 *
 *   node --import tsx src/lib/fixtures/engineStateChild.ts '<json>'
 *   json = { op: 'acquire', engine, count, startAt?, maxWaitMs?, config? }
 *        | { op: 'record', engine, reason }
 * BRO_STATE_DIR selects the state dir. Prints one JSON object per line.
 */
import { acquireSlot, recordOutcome, type OutcomeReason, type PacingConfig } from '../engineState.ts';

interface Args {
  op: 'acquire' | 'record';
  engine: string;
  count?: number;
  startAt?: number;
  maxWaitMs?: number;
  config?: Partial<PacingConfig>;
  reason?: OutcomeReason;
}

const args = JSON.parse(process.argv[2] ?? '{}') as Args;

if (args.startAt && args.startAt > Date.now()) await new Promise((r) => setTimeout(r, args.startAt! - Date.now()));

if (args.op === 'acquire') {
  for (let i = 0; i < (args.count ?? 1); i++) {
    const r = await acquireSlot(args.engine, { maxWaitMs: args.maxWaitMs ?? 30_000, config: args.config });
    process.stdout.write(JSON.stringify({ pid: process.pid, ...r }) + '\n');
  }
} else if (args.op === 'record') {
  const r = await recordOutcome(args.engine, args.reason ?? 'ok');
  process.stdout.write(JSON.stringify({ pid: process.pid, ...r }) + '\n');
}
