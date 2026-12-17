/**
 * The reconciliation engine.
 *
 * A pure function from {@link ReconInput} to {@link ReconResult}: no database,
 * no network, no clock, and **no model**. Given identical input it returns
 * byte-identical output.
 *
 * That absence of AI is the project's central design position rather than an
 * unfinished piece. Comparing amounts and dates has exact answers; a model here
 * would trade determinism and auditability for nothing, and it is precisely
 * because these results are computed deterministically that the Q&A agent
 * explaining them can be trusted.
 *
 * **Only an agreeing reference reconciles by itself.** Amounts and dates coincide
 * all the time, so a pair found on those alone is *suggested* and stays out of
 * the match rate until a person accepts it.
 *
 * **The engine never chooses between candidates.** A pairing needs exactly one
 * record on each side with no rival claim; a contested group is reported whole,
 * as `DUPLICATE_SUSPECTED`. That is also why the order of rows in a file cannot
 * change the result.
 *
 * Both rules follow from one asymmetry: a false match silently hides the
 * discrepancy this system exists to catch, whereas a false exception costs a
 * reviewer thirty seconds.
 *
 * @see docs/ARCHITECTURE.md §1 — AI trust boundaries
 * @see docs/ARCHITECTURE.md §4 — the reconciliation engine
 * @module
 */

import { daysBetween } from '../dates';
import {
  ZERO_MINOR,
  absMinor,
  formatMinor,
  subMinor,
  sumMinor,
  toMinor,
  type Minor,
} from '../money';
import { displayRef, refLineage } from '../refs';
import { EXCEPTION_SEVERITY, SEVERITY_RANK } from '../taxonomy';
import type {
  EvidenceLine,
  ExceptionType,
  Match,
  MatchDecision,
  MatchTier,
  NormalizedRecord,
  ReconException,
  ReconInput,
  ReconResult,
  ReconStats,
  SettlementDetail,
} from '../types';
import {
  byContent,
  exactRefKey,
  findExactSubsets,
  linkedGroups,
  partialSetCandidates,
  recordKey,
  sameAmountGroups,
  similarRefGroups,
  type RecordGroup,
} from './tiers';

/** Records available to a tier, keyed by id, in input order. */
type Pool = Map<string, NormalizedRecord>;

/** Evidence lines shown for a contested group before the rest are only counted. */
const MAX_GROUP_EVIDENCE = 20;

/** Names a record inside a sentence, where a blank would leave a hole. */
function named(record: NormalizedRecord): string {
  return record.externalRef.trim().length === 0 ? 'a line with no reference' : record.externalRef;
}

/** "1 payment", "3 payments". */
function counted(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

/** Adds a value to the list stored under a key, starting the list if needed. */
function append<K, V>(lists: Map<K, V[]>, key: K, value: V): void {
  const list = lists.get(key);
  if (list === undefined) lists.set(key, [value]);
  else list.push(value);
}

/** Sums the amounts of several records. */
function totalOf(records: readonly NormalizedRecord[]): Minor {
  return sumMinor(records.map((record) => record.amountMinor));
}

/**
 * Groups records from both sides under a shared key.
 *
 * @param sources - Available source records.
 * @param ledgers - Available ledger records.
 * @param keyOf - Key function; records returning `null` are excluded.
 * @returns Groups with at least one record on each side, in first-seen order.
 */
function groupBySharedKey(
  sources: Pool,
  ledgers: Pool,
  keyOf: (record: NormalizedRecord) => string | null,
): readonly RecordGroup[] {
  const groups = new Map<string, { sources: NormalizedRecord[]; ledgers: NormalizedRecord[] }>();
  for (const record of [...sources.values(), ...ledgers.values()]) {
    const key = keyOf(record);
    if (key === null) continue;
    const group = groups.get(key) ?? { sources: [], ledgers: [] };
    groups.set(key, group);
    (record.side === 'source' ? group.sources : group.ledgers).push(record);
  }
  return [...groups.values()].filter(
    (group) => group.sources.length > 0 && group.ledgers.length > 0,
  );
}

/** Identifies the set of records an answer was about, in any order. */
function decisionKey(sourceKeys: readonly string[], ledgerKeys: readonly string[]): string {
  return JSON.stringify([[...sourceKeys].sort(), [...ledgerKeys].sort()]);
}

/** Builds an exception, deriving severity from the frozen taxonomy. */
function exceptionOf(
  type: ExceptionType,
  sources: readonly NormalizedRecord[],
  ledgers: readonly NormalizedRecord[],
  statedReason: string,
  evidence: readonly EvidenceLine[],
  suggestedAction?: string,
): ReconException {
  return {
    type,
    severity: EXCEPTION_SEVERITY[type],
    sourceRecordIds: sources.map((record) => record.id),
    ledgerEntryIds: ledgers.map((record) => record.id),
    statedReason,
    evidence,
    ...(suggestedAction === undefined ? {} : { suggestedAction }),
  };
}

/** The finding for a record with no counterpart on the other side. */
function unmatched(record: NormalizedRecord): ReconException {
  return record.side === 'source'
    ? exceptionOf(
        'UNMATCHED_SOURCE',
        [record],
        [],
        `No ledger entry corresponds to ${named(record)} for ` +
          `${formatMinor(record.amountMinor)} dated ${record.date}.`,
        [{ label: 'Amount', sourceMinor: record.amountMinor }],
        'Record this transaction in the ledger, or confirm it should not be there.',
      )
    : exceptionOf(
        'UNMATCHED_LEDGER',
        [],
        [record],
        `The external source never confirmed ${named(record)} for ` +
          `${formatMinor(record.amountMinor)} dated ${record.date}.`,
        [{ label: 'Amount', ledgerMinor: record.amountMinor }],
        'Confirm whether this transaction actually occurred.',
      );
}

/** Builds one evidence line comparing an amount across both sides. */
function amountEvidence(source: Minor, ledger: Minor): EvidenceLine {
  const delta = subMinor(ledger, source);
  return {
    label: 'Amount',
    sourceMinor: source,
    ledgerMinor: ledger,
    note: delta === 0n ? undefined : `differs by ${formatMinor(absMinor(delta))}`,
  };
}

/**
 * Builds a side-by-side settlement breakdown.
 *
 * This is what turns *"the payout was ₹412 short"* into *"a ₹412 refund the
 * ledger never recorded"*: the agent quotes these lines rather than re-deriving
 * the arithmetic itself.
 */
function settlementEvidence(source: NormalizedRecord, ledger: NormalizedRecord): EvidenceLine[] {
  if (source.detail.kind !== 'settlement' || ledger.detail.kind !== 'settlement') {
    return [amountEvidence(source.amountMinor, ledger.amountMinor)];
  }
  const s = source.detail;
  const l = ledger.detail;
  /** One row, or none when neither file gives the figure. */
  const line = (label: string, a: Minor | undefined, b: Minor | undefined): EvidenceLine[] => {
    if (a === undefined && b === undefined) return [];
    const missing = a === undefined ? 'source' : b === undefined ? 'ledger' : null;
    return [
      {
        label,
        ...(a === undefined ? {} : { sourceMinor: a }),
        ...(b === undefined ? {} : { ledgerMinor: b }),
        note: missing !== null ? `not stated by the ${missing}` : a === b ? undefined : 'differs',
      },
    ];
  };
  return [
    ...line('Gross', s.grossMinor, l.grossMinor),
    ...line('Fees', s.feesMinor, l.feesMinor),
    ...line('Refunds', s.refundsMinor, l.refundsMinor),
    ...line('Chargebacks', s.chargebacksMinor, l.chargebacksMinor),
    ...line('Net', s.netMinor, l.netMinor),
  ];
}

/**
 * Finds a deduction that accounts for the whole gap between two records.
 *
 * @returns Whether the ledger disagrees about it or simply does not show it, or
 *   `null` when this deduction does not explain the gap.
 */
function deductionExplaining(
  gap: Minor,
  source: Minor | undefined,
  ledger: Minor | undefined,
): { readonly amount: Minor; readonly ledgerStates: boolean } | null {
  if (source === undefined) return null;
  const amount = subMinor(source, ledger ?? ZERO_MINOR);
  if (amount === 0n || absMinor(amount) !== gap) return null;
  return { amount: absMinor(amount), ledgerStates: ledger !== undefined };
}

/**
 * Explains an amount mismatch in plain English.
 *
 * Where the settlement breakdown identifies a single differing component, that
 * component is named. A reviewer can act on *"a ₹412.00 refund the ledger did
 * not record"*; they cannot act on *"the amounts differ"*.
 */
function explainMismatch(source: NormalizedRecord, ledger: NormalizedRecord): string {
  const gap = absMinor(subMinor(ledger.amountMinor, source.amountMinor));
  const generic =
    `${source.externalRef}: the source reports ${formatMinor(source.amountMinor)} but the ` +
    `ledger expects ${formatMinor(ledger.amountMinor)}, a difference of ${formatMinor(gap)}.`;

  if (source.detail.kind !== 'settlement' || ledger.detail.kind !== 'settlement') return generic;
  // Deductions separate the sale from the payout. When sale amounts are being
  // compared, a deduction of the same size is a coincidence, not the reason.
  if (
    source.amountMinor !== source.detail.netMinor ||
    ledger.amountMinor !== ledger.detail.netMinor
  ) {
    return generic;
  }

  /** The wording for a file that has no such column, and so denies nothing. */
  const unstated = (amount: Minor, what: string): string =>
    `${source.externalRef}: the two sides are ${formatMinor(gap)} apart, which equals the ` +
    `${what} of ${formatMinor(amount)} the processor deducted. The ledger file does not ` +
    `show ${what === 'fees' ? 'fees' : `${what}s`}, so check it there.`;

  const refund = deductionExplaining(gap, source.detail.refundsMinor, ledger.detail.refundsMinor);
  if (refund !== null) {
    if (!refund.ledgerStates) return unstated(refund.amount, 'refund');
    return (
      `${source.externalRef}: the processor netted a refund of ${formatMinor(refund.amount)} ` +
      `out of this payout that the ledger never recorded, leaving the two sides ` +
      `${formatMinor(gap)} apart.`
    );
  }

  const chargeback = deductionExplaining(
    gap,
    source.detail.chargebacksMinor,
    ledger.detail.chargebacksMinor,
  );
  if (chargeback !== null) {
    if (!chargeback.ledgerStates) return unstated(chargeback.amount, 'chargeback');
    return (
      `${source.externalRef}: a chargeback of ${formatMinor(chargeback.amount)} was deducted ` +
      `from this payout but is absent from the ledger.`
    );
  }

  const fee = deductionExplaining(gap, source.detail.feesMinor, ledger.detail.feesMinor);
  if (fee !== null) {
    if (!fee.ledgerStates) return unstated(fee.amount, 'fees');
    return (
      `${source.externalRef}: the processor charged ${formatMinor(fee.amount)} more in fees ` +
      `than the ledger anticipated.`
    );
  }

  return generic;
}

/** The finding for records whose references agree and whose amounts do not. */
function amountMismatch(
  sources: readonly NormalizedRecord[],
  ledgers: readonly NormalizedRecord[],
): ReconException {
  const action = 'Confirm which figure is correct before adjusting the ledger.';
  const [source, ledger] = [sources[0], ledgers[0]];
  if (source !== undefined && ledger !== undefined && sources.length + ledgers.length === 2) {
    return exceptionOf(
      'AMOUNT_MISMATCH',
      sources,
      ledgers,
      explainMismatch(source, ledger),
      settlementEvidence(source, ledger),
      action,
    );
  }
  const [sourceTotal, ledgerTotal] = [totalOf(sources), totalOf(ledgers)];
  return exceptionOf(
    'AMOUNT_MISMATCH',
    sources,
    ledgers,
    `${source?.externalRef ?? ''} appears on ${counted(sources.length, 'source record', 'source records')} ` +
      `totalling ${formatMinor(sourceTotal)} and ${counted(ledgers.length, 'ledger entry', 'ledger entries')} ` +
      `totalling ${formatMinor(ledgerTotal)}, a difference of ` +
      `${formatMinor(absMinor(subMinor(ledgerTotal, sourceTotal)))}.`,
    [amountEvidence(sourceTotal, ledgerTotal)],
    action,
  );
}

/** The finding for records that fit each other equally well. */
function contested(group: RecordGroup, statedReason: string): ReconException {
  const lines: EvidenceLine[] = [
    ...group.sources.map((r) => ({ label: displayRef(r.externalRef), sourceMinor: r.amountMinor })),
    ...group.ledgers.map((r) => ({ label: displayRef(r.externalRef), ledgerMinor: r.amountMinor })),
  ];
  const hidden = lines.length - MAX_GROUP_EVIDENCE;
  return exceptionOf(
    'DUPLICATE_SUSPECTED',
    group.sources,
    group.ledgers,
    statedReason,
    hidden > 0
      ? [...lines.slice(0, MAX_GROUP_EVIDENCE), { label: 'Others', note: `${hidden} more records` }]
      : lines,
    'Pair them by hand, or confirm whether one was recorded twice.',
  );
}

/**
 * Reconciles one dataset.
 *
 * Runs strongest evidence first, each step seeing only what the ones before it
 * left, so a coincidence can never displace an agreeing reference.
 *
 * @param input - The two sides, the domain, the thresholds to apply, and any
 *   answers a reviewer has already given.
 * @returns Matches, exceptions, and summary statistics.
 *
 * @example
 * const result = reconcile({ domain: 'settlement', source, ledger, params });
 * result.stats.matchRate; // 0..1
 */
export function reconcile(input: ReconInput): ReconResult {
  const { params } = input;
  // Everything below walks these in order, so sorting once here is what makes
  // the output independent of the order rows were uploaded or read back in.
  const allSources = [...input.source].sort(byContent);
  const allLedgers = [...input.ledger].sort(byContent);
  const availableSource: Pool = new Map(allSources.map((record) => [record.id, record]));
  const availableLedger: Pool = new Map(allLedgers.map((record) => [record.id, record]));

  const matches: Match[] = [];
  const exceptions: ReconException[] = [];

  /** Takes records out of circulation so no later step can reconsider them. */
  const consume = (
    sources: readonly NormalizedRecord[],
    ledgers: readonly NormalizedRecord[],
  ): void => {
    for (const record of sources) availableSource.delete(record.id);
    for (const record of ledgers) availableLedger.delete(record.id);
  };

  /** Records a match and takes its participants out of circulation. */
  const addMatch = (
    status: Match['status'],
    sources: readonly NormalizedRecord[],
    ledgers: readonly NormalizedRecord[],
    tier: MatchTier,
    rationale: string,
    ifRejected: readonly ReconException[] = [...sources, ...ledgers].map(unmatched),
  ): void => {
    const [source, ledger] = [sources[0], ledgers[0]];
    matches.push({
      sourceRecordIds: sources.map((record) => record.id),
      ledgerEntryIds: ledgers.map((record) => record.id),
      tier,
      status,
      amountDeltaMinor: subMinor(totalOf(ledgers), totalOf(sources)),
      dayDelta:
        source !== undefined && ledger !== undefined ? daysBetween(ledger.date, source.date) : 0,
      rationale,
      ifRejected: status === 'auto' ? [] : ifRejected,
    });
    consume(sources, ledgers);
  };

  /** Reports a group nobody but a person can sort out. */
  const addContested = (group: RecordGroup, statedReason: string): void => {
    exceptions.push(contested(group, statedReason));
    consume(group.sources, group.ledgers);
  };

  // --- Earlier answers -----------------------------------------------------
  const decisions: readonly MatchDecision[] = input.decisions ?? [];
  const rejected = new Set(
    decisions
      .filter((decision) => decision.verdict === 'rejected')
      .map((decision) => decisionKey(decision.sourceKeys, decision.ledgerKeys)),
  );
  /** Has a person already said these records do not belong together? */
  const isRuledOut = (
    sources: readonly NormalizedRecord[],
    ledgers: readonly NormalizedRecord[],
  ): boolean =>
    rejected.size > 0 && rejected.has(decisionKey(sources.map(recordKey), ledgers.map(recordKey)));
  const isPairRuledOut = (source: NormalizedRecord, ledger: NormalizedRecord): boolean =>
    isRuledOut([source], [ledger]);

  // --- 1. Same reference, same amount, one on each side --------------------
  // Dates are deliberately not consulted. A payout that settled late still
  // reconciles; lateness is reported afterwards as an advisory.
  const matchExactPairs = (): void => {
    for (const { sources, ledgers } of groupBySharedKey(
      availableSource,
      availableLedger,
      exactRefKey,
    )) {
      const source = sources[0];
      if (source === undefined || sources.length > 1 || ledgers.length > 1) continue;
      addMatch(
        'auto',
        sources,
        ledgers,
        'EXACT_REF',
        `Reference ${source.externalRef} and amount match exactly.`,
      );
    }
  };
  matchExactPairs();

  // --- 2. Pairs a person has already confirmed -----------------------------
  // After the exact pairs, so an old answer cannot take a record whose proper
  // counterpart has since turned up. Before everything else, so it stands even
  // if a new file makes the same records look ambiguous.
  if (decisions.some((decision) => decision.verdict === 'accepted')) {
    /** Available records by key; `null` where two rows are indistinguishable. */
    const indexOf = (pool: Pool): Map<string, NormalizedRecord | null> => {
      const index = new Map<string, NormalizedRecord | null>();
      for (const record of pool.values()) {
        const key = recordKey(record);
        index.set(key, index.has(key) ? null : record);
      }
      return index;
    };
    const [sourceByKey, ledgerByKey] = [indexOf(availableSource), indexOf(availableLedger)];
    for (const decision of decisions) {
      if (decision.verdict !== 'accepted') continue;
      const sources = decision.sourceKeys.map((key) => sourceByKey.get(key));
      const ledgers = decision.ledgerKeys.map((key) => ledgerByKey.get(key));
      const isFree = (pool: Pool) => (record: NormalizedRecord | null | undefined) =>
        record !== null && record !== undefined && pool.has(record.id);
      // Any record changed, gone, taken or indistinguishable: ask again.
      if (!sources.every(isFree(availableSource)) || !ledgers.every(isFree(availableLedger))) {
        continue;
      }
      addMatch(
        'accepted',
        sources as NormalizedRecord[],
        ledgers as NormalizedRecord[],
        decision.tier,
        decision.tier === 'MANUAL'
          ? 'Paired by hand in an earlier run.'
          : 'Confirmed by a person in an earlier run.',
      );
    }
    // Pairing one of two copies by hand can leave the other with one candidate.
    matchExactPairs();
  }

  // --- 3. Same reference and amount, several copies ------------------------
  for (const group of groupBySharedKey(availableSource, availableLedger, exactRefKey)) {
    const record = group.sources[0];
    if (record === undefined) continue;
    addContested(
      group,
      `${record.externalRef} for ${formatMinor(record.amountMinor)} appears ` +
        `${counted(group.sources.length, 'time', 'times')} in the source and ` +
        `${counted(group.ledgers.length, 'time', 'times')} in the ledger, so it is not clear ` +
        `which belongs to which.`,
    );
  }

  // --- 4. Instalments of one reference that add up --------------------------
  // The shared reference names the set, so nothing is searched for and neither
  // its size nor how far apart the instalments fell matters.
  const ledgersByRef = new Map<string, NormalizedRecord[]>();
  for (const ledger of availableLedger.values()) {
    if (ledger.normalizedRef.length === 0) continue;
    append(ledgersByRef, ledger.normalizedRef, ledger);
  }
  const instalmentsOf = new Map<string, NormalizedRecord[]>();
  for (const source of availableSource.values()) {
    const parent = refLineage(source.externalRef).find((ref) => ledgersByRef.has(ref));
    if (parent === undefined) continue;
    append(instalmentsOf, parent, source);
  }
  for (const [ref, instalments] of instalmentsOf) {
    const ledgers = ledgersByRef.get(ref) ?? [];
    const ledger = ledgers[0];
    if (ledger === undefined || ledgers.length > 1 || instalments.length < 2) continue;
    if (totalOf(instalments) !== ledger.amountMinor) continue;
    addMatch(
      'auto',
      instalments,
      [ledger],
      'PARTIAL_SET',
      `${instalments.length} source records together total ${formatMinor(ledger.amountMinor)}, ` +
        `matching this ledger entry exactly.`,
    );
    exceptions.push(
      exceptionOf(
        'PARTIAL_PAYMENT',
        instalments,
        [ledger],
        `${ledger.externalRef} was satisfied by ${instalments.length} separate payments totalling ` +
          `${formatMinor(ledger.amountMinor)}.`,
        instalments.map((record) => ({
          label: record.externalRef,
          sourceMinor: record.amountMinor,
        })),
      ),
    );
  }

  // --- 5 and 6. Same reference, different amount ---------------------------
  // Before any step that ignores references. Otherwise an unrelated record that
  // happens to equal the wrong amount claims it, and the mismatch is never seen.
  for (const group of groupBySharedKey(availableSource, availableLedger, (record) =>
    record.normalizedRef.length === 0 ? null : record.normalizedRef,
  )) {
    const { sources, ledgers } = group;
    const source = sources[0];
    if (source === undefined) continue;
    const gap = absMinor(subMinor(totalOf(ledgers), totalOf(sources)));
    const isPair = sources.length === 1 && ledgers.length === 1;

    if (gap === 0n) {
      addContested(
        group,
        `${source.externalRef} covers ${counted(sources.length, 'source record', 'source records')} and ` +
          `${counted(ledgers.length, 'ledger entry', 'ledger entries')} with the same total but ` +
          `different amounts, so it is not clear which belongs to which.`,
      );
      continue;
    }
    const finding = amountMismatch(sources, ledgers);
    if (isPair && gap <= params.amountToleranceFloorMinor && !isRuledOut(sources, ledgers)) {
      addMatch(
        'suggested',
        sources,
        ledgers,
        'FUZZY_REF',
        `Reference ${source.externalRef} matches exactly, but the amounts are ` +
          `${formatMinor(gap)} apart, which may be rounding.`,
        [finding],
      );
      continue;
    }
    exceptions.push(finding);
    consume(sources, ledgers);
  }

  // --- 7. Same amount, close dates -----------------------------------------
  for (const group of sameAmountGroups(
    [...availableSource.values()],
    [...availableLedger.values()],
    params,
    isPairRuledOut,
  )) {
    const [source, ledger] = [group.sources[0], group.ledgers[0]];
    if (source === undefined || ledger === undefined) continue;
    if (group.sources.length > 1 || group.ledgers.length > 1) {
      addContested(
        group,
        `${counted(group.sources.length, 'source record', 'source records')} and ` +
          `${counted(group.ledgers.length, 'ledger entry', 'ledger entries')} share the amount ` +
          `${formatMinor(source.amountMinor)} on nearby dates, and nothing else says which ` +
          `belongs to which.`,
      );
      continue;
    }
    const days = Math.abs(daysBetween(ledger.date, source.date));
    addMatch(
      'suggested',
      [source],
      [ledger],
      'EXACT_AMOUNT_DATE',
      `The amounts are equal and the dates are ${days === 0 ? 'the same' : `${counted(days, 'day', 'days')} apart`}, ` +
        (source.normalizedRef.length === 0 || ledger.normalizedRef.length === 0
          ? `but ${named(source)} and ${named(ledger)} cannot be compared by reference.`
          : `but the references ${source.externalRef} and ${ledger.externalRef} do not agree.`),
    );
  }

  // --- 8. Similar reference, close amount, close dates ---------------------
  for (const group of similarRefGroups(
    [...availableSource.values()],
    [...availableLedger.values()],
    params,
    isPairRuledOut,
  )) {
    const [source, ledger] = [group.sources[0], group.ledgers[0]];
    if (source === undefined || ledger === undefined) continue;
    if (group.sources.length > 1 || group.ledgers.length > 1) {
      addContested(
        group,
        `${counted(group.sources.length, 'source record', 'source records')} and ` +
          `${counted(group.ledgers.length, 'ledger entry', 'ledger entries')} have similar ` +
          `references and close amounts, including ${source.externalRef} and ` +
          `${ledger.externalRef}, so it is not clear which belongs to which.`,
      );
      continue;
    }
    const gap = absMinor(subMinor(ledger.amountMinor, source.amountMinor));
    addMatch(
      'suggested',
      [source],
      [ledger],
      'FUZZY_REF',
      `Reference ${source.externalRef} resembles ${ledger.externalRef}, and the amounts are ` +
        `${formatMinor(gap)} apart.`,
    );
  }

  // --- 9. Nearby payments that add up --------------------------------------
  // Every answer is worked out before any is used. Taking them one ledger entry
  // at a time would let an early entry use up a payment a later one needed.
  const sourcesByDate = new Map<string, NormalizedRecord[]>();
  for (const source of availableSource.values()) {
    append(sourcesByDate, source.date, source);
  }
  const setsFor = new Map<NormalizedRecord, (readonly NormalizedRecord[])[]>();
  const ledgersUsing = new Map<NormalizedRecord, NormalizedRecord[]>();
  for (const ledger of availableLedger.values()) {
    const instalments = (instalmentsOf.get(ledger.normalizedRef) ?? []).filter((record) =>
      availableSource.has(record.id),
    );
    const candidates =
      instalments.length >= 2 && instalments.length <= params.maxPartialCandidates
        ? instalments
        : partialSetCandidates(ledger, sourcesByDate, params);
    const sets = findExactSubsets(candidates, ledger.amountMinor, params).filter(
      (set) => !isRuledOut(set, [ledger]),
    );
    if (sets.length === 0) continue;
    setsFor.set(ledger, [...sets]);
    for (const source of new Set(sets.flat())) append(ledgersUsing, source, ledger);
  }
  for (const group of linkedGroups(ledgersUsing.keys(), (record) =>
    record.side === 'source'
      ? (ledgersUsing.get(record) ?? [])
      : (setsFor.get(record) ?? []).flat(),
  )) {
    const ledger = group.ledgers[0];
    const sets = group.ledgers.flatMap((entry) => setsFor.get(entry) ?? []);
    if (ledger === undefined) continue;
    if (sets.length > 1) {
      addContested(
        group,
        `${counted(group.ledgers.length, 'ledger entry', 'ledger entries')}, including ` +
          `${named(ledger)}, can be made up in ${sets.length} different ways from nearby ` +
          `payments, so it is not clear which is right.`,
      );
      continue;
    }
    addMatch(
      'suggested',
      group.sources,
      [ledger],
      'PARTIAL_SET',
      `${group.sources.length} payments near this date add up to exactly ` +
        `${formatMinor(ledger.amountMinor)}, but their references do not say they belong to ` +
        `${named(ledger)}.`,
    );
  }

  // --- 10. Genuinely unmatched ---------------------------------------------
  for (const record of [...availableSource.values(), ...availableLedger.values()]) {
    exceptions.push(unmatched(record));
  }

  // --- Advisory: timing ----------------------------------------------------
  // Raised against automatic matches: the money is accounted for, it simply
  // moved on a different day. This is why the exception is low severity. A
  // person accepting a suggestion has already seen both dates.
  const sourceById = new Map(allSources.map((record) => [record.id, record]));
  const ledgerById = new Map(allLedgers.map((record) => [record.id, record]));
  for (const match of matches) {
    if (match.status !== 'auto' || Math.abs(match.dayDelta) <= params.dateWindowDays) continue;
    exceptions.push(
      exceptionOf(
        'TIMING_DIFFERENCE',
        match.sourceRecordIds.flatMap((id) => sourceById.get(id) ?? []),
        match.ledgerEntryIds.flatMap((id) => ledgerById.get(id) ?? []),
        `Settled ${Math.abs(match.dayDelta)} days ${match.dayDelta > 0 ? 'after' : 'before'} the ` +
          `ledger date, outside the ±${params.dateWindowDays} day window.`,
        [{ label: 'Day difference', note: `${match.dayDelta} days` }],
      ),
    );
  }

  // --- Advisory: settlement arithmetic ------------------------------------
  // Checked on source records only: the settlement report is the external claim
  // being verified, and the ledger's copy of it is not independent evidence.
  if (input.domain === 'settlement') {
    for (const record of allSources) {
      if (record.detail.kind !== 'settlement') continue;
      const detail: SettlementDetail = record.detail;
      // Without both figures there is no arithmetic to check. Reading a missing
      // sale amount as zero would flag every row of a net-only file.
      if (detail.grossMinor === undefined || detail.feesMinor === undefined) continue;
      const refundsMinor = detail.refundsMinor ?? ZERO_MINOR;
      const chargebacksMinor = detail.chargebacksMinor ?? ZERO_MINOR;
      const implied = subMinor(
        subMinor(subMinor(detail.grossMinor, detail.feesMinor), refundsMinor),
        chargebacksMinor,
      );
      if (implied === detail.netMinor) continue;
      exceptions.push(
        exceptionOf(
          'FEE_VARIANCE',
          [record],
          [],
          `${record.externalRef}: stated net of ${formatMinor(detail.netMinor)} does not equal ` +
            `gross minus fees, refunds and chargebacks, which comes to ${formatMinor(implied)}.`,
          [
            { label: 'Gross', sourceMinor: detail.grossMinor },
            { label: 'Fees', sourceMinor: detail.feesMinor },
            { label: 'Refunds', sourceMinor: refundsMinor },
            { label: 'Chargebacks', sourceMinor: chargebacksMinor },
            { label: 'Stated net', sourceMinor: detail.netMinor },
            {
              label: 'Implied net',
              sourceMinor: implied,
              note: `differs by ${formatMinor(absMinor(subMinor(detail.netMinor, implied)))}`,
            },
          ],
          'Check the fee schedule applied to this payout.',
        ),
      );
    }
  }

  // --- Ordering and statistics --------------------------------------------
  // Highest severity first, then largest amount, so the costliest unexplained
  // gaps surface at the top of the queue. Ties break on the record id, keeping
  // output byte-identical across runs.
  const amountOf = (exception: ReconException): bigint => {
    const line = exception.evidence[0];
    if (line === undefined) return 0n;
    const value = line.sourceMinor ?? line.ledgerMinor ?? toMinor(0n);
    return absMinor(value);
  };
  exceptions.sort((a, b) => {
    const bySeverity = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
    if (bySeverity !== 0) return bySeverity;
    const byAmount = amountOf(b) - amountOf(a);
    if (byAmount !== 0n) return byAmount > 0n ? 1 : -1;
    const idA = `${a.type}|${a.sourceRecordIds[0] ?? ''}|${a.ledgerEntryIds[0] ?? ''}`;
    const idB = `${b.type}|${b.sourceRecordIds[0] ?? ''}|${b.ledgerEntryIds[0] ?? ''}`;
    return idA < idB ? -1 : idA > idB ? 1 : 0;
  });

  const matchesByTier: Record<MatchTier, number> = {
    EXACT_REF: 0,
    EXACT_AMOUNT_DATE: 0,
    FUZZY_REF: 0,
    PARTIAL_SET: 0,
    MANUAL: 0,
  };
  let matchedCount = 0;
  let suggestedCount = 0;
  for (const match of matches) {
    matchesByTier[match.tier] += 1;
    // Every record is in at most one match, so these never double-count.
    if (match.status === 'suggested') suggestedCount += match.sourceRecordIds.length;
    else matchedCount += match.sourceRecordIds.length;
  }

  const exceptionsByType: Partial<Record<ExceptionType, number>> = {};
  for (const exception of exceptions) {
    exceptionsByType[exception.type] = (exceptionsByType[exception.type] ?? 0) + 1;
  }

  const stats: ReconStats = {
    sourceCount: input.source.length,
    ledgerCount: input.ledger.length,
    matchedCount,
    suggestedCount,
    exceptionCount: exceptions.length,
    matchRate: input.source.length === 0 ? 0 : matchedCount / input.source.length,
    matchesByTier,
    exceptionsByType,
  };

  return { matches, exceptions, stats, params };
}
