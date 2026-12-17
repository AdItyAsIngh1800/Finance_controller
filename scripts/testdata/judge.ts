/**
 * Compares a reconciliation with what truly happened.
 *
 * Two layers. The first holds for any input: no unrelated records matched, none
 * lost, none counted twice, the totals agree, and the order of rows does not
 * matter. The second checks each scenario's own expectation.
 *
 * @module
 */

import { DEFAULT_RECON_PARAMS } from '../../src/core/reconcile/config';
import { reconcile } from '../../src/core/reconcile/engine';
import { EXCEPTION_DISPOSITION } from '../../src/core/taxonomy';
import type {
  Domain,
  MatchDecision,
  NormalizedRecord,
  ReconException,
  ReconResult,
} from '../../src/core/types';
import { createRng } from '../../src/core/generate/random';
import type { Expectation, Happening, Line, Scenario } from './model';

/** What went wrong, worst first. */
export const FAILURES = [
  'matched unrelated money',
  'broke its own rules',
  'was never read',
  'gave a false reason',
  'did not report it',
  'matched without asking',
  'did not match it',
  'raised a needless finding',
] as const;

/** One of {@link FAILURES}. */
export type Failure = (typeof FAILURES)[number];

/** Failures of one kind within one scenario. */
export interface Problem {
  readonly failure: Failure;
  readonly count: number;
  /** The first one found, in enough detail to look up in the files. */
  readonly example: string;
}

/** How one scenario came out. */
export interface ScenarioOutcome {
  readonly name: string;
  readonly what: string;
  readonly expected: string;
  readonly total: number;
  readonly passed: number;
  readonly problems: readonly Problem[];
}

/** How a whole dataset came out. */
export interface Judgement {
  readonly result: ReconResult;
  readonly milliseconds: number;
  readonly scenarios: readonly ScenarioOutcome[];
  /** Suggestions pairing unrelated money. Allowed, since a person is asked. */
  readonly wrongSuggestions: number;
  readonly rightSuggestions: number;
}

/** Says an expectation in words. */
export function describe(expect: Expectation): string {
  switch (expect.see) {
    case 'matched':
      return expect.also === undefined ? 'matched' : `matched + ${expect.also.join(', ')}`;
    case 'asked':
      return 'asks a person';
    case 'reported':
      return expect.as.join(' or ');
    case 'noticed':
      return 'reported or asked';
  }
}

/** Writes a result as text, so two can be compared byte for byte. */
function asText(result: ReconResult): string {
  return JSON.stringify(result, (_key, value: unknown) =>
    typeof value === 'bigint' ? `${value}` : value,
  );
}

/** A reproducible shuffle. */
function shuffled<T>(items: readonly T[], seed: number): T[] {
  const rng = createRng(seed);
  const copy = [...items];
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const other = rng.int(0, index);
    [copy[index], copy[other]] = [copy[other] as T, copy[index] as T];
  }
  return copy;
}

/**
 * Reconciles records and judges the outcome.
 *
 * @param input - The records as the app read them, and the line behind each.
 * @param scenarios - What truly happened.
 */
export function judge(
  input: {
    readonly domain: Domain;
    readonly source: readonly NormalizedRecord[];
    readonly ledger: readonly NormalizedRecord[];
    readonly lineOf: ReadonlyMap<string, Line>;
    readonly decisions?: readonly MatchDecision[];
  },
  scenarios: readonly Scenario[],
): Judgement {
  const { domain, source, ledger, lineOf, decisions = [] } = input;
  const params = DEFAULT_RECON_PARAMS;
  const started = performance.now();
  const result = reconcile({ domain, source, ledger, params, decisions });
  const milliseconds = Math.round(performance.now() - started);

  const happeningOf = new Map<Line, Happening>();
  for (const { happenings } of scenarios) {
    for (const happening of happenings) {
      for (const line of [...happening.source, ...happening.ledger]) {
        happeningOf.set(line, happening);
      }
    }
  }
  const idOf = new Map([...lineOf].map(([id, line]) => [line, id]));
  const truthOf = (id: string): Happening | undefined => {
    const line = lineOf.get(id);
    return line === undefined ? undefined : happeningOf.get(line);
  };

  const matchOf = new Map<string, (typeof result.matches)[number]>();
  const findingsOf = new Map<string, ReconException[]>();
  const broken: string[] = [];
  for (const match of result.matches) {
    for (const id of [...match.sourceRecordIds, ...match.ledgerEntryIds]) {
      if (matchOf.has(id)) broken.push(`${id} is in two matches`);
      matchOf.set(id, match);
    }
  }
  const blocked = new Set<string>();
  for (const finding of result.exceptions) {
    for (const id of [...finding.sourceRecordIds, ...finding.ledgerEntryIds]) {
      findingsOf.set(id, [...(findingsOf.get(id) ?? []), finding]);
      if (EXCEPTION_DISPOSITION[finding.type] !== 'blocking') continue;
      if (blocked.has(id)) broken.push(`${id} is in two blocking findings`);
      if (matchOf.has(id)) broken.push(`${id} is both matched and unaccounted for`);
      blocked.add(id);
    }
    if (/undefined|NaN|null|\[object|\s{2}|^\s|^:/.test(finding.statedReason)) {
      broken.push(`badly worded reason: "${finding.statedReason}"`);
    }
  }
  for (const { id } of [...source, ...ledger]) {
    if (!matchOf.has(id) && !blocked.has(id)) broken.push(`${id} is neither matched nor reported`);
  }

  const { stats } = result;
  const matched = result.matches
    .filter((match) => match.status !== 'suggested')
    .reduce((total, match) => total + match.sourceRecordIds.length, 0);
  if (matched !== stats.matchedCount) broken.push(`matchedCount is ${stats.matchedCount}, not ${matched}`);
  if (stats.exceptionCount !== result.exceptions.length) broken.push('exceptionCount is wrong');
  if (stats.matchRate < 0 || stats.matchRate > 1) broken.push(`match rate is ${stats.matchRate}`);

  const again = reconcile({
    domain,
    source: shuffled(source, 1),
    ledger: shuffled(ledger, 2),
    params,
    decisions,
  });
  if (asText(again) !== asText(result)) broken.push('the order of rows changed the result');

  const say = (line: Line): string =>
    `${line.ref || '(no ref)'} ${line.date} ${line.amount} paise "${line.text}"`;

  const outcomes = scenarios.map((scenario): ScenarioOutcome => {
    const problems = new Map<Failure, { count: number; example: string }>();
    const fail = (failure: Failure, example: string): void => {
      const existing = problems.get(failure);
      if (existing === undefined) problems.set(failure, { count: 1, example });
      else existing.count += 1;
    };
    let passed = 0;
    for (const happening of scenario.happenings) {
      const before = [...problems.values()].reduce((total, problem) => total + problem.count, 0);
      check(happening, scenario.expect, fail);
      const after = [...problems.values()].reduce((total, problem) => total + problem.count, 0);
      if (after === before) passed += 1;
    }
    return {
      name: scenario.name,
      what: scenario.what,
      expected: describe(scenario.expect),
      total: scenario.happenings.length,
      passed,
      problems: FAILURES.flatMap((failure) => {
        const found = problems.get(failure);
        return found === undefined ? [] : [{ failure, ...found }];
      }),
    };
  });

  /** Judges one happening. Reports at most the worst thing wrong with it. */
  function check(
    happening: Happening,
    expect: Expectation,
    fail: (failure: Failure, example: string) => void,
  ): void {
    const lines = [...happening.source, ...happening.ledger];
    const ids = lines.map((line) => idOf.get(line));
    const first = lines[0] as Line;
    if (ids.some((id) => id === undefined)) {
      fail('was never read', say(first));
      return;
    }
    const known = ids as string[];

    for (const [index, id] of known.entries()) {
      const match = matchOf.get(id);
      if (match === undefined || match.status === 'suggested') continue;
      const stranger = [...match.sourceRecordIds, ...match.ledgerEntryIds].find(
        (other) => truthOf(other) !== happening,
      );
      if (stranger !== undefined) {
        const other = lineOf.get(stranger) as Line;
        fail('matched unrelated money', `${say(lines[index] as Line)} with ${say(other)}`);
        return;
      }
    }

    const findings = [...new Set(known.flatMap((id) => findingsOf.get(id) ?? []))];
    const isAuto = known.some((id) => matchOf.get(id)?.status === 'auto');
    const seenBy = (id: string, types?: readonly ExceptionTypeOf[]): boolean =>
      (findingsOf.get(id) ?? []).some((finding) => types === undefined || types.includes(finding.type));
    const isSuggested = (id: string): boolean => matchOf.get(id)?.status === 'suggested';
    const outcomeText = (): string =>
      `${say(first)} → ` +
      (findings[0] !== undefined
        ? `${findings[0].type}: ${findings[0].statedReason}`
        : (matchOf.get(known[0] as string)?.rationale ?? 'nothing'));

    switch (expect.see) {
      case 'matched': {
        const match = matchOf.get(known[0] as string);
        const members = match === undefined ? [] : [...match.sourceRecordIds, ...match.ledgerEntryIds];
        if (match?.status === 'suggested' || match === undefined || members.length !== known.length) {
          fail('did not match it', outcomeText());
          return;
        }
        const wanted = expect.also ?? [];
        const absent = wanted.find((type) => !findings.some((finding) => finding.type === type));
        if (absent !== undefined) {
          fail('did not report it', `${say(first)} → no ${absent}`);
          return;
        }
        const extra = findings.find((finding) => !wanted.includes(finding.type));
        if (extra !== undefined) fail('raised a needless finding', outcomeText());
        return;
      }
      case 'asked':
        if (isAuto) fail('matched without asking', outcomeText());
        else if (!known.every((id) => isSuggested(id) || seenBy(id, ['DUPLICATE_SUSPECTED']))) {
          fail('did not report it', outcomeText());
        }
        return;
      case 'reported': {
        if (isAuto && expect.as.every((type) => EXCEPTION_DISPOSITION[type] === 'blocking')) {
          fail('matched without asking', outcomeText());
          return;
        }
        if (!known.every((id) => seenBy(id, expect.as))) {
          fail('did not report it', outcomeText());
          return;
        }
        const reasons = findings
          .filter((finding) => expect.as.includes(finding.type))
          .map((finding) => finding.statedReason);
        const isUntrue = reasons.some((reason) => expect.neverSays?.test(reason) === true);
        const isSilent =
          expect.says !== undefined && !reasons.some((reason) => expect.says?.test(reason));
        if (isUntrue || isSilent) fail('gave a false reason', `${say(first)} → ${reasons[0] ?? ''}`);
        return;
      }
      case 'noticed':
        if (isAuto) fail('matched without asking', outcomeText());
        else if (!known.every((id) => isSuggested(id) || seenBy(id))) {
          fail('did not report it', outcomeText());
        }
    }
  }

  const [firstBroken] = broken;
  const rules: ScenarioOutcome = {
    name: 'always-true',
    what: 'Every record is accounted for once, totals agree, and row order does not matter.',
    expected: 'holds for any input',
    total: 1,
    passed: firstBroken === undefined ? 1 : 0,
    problems:
      firstBroken === undefined
        ? []
        : [{ failure: 'broke its own rules', count: broken.length, example: firstBroken }],
  };

  const suggestions = result.matches.filter((match) => match.status === 'suggested');
  const wrongSuggestions = suggestions.filter((match) => {
    const truths = [...match.sourceRecordIds, ...match.ledgerEntryIds].map(truthOf);
    return new Set(truths).size > 1;
  }).length;
  return {
    result,
    milliseconds,
    scenarios: [rules, ...outcomes],
    wrongSuggestions,
    rightSuggestions: suggestions.length - wrongSuggestions,
  };
}

/** An exception type, named here to keep the closure above readable. */
type ExceptionTypeOf = ReconException['type'];
