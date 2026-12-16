/**
 * A reviewer's answers about matches: accept, reject, reopen, pair by hand.
 *
 * The engine only suggests a pair whose references do not agree. These functions
 * record what a person decided about it. The writes happen in the database, in
 * one transaction with the recount of the run, so a total can never disagree
 * with the answers behind it.
 *
 * @see docs/ARCHITECTURE.md §4
 * @see docs/DATA_MODEL.md §4.8
 * @module
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { daysBetween } from '@/core/dates';
import { formatMinor, subMinor, sumMinor } from '@/core/money';
import { amountsAgree, recordKey } from '@/core/reconcile/tiers';
import type { NormalizedRecord, ReconParams } from '@/core/types';
import { RECORD_COLUMNS, toNormalizedRecord, type RecordRow } from './pipeline';
import { decodeFromJsonb } from './serialize';
import { fetchByIds } from './supabase/query';

/** What a person can say about a suggestion. `suggested` means "ask me again". */
export const ANSWERS = ['accepted', 'rejected', 'suggested'] as const;

export type Answer = (typeof ANSWERS)[number];

/**
 * Records one answer about one match or many.
 *
 * All or nothing: if any of them cannot be changed, none are.
 *
 * @param client - Supabase client bound to the signed-in user's session.
 * @param matchIds - The matches being answered.
 * @param answer - What the person decided.
 * @throws {Error} If a match is not theirs, or was matched automatically.
 */
export async function decideMatches(
  client: SupabaseClient,
  matchIds: readonly string[],
  answer: Answer,
): Promise<void> {
  const { error } = await client.rpc('decide_matches', {
    p_match_ids: matchIds,
    p_status: answer,
  });
  if (error !== null) throw new Error(`Nothing was changed: ${error.message}`);
}

/** One hand-made pairing: the payments that settle one ledger entry. */
export interface HandMadePair {
  readonly sourceIds: readonly string[];
  readonly ledgerId: string;
}

/**
 * Matches records from a contested group as a person has paired them.
 *
 * The payments must come to the ledger entry's amount within the tolerance the
 * run used. A pair that does not add up is a discrepancy, and pairing it would
 * make the difference disappear from the exception list.
 *
 * @param client - Supabase client bound to the signed-in user's session.
 * @param exceptionId - The contested group the records belong to.
 * @param pairs - The pairings to save.
 * @throws {Error} If the group is not theirs, a pair does not add up, or a
 *   record is outside the group or already matched. Nothing is saved.
 */
export async function pairByHand(
  client: SupabaseClient,
  exceptionId: string,
  pairs: readonly HandMadePair[],
): Promise<void> {
  if (pairs.length === 0) throw new Error('Choose at least one pair.');

  const { data, error: readError } = await client
    .from('exceptions')
    .select('recon_runs!inner(params)')
    .eq('id', exceptionId)
    .maybeSingle();
  if (readError !== null) throw new Error(`Could not read the group: ${readError.message}`);
  if (data === null) throw new Error('That group could not be found.');
  const params = decodeFromJsonb(
    (data as unknown as { recon_runs: { params: unknown } }).recon_runs.params,
  ) as ReconParams;

  const [sources, ledgers] = await Promise.all([
    fetchByIds<RecordRow>(pairs.flatMap((pair) => pair.sourceIds), (batch) =>
      client.from('source_records').select(RECORD_COLUMNS).in('id', batch),
    ),
    fetchByIds<RecordRow>(pairs.map((pair) => pair.ledgerId), (batch) =>
      client.from('ledger_entries').select(RECORD_COLUMNS).in('id', batch),
    ),
  ]);
  const byId = new Map<string, NormalizedRecord>([
    ...sources.map((row) => [row.id, toNormalizedRecord(row, 'source')] as const),
    ...ledgers.map((row) => [row.id, toNormalizedRecord(row, 'ledger')] as const),
  ]);
  const recordOf = (id: string): NormalizedRecord => {
    const record = byId.get(id);
    if (record === undefined) throw new Error('One of those records could not be found.');
    return record;
  };

  const rows = pairs.map((pair) => {
    const payments = pair.sourceIds.map(recordOf);
    const ledger = recordOf(pair.ledgerId);
    const first = payments[0];
    if (first === undefined) throw new Error('Each ledger entry needs at least one payment.');
    const total = sumMinor(payments.map((record) => record.amountMinor));
    if (!amountsAgree(total, ledger.amountMinor, params)) {
      throw new Error(
        `The payments chosen for ${ledger.externalRef} come to ${formatMinor(total)}, ` +
          `but it is for ${formatMinor(ledger.amountMinor)}.`,
      );
    }
    return {
      source_record_ids: pair.sourceIds,
      ledger_entry_ids: [pair.ledgerId],
      source_keys: payments.map(recordKey),
      ledger_keys: [recordKey(ledger)],
      amount_delta_minor: subMinor(ledger.amountMinor, total).toString(),
      day_delta: daysBetween(ledger.date, first.date),
    };
  });

  const { error } = await client.rpc('pair_records', {
    p_exception_id: exceptionId,
    p_pairs: rows,
  });
  if (error !== null) throw new Error(`Nothing was saved: ${error.message}`);
}
