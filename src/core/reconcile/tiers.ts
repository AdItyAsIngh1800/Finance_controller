/**
 * Matching predicates and candidate selection.
 *
 * These are the individual judgements the engine composes: whether two amounts
 * are close enough, whether two dates are, which records belong together, which
 * could plausibly form a partial set. Kept separate from the orchestration in
 * `engine.ts` so each can be reasoned about — and tested — on its own.
 *
 * Everything here is a pure function. No state, no I/O, no clock.
 *
 * @module
 */

import { daysBetween } from '../dates';
import { absMinor, basisPointsOf, maxMinor, subMinor, sumMinor, type Minor } from '../money';
import { refSimilarity } from '../refs';
import type { NormalizedRecord, ReconParams } from '../types';

/**
 * The largest difference at which an amount still counts as close.
 *
 * The greater of a proportional band and an absolute floor, so that both large
 * and small amounts get workable slack. Computed entirely in integer space — no
 * float ever touches the comparison. Direction is ignored, so a debit gets the
 * same slack as a credit of the same size.
 *
 * @param amount - The amount being compared against.
 * @param params - Thresholds for this run.
 * @returns The tolerance, always positive.
 */
export function amountTolerance(amount: Minor, params: ReconParams): Minor {
  return maxMinor(
    basisPointsOf(absMinor(amount), params.amountToleranceBps),
    params.amountToleranceFloorMinor,
  );
}

/**
 * Reports whether two amounts agree within the configured tolerance.
 *
 * @param a - First amount, which sets the tolerance.
 * @param b - Second amount.
 * @param params - Thresholds for this run.
 * @returns `true` if the difference falls within tolerance.
 */
export function amountsAgree(a: Minor, b: Minor, params: ReconParams): boolean {
  return absMinor(subMinor(a, b)) <= amountTolerance(a, params);
}

/**
 * Reports whether two dates fall inside the configured window.
 *
 * @param a - First date.
 * @param b - Second date.
 * @param params - Thresholds for this run.
 * @returns `true` if the absolute day difference is within the window.
 */
export function datesAgree(a: string, b: string, params: ReconParams): boolean {
  return Math.abs(daysBetween(a, b)) <= params.dateWindowDays;
}

/**
 * Key used by the exact-reference tier.
 *
 * Combines normalized reference and exact amount, so only records agreeing on
 * both collide.
 *
 * @param record - The record to key.
 * @returns A composite key, or `null` when the record has no usable reference.
 */
export function exactRefKey(record: NormalizedRecord): string | null {
  if (record.normalizedRef.length === 0) return null;
  return `${record.normalizedRef}|${record.amountMinor}`;
}

/**
 * Identifies a record by what it says rather than by its id.
 *
 * Lets a reviewer's answer survive the same file being uploaded again. Changing
 * the reference, date or amount changes the key, so the question is asked again
 * — which is right, because it is no longer the record they answered about.
 *
 * @param record - The record to identify.
 * @returns A key. Two rows identical in all three fields share one.
 */
export function recordKey(record: NormalizedRecord): string {
  return `${record.normalizedRef}|${record.date}|${record.amountMinor}`;
}

/** Records from both sides that the evidence ties together. */
export interface RecordGroup {
  readonly sources: readonly NormalizedRecord[];
  readonly ledgers: readonly NormalizedRecord[];
}

/** Orders records by what they say, so output never depends on file order. */
export function byContent(a: NormalizedRecord, b: NormalizedRecord): number {
  const keyA = `${a.date}|${a.normalizedRef}|${a.id}`;
  const keyB = `${b.date}|${b.normalizedRef}|${b.id}`;
  return keyA < keyB ? -1 : keyA > keyB ? 1 : 0;
}

/**
 * Gathers every record connected to each source, directly or through another.
 *
 * A group of one source and one ledger entry is a pair with no rival claim on
 * either side. Anything larger is contested, and is reported whole: if A could
 * be X or Y, and B could also be Y, the question is about all four.
 *
 * @param sources - Records to start from.
 * @param neighboursOf - The records on the *other* side that a record could
 *   belong with. May leave out ones already returned for an earlier record.
 * @returns Groups with at least one record on each side.
 */
export function linkedGroups(
  sources: Iterable<NormalizedRecord>,
  neighboursOf: (record: NormalizedRecord) => Iterable<NormalizedRecord>,
): readonly RecordGroup[] {
  const seen = new Set<NormalizedRecord>();
  const groups: RecordGroup[] = [];
  for (const start of sources) {
    if (seen.has(start)) continue;
    seen.add(start);
    const members = [start];
    // `members` grows while it is walked; that is the traversal.
    for (const member of members) {
      for (const neighbour of neighboursOf(member)) {
        if (seen.has(neighbour)) continue;
        seen.add(neighbour);
        members.push(neighbour);
      }
    }
    if (members.length === 1) continue;
    members.sort(byContent);
    groups.push({
      sources: members.filter((record) => record.side === 'source'),
      ledgers: members.filter((record) => record.side === 'ledger'),
    });
  }
  return groups;
}

/**
 * Groups records of equal amount whose dates fall within the window.
 *
 * @param sources - Source records still available.
 * @param ledgers - Ledger records still available.
 * @param params - Thresholds for this run.
 * @param isRuledOut - Pairs a reviewer has already turned down.
 * @returns Connected groups.
 */
export function sameAmountGroups(
  sources: readonly NormalizedRecord[],
  ledgers: readonly NormalizedRecord[],
  params: ReconParams,
  isRuledOut: (source: NormalizedRecord, ledger: NormalizedRecord) => boolean,
): readonly RecordGroup[] {
  // Amounts are exact here, so records are looked up by amount and then by date
  // rather than compared. A business with one price has thousands that are equal.
  type ByDate = Map<string, Set<NormalizedRecord>>;
  const buckets = new Map<Minor, { readonly source: ByDate; readonly ledger: ByDate }>();
  for (const record of [...sources, ...ledgers]) {
    const bucket = buckets.get(record.amountMinor) ?? { source: new Map(), ledger: new Map() };
    buckets.set(record.amountMinor, bucket);
    const sameDay = bucket[record.side].get(record.date) ?? new Set();
    bucket[record.side].set(record.date, sameDay.add(record));
  }
  return linkedGroups(sources, (record) => {
    const isSource = record.side === 'source';
    const others = buckets.get(record.amountMinor)?.[isSource ? 'ledger' : 'source'];
    const found: NormalizedRecord[] = [];
    for (const [date, candidates] of others ?? []) {
      if (candidates.size === 0 || !datesAgree(record.date, date, params)) continue;
      for (const candidate of candidates) {
        if (isSource ? isRuledOut(record, candidate) : isRuledOut(candidate, record)) continue;
        // Taken out once found, so no record is handed over twice.
        candidates.delete(candidate);
        found.push(candidate);
      }
    }
    return found;
  });
}

/**
 * Groups records with similar references, close amounts and close dates.
 *
 * @param sources - Source records still available.
 * @param ledgers - Ledger records still available.
 * @param params - Thresholds for this run.
 * @param isRuledOut - Pairs a reviewer has already turned down.
 * @returns Connected groups.
 */
export function similarRefGroups(
  sources: readonly NormalizedRecord[],
  ledgers: readonly NormalizedRecord[],
  params: ReconParams,
  isRuledOut: (source: NormalizedRecord, ledger: NormalizedRecord) => boolean,
): readonly RecordGroup[] {
  // Sorted by amount so each source looks only at the few entries close to it.
  // Comparing every reference with every other stalls on a large file.
  const byAmount = [...ledgers].sort((a, b) =>
    a.amountMinor < b.amountMinor ? -1 : a.amountMinor > b.amountMinor ? 1 : 0,
  );
  const links = new Map<NormalizedRecord, NormalizedRecord[]>();
  const link = (from: NormalizedRecord, to: NormalizedRecord): void => {
    const existing = links.get(from);
    if (existing === undefined) links.set(from, [to]);
    else existing.push(to);
  };

  for (const source of sources) {
    const tolerance = amountTolerance(source.amountMinor, params);
    const lowest = subMinor(source.amountMinor, tolerance);
    let low = 0;
    let high = byAmount.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if ((byAmount[middle] as NormalizedRecord).amountMinor < lowest) low = middle + 1;
      else high = middle;
    }
    for (let index = low; index < byAmount.length; index += 1) {
      const ledger = byAmount[index] as NormalizedRecord;
      if (subMinor(ledger.amountMinor, source.amountMinor) > tolerance) break;
      if (!datesAgree(source.date, ledger.date, params)) continue;
      const similarity = refSimilarity(source.normalizedRef, ledger.normalizedRef);
      if (similarity < params.refSimilarityThreshold || isRuledOut(source, ledger)) continue;
      link(source, ledger);
      link(ledger, source);
    }
  }
  return linkedGroups(sources, (record) => links.get(record) ?? []);
}

/**
 * Selects source records near a ledger entry that could together satisfy it.
 *
 * The pool is capped: subset-sum is exponential in pool size, so an unbounded
 * search would blow the performance budget on a busy dataset. A pool exceeding
 * the cap is **skipped rather than truncated** — truncating would silently
 * search a subset of the data and could suggest a set that is not the real one.
 * Skipping merely misses it.
 *
 * @param ledgerEntry - The entry to satisfy.
 * @param sourcesByDate - Source records still unmatched, grouped by date.
 * @param params - Thresholds for this run.
 * @returns Candidate records, or an empty array when no viable pool exists.
 *
 * @see docs/EVALUATION.md §6 — known limitations
 */
export function partialSetCandidates(
  ledgerEntry: NormalizedRecord,
  sourcesByDate: ReadonlyMap<string, readonly NormalizedRecord[]>,
  params: ReconParams,
): readonly NormalizedRecord[] {
  const target = absMinor(ledgerEntry.amountMinor);
  const pool: NormalizedRecord[] = [];
  // Walked date by date: there are far fewer dates than records.
  for (const [date, records] of sourcesByDate) {
    if (Math.abs(daysBetween(ledgerEntry.date, date)) > params.partialSetWindowDays) continue;
    for (const record of records) {
      if (absMinor(record.amountMinor) >= target) continue;
      if (pool.length === params.maxPartialCandidates) return [];
      pool.push(record);
    }
  }
  return pool;
}

/**
 * Finds every combination of candidates summing exactly to the target.
 *
 * Exhaustive over combinations of size 2 up to `maxPartialSetSize`. Returns
 * *all* solutions rather than the first, because the caller must be able to
 * tell a unique answer from an ambiguous one — picking arbitrarily between two
 * equally valid sets would be a guess, and the engine does not guess.
 *
 * @param candidates - The pool to search.
 * @param target - The amount the set must sum to.
 * @param params - Thresholds for this run.
 * @returns Every qualifying combination, each as an array of records.
 */
export function findExactSubsets(
  candidates: readonly NormalizedRecord[],
  target: Minor,
  params: ReconParams,
): readonly (readonly NormalizedRecord[])[] {
  const solutions: (readonly NormalizedRecord[])[] = [];
  const maxSize = Math.min(params.maxPartialSetSize, candidates.length);

  /**
   * Depth-first walk over combinations, extending `chosen` with candidates at
   * or after `start` so each combination is visited exactly once.
   */
  const walk = (start: number, chosen: NormalizedRecord[]): void => {
    if (chosen.length >= 2 && sumMinor(chosen.map((record) => record.amountMinor)) === target) {
      solutions.push([...chosen]);
      // A superset of an exact-sum set cannot also sum to the target unless a
      // member is zero, so there is nothing to gain by extending further.
      return;
    }
    if (chosen.length >= maxSize) return;
    for (let index = start; index < candidates.length; index += 1) {
      const candidate = candidates[index];
      if (candidate === undefined) continue;
      chosen.push(candidate);
      walk(index + 1, chosen);
      chosen.pop();
    }
  };

  walk(0, []);
  return solutions;
}
