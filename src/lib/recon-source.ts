/**
 * Supabase-backed data source for the Q&A agent.
 *
 * Mirrors `src/ai/fixture-source.ts` shape for shape. That correspondence is
 * deliberate: grounding is verified against the fixture source with the real
 * model, and the verification only transfers if production returns the same
 * shapes.
 *
 * Every query here is a read, scoped to one run. There is no method that writes
 * and none that computes — the agent can only report what the deterministic
 * engine already decided.
 *
 * @see docs/ARCHITECTURE.md §1
 * @module
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { readSearchTerm, type ReconDataSource } from '@/ai/agent-tools';
import { formatMinor, toMinor } from '@/core/money';
import type { SettlementDetail } from '@/core/types';
import { decodeFromJsonb, readMinorColumn } from './serialize';
import { fetchAll } from './supabase/query';

/** How many rows a search returns. Enough to answer, small enough to stay readable. */
const SEARCH_LIMIT = 10;

/** An evidence line as stored. */
interface StoredEvidence {
  readonly label: string;
  readonly sourceMinor?: bigint;
  readonly ledgerMinor?: bigint;
  readonly note?: string;
}

/**
 * Builds a read-only data source over one reconciliation run.
 *
 * @param client - Supabase client bound to the signed-in user's session, so RLS
 *   scopes every read to their own data.
 * @param runId - The run being discussed.
 * @param datasetId - The dataset the run belongs to.
 */
export function createSupabaseDataSource(
  client: SupabaseClient,
  runId: string,
  datasetId: string,
): ReconDataSource {
  /** Formats a stored evidence array for the model. */
  const presentEvidence = (raw: unknown): Record<string, string>[] => {
    const lines = (decodeFromJsonb(raw) ?? []) as StoredEvidence[];
    return lines.map((line) => ({
      label: line.label,
      ...(line.sourceMinor === undefined
        ? {}
        : { source: formatMinor(toMinor(line.sourceMinor)) }),
      ...(line.ledgerMinor === undefined
        ? {}
        : { ledger: formatMinor(toMinor(line.ledgerMinor)) }),
      ...(line.note === undefined ? {} : { note: line.note }),
    }));
  };

  /** Resolves record ids to their external references. */
  const referencesFor = async (ids: readonly string[]): Promise<string> => {
    if (ids.length === 0) return '';
    const [{ data: sources }, { data: ledgers }] = await Promise.all([
      client.from('source_records').select('external_ref').in('id', ids).limit(1),
      client.from('ledger_entries').select('external_ref').in('id', ids).limit(1),
    ]);
    const row = [...(sources ?? []), ...(ledgers ?? [])][0] as
      | { external_ref: string }
      | undefined;
    return row?.external_ref ?? '';
  };

  return {
    async getReconciliationSummary() {
      const [{ data: run }, exceptions, matches] = await Promise.all([
        client
          .from('recon_runs')
          .select('match_rate, source_count, ledger_count, matched_count, exception_count')
          .eq('id', runId)
          .maybeSingle(),
        fetchAll<{ type: string; severity: string }>((from, to) =>
          client
            .from('exceptions')
            .select('type, severity')
            .eq('recon_run_id', runId)
            .order('id')
            .range(from, to),
        ),
        fetchAll<{ tier: string }>((from, to) =>
          client.from('matches').select('tier').eq('recon_run_id', runId).order('id').range(from, to),
        ),
      ]);

      if (run === null) return { error: 'That reconciliation run was not found.' };
      const summary = run as {
        match_rate: number;
        source_count: number;
        ledger_count: number;
        matched_count: number;
        exception_count: number;
      };

      const byType: Record<string, number> = {};
      const bySeverity: Record<string, number> = {};
      for (const row of exceptions) {
        byType[row.type] = (byType[row.type] ?? 0) + 1;
        bySeverity[row.severity] = (bySeverity[row.severity] ?? 0) + 1;
      }
      const byTier: Record<string, number> = {};
      for (const row of matches) {
        byTier[row.tier] = (byTier[row.tier] ?? 0) + 1;
      }

      return {
        matchRate: `${(summary.match_rate * 100).toFixed(1)}%`,
        sourceRecords: summary.source_count,
        ledgerRecords: summary.ledger_count,
        matchedRecords: summary.matched_count,
        exceptions: summary.exception_count,
        matchesByTier: byTier,
        exceptionsByType: byType,
        exceptionsBySeverity: bySeverity,
        severityMeaning: {
          high: 'Money is unaccounted for.',
          medium: 'A human decision is required.',
          low: 'The discrepancy is explained — the money is accounted for.',
        },
      };
    },

    async getExceptionDetail(exceptionId: string) {
      const { data } = await client
        .from('exceptions')
        .select(
          'id, type, severity, stated_reason, evidence, suggested_action, source_record_ids, ledger_entry_ids',
        )
        .eq('id', exceptionId)
        .eq('recon_run_id', runId)
        .maybeSingle();

      if (data === null) return { error: `No exception with id "${exceptionId}" in this run.` };
      const row = data as {
        id: string;
        type: string;
        severity: string;
        stated_reason: string;
        evidence: unknown;
        suggested_action: string | null;
        source_record_ids: string[];
        ledger_entry_ids: string[];
      };

      return {
        id: row.id,
        type: row.type,
        severity: row.severity,
        reference: await referencesFor([...row.source_record_ids, ...row.ledger_entry_ids]),
        statedReason: row.stated_reason,
        evidence: presentEvidence(row.evidence),
        suggestedAction: row.suggested_action,
      };
    },

    async getSettlementBreakdown(reference: string) {
      const present = (row: unknown) => {
        if (row === null || row === undefined) return null;
        const record = row as {
          external_ref: string;
          txn_date: string;
          amount_minor: string | number;
          detail: unknown;
        };
        const detail = decodeFromJsonb(record.detail) as SettlementDetail;
        if (detail?.kind !== 'settlement') return null;
        return {
          reference: record.external_ref,
          date: record.txn_date,
          gross: formatMinor(toMinor(detail.grossMinor)),
          fees: formatMinor(toMinor(detail.feesMinor)),
          feeLines: detail.feeLines.map((line) => ({
            label: line.label,
            amount: formatMinor(toMinor(line.amountMinor)),
          })),
          refunds: formatMinor(toMinor(detail.refundsMinor)),
          chargebacks: formatMinor(toMinor(detail.chargebacksMinor)),
          net: formatMinor(readMinorColumn(record.amount_minor)),
        };
      };

      const columns = 'external_ref, txn_date, amount_minor, detail';
      const [{ data: source }, { data: ledger }] = await Promise.all([
        client
          .from('source_records')
          .select(columns)
          .eq('dataset_id', datasetId)
          .ilike('external_ref', reference.trim())
          .maybeSingle(),
        client
          .from('ledger_entries')
          .select(columns)
          .eq('dataset_id', datasetId)
          .ilike('external_ref', reference.trim())
          .maybeSingle(),
      ]);

      const sourceSide = present(source);
      const ledgerSide = present(ledger);
      if (sourceSide === null && ledgerSide === null) {
        return { error: `No settlement record found for "${reference}".` };
      }
      return { source: sourceSide, ledger: ledgerSide };
    },

    async findRecords(query: string) {
      const term = readSearchTerm(query);
      if (term.text.length === 0) return { error: 'A search term is required.' };

      /** A record as this search reads it. */
      interface FoundRecord {
        readonly id: string;
        readonly external_ref: string;
        readonly txn_date: string;
        readonly amount_minor: string | number;
      }

      /**
       * Unwraps a response, failing loudly. Reporting a failed query as "no
       * records found" would have the agent state something false about money.
       */
      const rowsOf = <T,>(response: {
        data: readonly unknown[] | null;
        error: { message: string } | null;
      }): T[] => {
        if (response.error !== null) throw new Error(response.error.message);
        return (response.data ?? []) as T[];
      };

      /** Finds one side's records under every reading of the term. */
      const searchSide = async (table: 'source_records' | 'ledger_entries') => {
        // One more than is shown, so the result can say whether it was cut short.
        const base = () =>
          client
            .from(table)
            .select('id, external_ref, txn_date, amount_minor')
            .eq('dataset_id', datasetId)
            .order('id')
            .limit(SEARCH_LIMIT + 1);
        const responses = await Promise.all([
          base().ilike('external_ref', `%${term.text}%`),
          ...(term.date === undefined ? [] : [base().eq('txn_date', term.date)]),
          ...(term.amountMinor === undefined
            ? []
            : [
                base().in('amount_minor', [
                  term.amountMinor.toString(),
                  (-term.amountMinor).toString(),
                ]),
              ]),
        ]);
        const found = responses.flatMap((response) => rowsOf<FoundRecord>(response));
        return [...new Map(found.map((record) => [record.id, record])).values()];
      };

      const [sources, ledgers] = await Promise.all([
        searchSide('source_records'),
        searchSide('ledger_entries'),
      ]);

      const searchExceptions = () =>
        client
          .from('exceptions')
          .select('id, type, severity, stated_reason')
          .eq('recon_run_id', runId)
          .order('id')
          .limit(SEARCH_LIMIT);
      // A stated reason need not mention the date or amount searched for, so the
      // findings attached to the records just found are looked up as well.
      const exceptions = (
        await Promise.all([
          searchExceptions().ilike('stated_reason', `%${term.text}%`),
          searchExceptions().overlaps('source_record_ids', sources.map((record) => record.id)),
          searchExceptions().overlaps('ledger_entry_ids', ledgers.map((record) => record.id)),
        ])
      ).flatMap((response) => rowsOf<{ id: string }>(response));

      const asRecord = (side: 'source' | 'ledger') => (record: FoundRecord) => ({
        id: record.id,
        side,
        reference: record.external_ref,
        date: record.txn_date,
        amount: formatMinor(readMinorColumn(record.amount_minor)),
      });

      return {
        moreRecordsExist: sources.length > SEARCH_LIMIT || ledgers.length > SEARCH_LIMIT,
        records: [
          ...sources.slice(0, SEARCH_LIMIT).map(asRecord('source')),
          ...ledgers.slice(0, SEARCH_LIMIT).map(asRecord('ledger')),
        ],
        exceptions: [...new Map(exceptions.map((row) => [row.id, row])).values()].slice(
          0,
          SEARCH_LIMIT,
        ),
      };
    },
  };
}
