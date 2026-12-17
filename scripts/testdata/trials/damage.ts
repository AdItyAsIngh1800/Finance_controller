/**
 * Thousands of damaged files, made by breaking a good one at random.
 *
 * A damaged file may be refused, or load with lines listed as left out. It must
 * never crash the reader, hang it, or load a row with the wrong money in it.
 *
 * @module
 */

import { readWithLayout, suggestLayout, type LayoutResult } from '../../../src/core/adapters/columns';
import { parseGrid } from '../../../src/core/adapters/csv';
import type { Rng } from '../../../src/core/generate/random';
import { dateText, magnitude, money } from '../files';
import { Story, type Line } from '../model';
import type { Trial, TrialCheck } from './trial';

/** One way of breaking a file. */
interface Damage {
  readonly name: string;
  readonly what: string;
  /**
   * Whether the damage can change a figure into another valid one. When it can,
   * no reader could tell, so only crashes and lost lines count.
   */
  readonly canForge: boolean;
  readonly apply: (text: string, rng: Rng) => string;
}

/** Picks a position, then replaces `length` characters there. */
const splice = (text: string, at: number, length: number, insert: string): string =>
  text.slice(0, at) + insert + text.slice(at + length);
/** The position of a random occurrence of a character, after the headings. */
function positionOf(text: string, wanted: string, rng: Rng): number {
  const from = rng.int(text.indexOf('\n') + 1, text.length - 1);
  const next = text.indexOf(wanted, from);
  return next === -1 ? text.lastIndexOf(wanted) : next;
}

const DAMAGES: readonly Damage[] = [
  {
    name: 'separator-missing', what: 'a comma is missing, so later cells shift left', canForge: false,
    apply: (text, rng) => splice(text, positionOf(text, ',', rng), 1, ''),
  },
  {
    name: 'separator-extra', what: 'an extra comma, so later cells shift right', canForge: false,
    apply: (text, rng) => splice(text, positionOf(text, ',', rng), 0, ','),
  },
  {
    name: 'unquoted-comma-in-text', what: 'a description contains a comma and no quotes', canForge: false,
    apply: (text, rng) => splice(text, positionOf(text, 'ACME', rng), 4, 'ACME, PUNE'),
  },
  {
    name: 'unquoted-thousands', what: 'an amount such as 1,25,000.00 is not quoted', canForge: false,
    apply: (text, rng) => {
      const at = positionOf(text, '.', rng);
      return splice(text, at - 3, 0, ',');
    },
  },
  {
    name: 'stray-quote', what: 'a quote mark that is never closed', canForge: false,
    apply: (text, rng) => splice(text, rng.int(text.indexOf('\n') + 1, text.length - 1), 0, '"'),
  },
  {
    name: 'line-break-missing', what: 'two lines run together', canForge: false,
    apply: (text, rng) => splice(text, positionOf(text, '\n', rng), 1, ''),
  },
  {
    name: 'line-break-extra', what: 'a line is broken in two at a comma', canForge: false,
    apply: (text, rng) => splice(text, positionOf(text, ',', rng), 1, '\n'),
  },
  {
    name: 'cut-short', what: 'the download stopped part way', canForge: true,
    apply: (text, rng) => text.slice(0, rng.int(1, text.length)),
  },
  {
    name: 'characters-changed', what: 'twenty random characters are replaced', canForge: true,
    apply: (text, rng) => {
      let damaged = text;
      for (let n = 0; n < 20; n += 1) {
        damaged = splice(damaged, rng.int(0, damaged.length - 1), 1, String.fromCharCode(rng.int(0, 255)));
      }
      return damaged;
    },
  },
  {
    name: 'block-repeated', what: 'part of the file appears twice', canForge: true,
    apply: (text, rng) => {
      const from = rng.int(0, text.length - 1);
      return splice(text, rng.int(0, text.length - 1), 0, text.slice(from, from + rng.int(1, 2_000)));
    },
  },
];

/** Files made for each kind of damage. */
const ROUNDS = 400;

/** Breaks files and reads them. */
export const damagedFiles: Trial = {
  name: 'damaged-files',
  about:
    `${DAMAGES.length * ROUNDS} broken copies of a good statement. Each must be refused, or load with every ` +
    'line accounted for and no figure in the wrong place.',
  run: () => {
    const story = new Story(601);
    const lines: Line[] = Array.from({ length: 60 }, (_, n) => ({
      ref: `UTR${300_000 + n}`,
      date: story.date('2026-01-01', 250),
      amount: story.uniqueAmount() * (n % 3 === 0 ? -1n : 1n),
      text: 'NEFT ACME',
    }));
    const good = [
      'Date,Narration,Reference No,Withdrawals,Deposits,Balance',
      ...lines.map(({ ref, date, amount, text }) =>
        [
          dateText(date, 'dd/mm/yyyy'), text, ref,
          amount < 0n ? money(magnitude(amount)) : '', amount < 0n ? '' : money(amount), '9999999.00',
        ].join(','),
      ),
    ].join('\n');
    const layout = suggestLayout(parseGrid(good), 'bank', 'source');
    const truth = new Map(lines.map((line) => [line.ref, line]));

    return DAMAGES.map((damage): TrialCheck => {
      const found = new Map<string, { count: number; example: string }>();
      const fail = (kind: string, example: string): void => {
        const existing = found.get(kind);
        if (existing === undefined) found.set(kind, { count: 1, example });
        else existing.count += 1;
      };
      let refused = 0;
      for (let round = 0; round < ROUNDS; round += 1) {
        const text = damage.apply(good, story.rng);
        const started = performance.now();
        let result: LayoutResult;
        let filled = 0;
        try {
          filled = parseGrid(text).filter((row) => row.values.some((cell) => cell.trim() !== '')).length;
          // The proposal runs on every file in the preview, so it must survive too.
          suggestLayout(parseGrid(text), 'bank', 'source');
          result = readWithLayout(text, 'bank', 'source', layout);
        } catch (error) {
          if (error instanceof Error && error.name.endsWith('ParseError')) refused += 1;
          else fail('crashed', String(error));
          continue;
        }
        if (performance.now() - started > 2_000) fail('hung', `took over 2 seconds, round ${round}`);
        if (result.errors.length > 0) {
          refused += 1;
          if (result.errors.some(({ reason }) => reason.trim() === '')) fail('refused without a reason', `round ${round}`);
          continue;
        }
        if (result.records.length + result.skipped.length + 1 !== filled) {
          fail('lost a line without saying so', `${filled} lines, ${result.records.length} loaded, ${result.skipped.length} left out`);
        }
        if (damage.canForge) continue;
        // Counting lines misses a transaction joined onto the end of another.
        const loaded = new Set(result.records.map((record) => record.externalRef));
        const missing = lines.filter(({ ref }) => !loaded.has(ref));
        if (missing.length > result.skipped.length) {
          const [first] = missing;
          fail('lost a transaction without saying so', `${first?.ref} for ${first?.amount} paise is not loaded or listed`);
        }
        const wrong = result.records.find((record) => {
          const line = truth.get(record.externalRef);
          return line === undefined || line.amount !== record.amountMinor || line.date !== record.date;
        });
        if (wrong !== undefined) {
          const line = truth.get(wrong.externalRef);
          fail(
            'loaded a wrong row without saying so',
            `${wrong.externalRef || 'no reference'} "${wrong.description}" loaded as ${wrong.amountMinor} paise` +
              (line === undefined ? '' : `, truly ${line.amount}`),
          );
        }
      }
      return {
        name: damage.name,
        title: `${damage.what}: ${refused} of ${ROUNDS} refused`,
        problems: [...found].map(([kind, { count, example }]) => `${kind} ×${count} of ${ROUNDS}: ${example}`),
      };
    });
  },
};
