/**
 * How the app holds up as files grow.
 *
 * Three shapes, because size alone is not what makes matching slow: references
 * that agree, references that never do, and one price with no references.
 *
 * @module
 */

import { toMinor } from '../../../src/core/money';
import { DEFAULT_RECON_PARAMS } from '../../../src/core/reconcile/config';
import { reconcile } from '../../../src/core/reconcile/engine';
import { normalizeRef } from '../../../src/core/refs';
import type { NormalizedRecord } from '../../../src/core/types';
import { addDays } from '../../../src/core/dates';
import { Story } from '../model';
import type { Trial } from './trial';

/** Rows on each side. A 4 MB file of short rows holds about 40,000. */
const SIZES = [1_000, 5_000, 10_000, 20_000, 40_000] as const;
/**
 * The longest matching may take. Generous, so a slow laptop does not fail the
 * check; the printed times are what to compare between versions.
 */
const MAX_MS = 60_000;
/** Most rows one question can hold before nobody could answer it on a screen. */
const MAX_ROWS_IN_A_QUESTION = 200;

/** A kind of file. */
interface Shape {
  readonly name: string;
  readonly what: string;
  readonly row: (story: Story, n: number, side: 'source' | 'ledger') => { ref: string; day: number; amount: bigint };
}

const SHAPES: readonly Shape[] = [
  {
    name: 'references-agree', what: 'every reference agrees',
    row: (_story, n) => ({ ref: `UTR${1_000_000 + n}`, day: n % 365, amount: BigInt(100_00 + (n % 997) * 100) }),
  },
  {
    name: 'references-never-agree', what: 'no reference agrees and few amounts do',
    row: (story, n, side) => ({
      ref: `${side === 'source' ? 'BANK' : 'BOOK'}${story.rng.int(10 ** 9, 10 ** 10 - 1)}`,
      day: n % 365,
      amount: BigInt(story.rng.int(100_00, 900_000_00)),
    }),
  },
  {
    name: 'one-price', what: 'one price and no useful reference, over a year',
    row: (_story, n, side) => ({ ref: `${side === 'source' ? 'PAY' : 'SUB'}${(n * 7919) % 1_000_003}`, day: n % 365, amount: 499_00n }),
  },
];

/** Builds one side. */
function records(shape: Shape, size: number, side: 'source' | 'ledger'): NormalizedRecord[] {
  const story = new Story(side === 'source' ? 701 : 702);
  return Array.from({ length: size }, (_, n) => {
    const { ref, day, amount } = shape.row(story, n, side);
    return {
      id: `${side}-${String(n).padStart(36, '0')}`,
      side,
      externalRef: ref,
      normalizedRef: normalizeRef(ref),
      date: addDays('2025-04-01', day),
      amountMinor: toMinor(amount),
      description: 'UPI payment',
      detail: { kind: 'bank', narration: 'UPI payment', direction: 'credit' },
    };
  });
}

/** Times matching at each size. */
export const scale: Trial = {
  name: 'scale',
  about:
    `Up to ${SIZES.at(-1)?.toLocaleString('en-IN')} rows a side in three shapes. Matching should take under ` +
    `${MAX_MS / 1_000} s, and no question should hold over ${MAX_ROWS_IN_A_QUESTION} rows.`,
  run: () =>
    SHAPES.flatMap((shape) => {
      const problems: { time: string[]; question: string[] } = { time: [], question: [] };
      const figures = SIZES.map((size) => {
        const started = performance.now();
        const result = reconcile({
          domain: 'bank',
          source: records(shape, size, 'source'),
          ledger: records(shape, size, 'ledger'),
          params: DEFAULT_RECON_PARAMS,
        });
        const ms = Math.round(performance.now() - started);
        const largest = Math.max(
          0,
          ...result.exceptions.map((found) => found.sourceRecordIds.length + found.ledgerEntryIds.length),
        );
        // The whole result goes to the database in one request.
        const bytes = JSON.stringify([result.matches, result.exceptions], (_key, value: unknown) =>
          typeof value === 'bigint' ? `${value}` : value,
        ).length;
        if (ms > MAX_MS) problems.time.push(`${size} rows took ${(ms / 1_000).toFixed(1)} s`);
        if (largest > MAX_ROWS_IN_A_QUESTION) {
          problems.question.push(`at ${size} rows a side, one question holds ${largest} rows`);
        }
        return `${size / 1_000}k ${(ms / 1_000).toFixed(1)} s, ${(bytes / 1_048_576).toFixed(0)} MB to save`;
      });
      return [
        { name: `${shape.name}-time`, title: `${shape.what}: ${figures.join('; ')}`, problems: problems.time.slice(0, 1) },
        { name: `${shape.name}-questions`, title: `${shape.what}: questions are small enough to answer`, problems: problems.question.slice(0, 1) },
      ];
    }),
};
