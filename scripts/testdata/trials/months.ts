/**
 * A year of monthly work on one client, answered as it goes.
 *
 * Each month the accountant uploads the year so far, answers what the app asks,
 * and comes back next month with a longer file. Answers must hold, must not
 * spread to other rows, and must be asked again when a row behind them changes.
 *
 * @module
 */

import { addDays } from '../../../src/core/dates';
import { toMinor } from '../../../src/core/money';
import { DEFAULT_RECON_PARAMS } from '../../../src/core/reconcile/config';
import { reconcile } from '../../../src/core/reconcile/engine';
import { recordKey } from '../../../src/core/reconcile/tiers';
import { normalizeRef } from '../../../src/core/refs';
import type { RecordSide } from '../../../src/core/taxonomy';
import type { MatchDecision, NormalizedRecord } from '../../../src/core/types';
import { pair, Story, type Happening, type Line } from '../model';
import type { Trial } from './trial';

/** One month's events, all needing a person. */
function month(story: Story, start: string, monthNumber: number): Happening[] {
  const { rng } = story;
  const day = (): string => story.date(start, 20);
  const line = (ref: string, date: string, amount: bigint, text: string): Line => ({
    ref, date, amount, text,
  });
  const many = (count: number, make: (n: number) => Happening | Happening[]): Happening[] =>
    Array.from({ length: count }, (_, n) => make(n)).flat();
  return [
    ...many(300, () => {
      const [ref, date, amount] = [`UTR${story.next()}`, day(), BigInt(rng.int(100, 9_000)) * 100n];
      return pair(line(ref, date, amount, 'Receipt'), line(ref, date, amount, 'Receipt'));
    }),
    // Right suggestions: nothing in common but amount and date.
    ...many(40, () => {
      const [date, amount] = [day(), story.uniqueAmount()];
      return pair(
        line(`NEFT${story.next()}`, date, amount, 'Receipt'),
        line(`V/${story.next()}`, addDays(date, 1), amount, 'Receipt'),
      );
    }),
    // Wrong suggestions: strangers with one amount and date.
    ...many(15, () => {
      const [date, amount] = [day(), story.uniqueAmount()];
      return [
        pair(line(`IMPS${story.next()}`, date, amount, 'One customer'), null),
        pair(null, line(`W/${story.next()}`, date, amount, 'Another customer')),
      ];
    }),
    // The same three rows every month: identical but for the date.
    pair(line('', addDays(start, 24), -500_00n, 'Locker rent'), line('', addDays(start, 24), -500_00n, 'Locker rent')),
    // Two that cannot be told apart, so no answer about them can be remembered.
    ...many(2, () =>
      pair(line('', addDays(start, 26), -17_70n, 'SMS charges'), line('', addDays(start, 26), -17_70n, 'SMS charges')),
    ),
    // Recorded by the client only in the following month's file.
    pair(line(`LATE${monthNumber}`, addDays(start, 22), story.uniqueAmount(), 'Receipt'), null),
  ];
}

/** Turns lines into records with ids that change on every upload, as they do in the app. */
function upload(lines: readonly Line[], side: RecordSide, round: number): [NormalizedRecord, Line][] {
  return lines.map((line, index) => [
    {
      id: `${side}-${round}-${lines.length - index}`,
      side,
      externalRef: line.ref,
      normalizedRef: normalizeRef(line.ref),
      date: line.date,
      amountMinor: toMinor(line.amount),
      description: line.text,
      detail: { kind: 'bank', narration: line.text, direction: line.amount < 0n ? 'debit' : 'credit' },
    },
    line,
  ]);
}

/** Runs the year. */
export const monthAfterMonth: Trial = {
  name: 'month-after-month',
  about:
    'Twelve uploads of a growing file, about 8,600 rows by the end. Suggestions are answered each month and ' +
    'the answers must carry over, without spreading to other rows.',
  run: () => {
    const story = new Story(401);
    const happenings: Happening[] = [];
    const decisions: MatchDecision[] = [];
    const lost: string[] = [];
    const askedAgain: string[] = [];
    const spread: string[] = [];
    const changed: string[] = [];
    const questions: number[] = [];
    /** Pairs a person accepted, by the lines themselves. */
    const accepted = new Map<Line, Line>();
    const refused = new Set<string>();
    let rows = 0;

    for (let round = 0; round < 12; round += 1) {
      happenings.push(...month(story, addDays('2025-04-01', round * 30), round));

      // Each month one confirmed ledger row turns out to have been typed wrong.
      const first = [...accepted][0];
      const correction = first === undefined ? null : { source: first[0], old: first[1] };
      if (correction !== null) {
        const at = happenings.findIndex((happening) => happening.ledger[0] === correction.old);
        happenings[at] = pair(correction.source, {
          ...correction.old,
          amount: correction.old.amount + 5_000_00n,
        });
        accepted.delete(correction.source);
      }

      const truth = new Map<Line, Happening>();
      for (const happening of happenings) {
        for (const line of [...happening.source, ...happening.ledger]) truth.set(line, happening);
      }
      const source = upload(happenings.flatMap((happening) => happening.source), 'source', round);
      const ledger = upload(happenings.flatMap((happening) => happening.ledger), 'ledger', round);
      rows = source.length + ledger.length;
      const lineOf = new Map([...source, ...ledger].map(([record, line]) => [record.id, line]));
      const keyOf = new Map([...source, ...ledger].map(([record]) => [record.id, recordKey(record)]));
      const { matches } = reconcile({
        domain: 'bank',
        source: source.map(([record]) => record),
        ledger: ledger.map(([record]) => record),
        params: DEFAULT_RECON_PARAMS,
        decisions,
      });

      const standing = new Map<Line, Line>();
      const suggestions = matches.filter((match) => match.status === 'suggested');
      for (const match of matches) {
        if (match.status !== 'accepted') continue;
        const [left, right] = [lineOf.get(match.sourceRecordIds[0] ?? ''), lineOf.get(match.ledgerEntryIds[0] ?? '')];
        if (left === undefined || right === undefined) continue;
        standing.set(left, right);
        if (accepted.get(left) !== right) {
          spread.push(`month ${round + 1}: ${left.text} ${left.date} ${left.amount} was never confirmed`);
        }
      }
      for (const [left, right] of accepted) {
        if (standing.get(left) !== right) {
          lost.push(`month ${round + 1}: ${left.ref || left.text} ${left.date} ${left.amount}`);
        }
      }
      if (correction !== null && standing.has(correction.source)) {
        changed.push(`month ${round + 1}: ${correction.source.ref} kept an answer about the old amount`);
      }

      questions.push(suggestions.length);
      for (const match of suggestions) {
        const [sourceId = '', ledgerId = ''] = [match.sourceRecordIds[0], match.ledgerEntryIds[0]];
        const [left, right] = [lineOf.get(sourceId), lineOf.get(ledgerId)];
        if (left === undefined || right === undefined) continue;
        const question = `${keyOf.get(sourceId)} with ${keyOf.get(ledgerId)}`;
        if (refused.has(question)) askedAgain.push(`month ${round + 1}: ${question}`);
        const isRight = truth.get(left) === truth.get(right);
        if (isRight) accepted.set(left, right);
        else refused.add(question);
        decisions.push({
          sourceKeys: [keyOf.get(sourceId) ?? ''],
          ledgerKeys: [keyOf.get(ledgerId) ?? ''],
          verdict: isRight ? 'accepted' : 'rejected',
          tier: match.tier,
        });
      }
    }

    const check = (name: string, title: string, found: readonly string[]) => ({
      name,
      title,
      problems: found.length === 0 ? [] : [`×${found.length}: ${found[0]}`],
    });
    return [
      check('accepted-answers-hold', `${accepted.size} accepted answers still stand in month 12 (${rows} rows)`, lost),
      check('rejected-pairs-stay-rejected', `${refused.size} rejected pairs are never suggested again`, askedAgain),
      check('answers-do-not-spread', 'an answer applies only to the rows it was about', spread),
      check('changed-rows-are-asked-again', 'a corrected amount drops the old answer', changed),
      {
        name: 'questions-do-not-pile-up',
        title: `questions each month: ${questions.join(', ')}`,
        // New work each month is the same, so the number asked should not grow.
        problems: questions.every((count) => count <= 70) ? [] : ['old questions come back'],
      },
    ];
  },
};
