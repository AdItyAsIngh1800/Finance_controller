/**
 * Ingestion and reconciliation, between the pure core and the HTTP layer.
 *
 * The reconciliation engine itself stays untouched by any of this: it is handed
 * plain records and returns plain results. Everything database-shaped lives
 * here, which is what keeps `src/core/` free of a client and testable without
 * mocks.
 *
 * @see docs/ARCHITECTURE.md §5 — data flow
 * @module
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { parseBankCsv } from '@/core/adapters/bank';
import {
  layoutKey,
  readWithLayout,
  splitAtHeader,
  type FileLayout,
} from '@/core/adapters/columns';
import { parseGrid } from '@/core/adapters/csv';
import { parseSettlementCsv } from '@/core/adapters/settlement';
import { isIsoDate } from '@/core/dates';
import { parseMinor } from '@/core/money';
import { normalizeRef } from '@/core/refs';
import type { AdapterResult, RowError } from '@/core/adapters/types';
import { DEFAULT_RECON_PARAMS } from '@/core/reconcile/config';
import { reconcile } from '@/core/reconcile/engine';
import { recordKey } from '@/core/reconcile/tiers';
import type {
  Domain,
  IsoDate,
  MatchDecision,
  MatchStatus,
  MatchTier,
  NormalizedRecord,
  RecordDetail,
  RecordSide,
  ReconException,
  ReconResult,
  SettlementDetail,
} from '@/core/types';
import { outsidePeriodMessage } from './period';
import { decodeFromJsonb, encodeForJsonb, readMinorColumn } from './serialize';
import { fetchAll } from './supabase/query';

/** Which table holds a given side of a dataset. */
function tableForSide(side: RecordSide): 'source_records' | 'ledger_entries' {
  return side === 'source' ? 'source_records' : 'ledger_entries';
}

/**
 * Parses an uploaded file using the adapter for its domain.
 *
 * @throws {Error} If the domain has no adapter yet.
 */
function parseForDomain(domain: Domain, text: string, side: RecordSide): AdapterResult {
  switch (domain) {
    case 'settlement':
      return parseSettlementCsv(text, side);
    case 'bank':
      return parseBankCsv(text, side);
  }
}

/** The outcome of an ingestion attempt. */
export interface IngestResult {
  /** How many records were written. Zero when the upload was rejected. */
  readonly inserted: number;
  /** Row-level problems. Non-empty means nothing was written. */
  readonly errors: readonly RowError[];
  /** Something worth saying about a file that did load, or `null`. */
  readonly note: string | null;
}

/**
 * Replaces one side of a dataset with the contents of an uploaded CSV.
 *
 * Two deliberate behaviours:
 *
 * **Rejection is all-or-nothing.** A single malformed row rejects the whole
 * file. Partial ingestion is worse than none here — a ledger missing rows
 * reconciles into a pile of spurious unmatched exceptions that are
 * indistinguishable from real findings.
 *
 * **Uploading replaces rather than appends.** This makes re-uploading the same
 * file idempotent by construction, without needing to hash contents to detect a
 * repeat, and it matches what a user means by "upload my ledger".
 *
 * @param client - Supabase client bound to the signed-in user's session.
 * @param options - Dataset, side, domain, and file contents. `layout` says which
 *   column is which when the file is not in the app's own layout; it is
 *   remembered once the file has loaded. `period` is the dataset's month, used
 *   only to say how many rows fall outside it.
 * @returns How many records were written, or the errors that prevented it.
 */
export async function ingestCsv(
  client: SupabaseClient,
  options: {
    readonly datasetId: string;
    readonly domain: Domain;
    readonly side: RecordSide;
    readonly text: string;
    readonly layout?: FileLayout;
    readonly period: IsoDate | null;
  },
): Promise<IngestResult> {
  const { datasetId, domain, side, text, layout, period } = options;
  const parsed =
    layout === undefined
      ? parseForDomain(domain, text, side)
      : readWithLayout(text, domain, side, layout);

  if (parsed.errors.length > 0) {
    return { inserted: 0, errors: parsed.errors, note: null };
  }
  if (parsed.records.length === 0) {
    return {
      inserted: 0,
      errors: [{ lineNumber: 1, reason: 'file contains no data rows' }],
      note: null,
    };
  }

  const inserted = await replaceCsvSide(client, { datasetId, side, records: parsed.records });
  if (layout !== undefined) await rememberLayout(client, { domain, side, text, layout });
  const note = outsidePeriodMessage(parsed.records.map((record) => record.date), period);
  return { inserted, errors: [], note };
}

/**
 * Saves column choices for the next file with the same headings.
 *
 * Never throws: the file has already loaded, and failing the upload because its
 * layout was not remembered would report a loss that did not happen.
 */
async function rememberLayout(
  client: SupabaseClient,
  options: {
    readonly domain: Domain;
    readonly side: RecordSide;
    readonly text: string;
    readonly layout: FileLayout;
  },
): Promise<void> {
  const { domain, side, text, layout } = options;
  const { headings } = splitAtHeader(parseGrid(text), layout.headerLine);
  const { error } = await client.from('column_layouts').upsert(
    {
      domain,
      side,
      header_key: layoutKey(headings),
      // Undoing an Excel swap is about this one file, never the next.
      layout: { ...layout, unswapDates: false },
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'user_id,domain,side,header_key' },
  );
  if (error !== null) console.error(`Column choices were not remembered: ${error.message}`);
}

/**
 * Swaps one side's CSV rows for new ones, in a single transaction.
 *
 * Either every new row is stored and the old ones are retired, or nothing
 * changed. Retired rows are kept if a run has used them, so that run can still
 * show what it was talking about, and deleted if none has. Records confirmed from documents are left alone; they did not come from the
 * file being replaced.
 *
 * ponytail: the whole side travels in one request, so the ceiling is the
 * gateway's body limit. Load through a staging table if files outgrow it.
 *
 * @param client - Supabase client bound to the signed-in user's session.
 * @param options - Dataset, side, and the records to store.
 * @returns How many rows were written.
 * @throws {Error} If nothing was saved, including when the dataset is not theirs.
 *
 * @see docs/DATA_MODEL.md §4.8
 */
export async function replaceCsvSide(
  client: SupabaseClient,
  options: {
    readonly datasetId: string;
    readonly side: RecordSide;
    readonly records: readonly NormalizedRecord[];
  },
): Promise<number> {
  const { datasetId, side, records } = options;
  const { data, error } = await client.rpc('replace_csv_side', {
    p_dataset_id: datasetId,
    p_side: side,
    p_rows: records.map((record) => ({
      external_ref: record.externalRef,
      normalized_ref: record.normalizedRef,
      txn_date: record.date,
      amount_minor: record.amountMinor.toString(),
      description: record.description,
      detail: encodeForJsonb(record.detail),
    })),
  });
  if (error !== null) {
    throw new Error(`Could not save the ${side} records, so nothing was changed: ${error.message}`);
  }
  return data as number;
}

/** Columns needed to rebuild a {@link NormalizedRecord}. */
export const RECORD_COLUMNS =
  'id, external_ref, normalized_ref, txn_date, amount_minor, description, detail';

/** Shape of a persisted record row as read back for reconciliation. */
export interface RecordRow {
  readonly id: string;
  readonly external_ref: string;
  readonly normalized_ref: string;
  readonly txn_date: string;
  readonly amount_minor: string | number;
  readonly description: string | null;
  readonly detail: unknown;
}

/**
 * Converts a persisted row into the shape the engine consumes.
 *
 * The database identifier becomes the record id, so every match and exception
 * the engine emits refers to rows that can be looked up again — which is what
 * lets the Q&A agent trace an answer back to real data.
 */
export function toNormalizedRecord(row: RecordRow, side: RecordSide): NormalizedRecord {
  return {
    id: row.id,
    side,
    externalRef: row.external_ref,
    normalizedRef: row.normalized_ref,
    date: row.txn_date,
    amountMinor: readMinorColumn(row.amount_minor),
    description: row.description ?? '',
    detail: decodeFromJsonb(row.detail) as RecordDetail,
  };
}

/** Loads one side of a dataset. */
async function loadSide(
  client: SupabaseClient,
  datasetId: string,
  side: RecordSide,
): Promise<NormalizedRecord[]> {
  const rows = await fetchAll<RecordRow>((from, to) =>
    client
      .from(tableForSide(side))
      .select(RECORD_COLUMNS)
      .eq('dataset_id', datasetId)
      // Rows from replaced files are kept for the runs that used them.
      .is('superseded_at', null)
      // Ordered so the engine sees records in a stable sequence; without this the
      // database is free to return rows in any order and output could vary
      // between runs on identical data. Paging depends on it too.
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
      .range(from, to),
  );
  return rows.map((row) => toNormalizedRecord(row, side));
}

/** What a reviewer has already said about a dataset's records. */
interface EarlierAnswers {
  readonly decisions: readonly MatchDecision[];
  /** Workflow status last chosen for a finding, by {@link exceptionKey}. */
  readonly statusByKey: ReadonlyMap<string, string>;
}

/**
 * Identifies a finding by its type and the records it is about.
 *
 * Built from what the records say rather than their ids, so a finding marked
 * resolved stays resolved after the same file is uploaded again, and is raised
 * afresh if any figure in it changes.
 */
function exceptionKey(
  exception: ReconException,
  keyOf: (recordId: string) => string,
): string {
  return JSON.stringify([
    exception.type,
    exception.sourceRecordIds.map(keyOf).sort(),
    exception.ledgerEntryIds.map(keyOf).sort(),
  ]);
}

/**
 * Loads every answer a reviewer has given about this dataset, newest first.
 *
 * Only rows a person acted on carry a timestamp, so answers a run merely
 * inherited are not read back as if they had been given twice.
 */
async function loadEarlierAnswers(
  client: SupabaseClient,
  datasetId: string,
): Promise<EarlierAnswers> {
  const [answers, statuses] = await Promise.all([
    fetchAll<{
      readonly status: MatchStatus;
      readonly tier: MatchTier;
      readonly source_keys: string[];
      readonly ledger_keys: string[];
    }>((from, to) =>
      client
        .from('matches')
        .select('status, tier, source_keys, ledger_keys, recon_runs!inner(dataset_id)')
        .eq('recon_runs.dataset_id', datasetId)
        .not('decided_at', 'is', null)
        .order('decided_at', { ascending: false })
        .order('id')
        .range(from, to),
    ),
    fetchAll<{ readonly record_key: string; readonly status: string }>((from, to) =>
      client
        .from('exceptions')
        .select('record_key, status, recon_runs!inner(dataset_id)')
        .eq('recon_runs.dataset_id', datasetId)
        .not('status_set_at', 'is', null)
        .order('status_set_at', { ascending: false })
        .order('id')
        .range(from, to),
    ),
  ]);

  const decisions: MatchDecision[] = [];
  const answered = new Set<string>();
  for (const answer of answers) {
    const key = JSON.stringify([[...answer.source_keys].sort(), [...answer.ledger_keys].sort()]);
    // Newest first, so a later answer about the same records is the one kept.
    if (answered.has(key)) continue;
    answered.add(key);
    // Reopened: the last thing the person said was "ask me again".
    if (answer.status !== 'accepted' && answer.status !== 'rejected') continue;
    // A hand-made pair taken apart is an undo too, not a "never pair these".
    if (answer.tier === 'MANUAL' && answer.status === 'rejected') continue;
    decisions.push({
      sourceKeys: answer.source_keys,
      ledgerKeys: answer.ledger_keys,
      verdict: answer.status,
      tier: answer.tier,
    });
  }

  const statusByKey = new Map<string, string>();
  for (const row of statuses) {
    if (!statusByKey.has(row.record_key)) statusByKey.set(row.record_key, row.status);
  }
  return { decisions, statusByKey };
}

/** A completed reconciliation run. */
export interface RunSummary {
  readonly runId: string;
  readonly result: ReconResult;
}

/**
 * Reconciles a dataset and persists the run.
 *
 * Runs are append-only: each execution writes a new `recon_runs` row rather than
 * updating the last, and the thresholds actually applied are snapshotted onto
 * it. A result therefore stays explicable months later, after someone has
 * retuned the defaults.
 *
 * Answers a reviewer gave in earlier runs are applied again, as long as the
 * records they were about have not changed.
 *
 * The run and everything it found are saved in one transaction. A run stored
 * without its exceptions would read as a clean result.
 *
 * @param client - Supabase client bound to the signed-in user's session.
 * @param options - Dataset and domain.
 * @returns The new run's id and the engine's result.
 */
export async function runReconciliation(
  client: SupabaseClient,
  options: { readonly datasetId: string; readonly domain: Domain },
): Promise<RunSummary> {
  const { datasetId, domain } = options;

  const [source, ledger, earlier] = await Promise.all([
    loadSide(client, datasetId, 'source'),
    loadSide(client, datasetId, 'ledger'),
    loadEarlierAnswers(client, datasetId),
  ]);

  if (source.length === 0 && ledger.length === 0) {
    throw new Error('This dataset has no records to reconcile. Upload both sides first.');
  }

  const started = Date.now();
  const result = reconcile({
    domain,
    source,
    ledger,
    params: DEFAULT_RECON_PARAMS,
    decisions: earlier.decisions,
  });
  const durationMs = Date.now() - started;

  const keyById = new Map([...source, ...ledger].map((record) => [record.id, recordKey(record)]));
  const keyOf = (recordId: string): string => keyById.get(recordId) ?? '';
  const exceptionRow = (exception: ReconException) => {
    const key = exceptionKey(exception, keyOf);
    return {
      type: exception.type,
      severity: exception.severity,
      source_record_ids: exception.sourceRecordIds,
      ledger_entry_ids: exception.ledgerEntryIds,
      stated_reason: exception.statedReason,
      evidence: encodeForJsonb(exception.evidence),
      suggested_action: exception.suggestedAction ?? null,
      record_key: key,
      status: earlier.statusByKey.get(key) ?? 'flagged',
    };
  };

  const { data: runId, error } = await client.rpc('save_recon_run', {
    p_dataset_id: datasetId,
    p_run: {
      params: encodeForJsonb(result.params),
      source_count: result.stats.sourceCount,
      ledger_count: result.stats.ledgerCount,
      matched_count: result.stats.matchedCount,
      suggested_count: result.stats.suggestedCount,
      exception_count: result.stats.exceptionCount,
      match_rate: result.stats.matchRate,
      duration_ms: durationMs,
    },
    p_matches: result.matches.map((match) => ({
      source_record_ids: match.sourceRecordIds,
      ledger_entry_ids: match.ledgerEntryIds,
      tier: match.tier,
      status: match.status,
      source_keys: match.sourceRecordIds.map(keyOf),
      ledger_keys: match.ledgerEntryIds.map(keyOf),
      amount_delta_minor: match.amountDeltaMinor.toString(),
      day_delta: match.dayDelta,
      rationale: match.rationale,
      if_rejected: match.ifRejected.map(exceptionRow),
    })),
    p_exceptions: result.exceptions.map(exceptionRow),
  });
  if (error !== null) throw new Error(`Could not save the run: ${error.message}`);

  return { runId: runId as string, result };
}

/** Postgres error code for a broken unique constraint. */
const UNIQUE_VIOLATION = '23505';

/** An extraction joined to the document it was read from. */
interface ExtractionOrigin {
  readonly status: string;
  readonly documents: {
    readonly dataset_id: string;
    readonly side: RecordSide;
    readonly datasets: { readonly domain: string };
  };
}

/**
 * Promotes an extraction into a ledger record.
 *
 * This is the only path by which extracted data enters reconciliation. Callers
 * reach it in two ways: automatically, when every field cleared the confidence
 * gate, or after a person has confirmed the values on the review screen.
 *
 * Where the record goes is read from the stored document, never from the
 * caller, so a document cannot be filed into a dataset it was not uploaded to.
 *
 * One extraction produces at most one record. That is enforced by a unique
 * index rather than by checking first, because two confirmations arriving
 * together would both pass a check.
 *
 * Amounts are re-parsed here with `parseMinor` rather than trusted as read. The
 * model returns strings; this is where they become money, and anything that
 * cannot be represented exactly is rejected rather than rounded.
 *
 * @param client - Supabase client bound to the signed-in user's session.
 * @param options - The extraction to promote, its owner, and its final values.
 * @returns The id of the created record.
 * @throws {Error} If the extraction is absent, discarded, already in the
 *   ledger, or unparseable.
 */
export async function promoteExtraction(
  client: SupabaseClient,
  options: {
    readonly extractionId: string;
    readonly userId: string;
    /** Field values as confirmed by the reviewer, which may differ from the model's. */
    readonly confirmed: Readonly<Record<string, string>>;
  },
): Promise<string> {
  const { extractionId, userId, confirmed } = options;

  const { data, error: readError } = await client
    .from('extractions')
    .select('status, documents!inner(dataset_id, side, datasets!inner(domain))')
    .eq('id', extractionId)
    .maybeSingle();

  if (readError !== null) throw new Error(`Could not read the extraction: ${readError.message}`);
  if (data === null) throw new Error('Extraction not found.');
  const { status, documents: document } = data as unknown as ExtractionOrigin;

  if (status === 'rejected') {
    throw new Error('This document was discarded. Upload it again to use it.');
  }

  // The detail payload built below is a SettlementDetail. Checked here as well
  // as at the endpoint because this function is the only path into the ledger,
  // and a guard on the sole entrance is worth more than one on the doorbell.
  if (document.datasets.domain !== 'settlement') {
    throw new Error(
      'Extractions can only be promoted into a settlement dataset. ' +
        'Bank records are ingested as CSV.',
    );
  }

  const reference = (confirmed.reference ?? '').trim();
  if (reference.length === 0) throw new Error('A reference is required.');

  const date = (confirmed.date ?? '').trim();
  if (!isIsoDate(date)) throw new Error(`"${date}" is not a valid YYYY-MM-DD date.`);

  // Throws MoneyParseError on anything inexact — excess precision included.
  const grossMinor = parseMinor(confirmed.gross ?? '0');
  const feesMinor = parseMinor(confirmed.fees ?? '0');
  const refundsMinor = parseMinor(confirmed.refunds ?? '0');
  const chargebacksMinor = parseMinor(confirmed.chargebacks ?? '0');
  const netMinor = parseMinor(confirmed.net ?? '0');

  const detail: SettlementDetail = {
    kind: 'settlement',
    grossMinor,
    feesMinor,
    refundsMinor,
    chargebacksMinor,
    netMinor,
    // The statement states a fee total but does not always itemise it. An empty
    // list is honest; inventing line items to fill it would be fabrication.
    feeLines: [],
  };

  const { data: inserted, error: insertError } = await client
    .from(tableForSide(document.side))
    .insert({
      user_id: userId,
      dataset_id: document.dataset_id,
      external_ref: reference,
      normalized_ref: normalizeRef(reference),
      txn_date: date,
      amount_minor: netMinor.toString(),
      description: `Extracted from document`,
      detail: encodeForJsonb(detail),
      origin: 'extraction',
      extraction_id: extractionId,
    })
    .select('id')
    .single();

  const alreadyPromoted = insertError?.code === UNIQUE_VIOLATION;
  if (!alreadyPromoted && (insertError !== null || inserted === null)) {
    throw new Error(`Could not create the record: ${insertError?.message ?? 'no row returned'}`);
  }

  // Also runs when the record already existed. If an earlier attempt stored the
  // record and then failed right here, the document would otherwise sit in the
  // review queue with no way to clear it.
  const { error: statusError } = await client
    .from('extractions')
    .update({ status: 'confirmed' })
    .eq('id', extractionId);
  if (statusError !== null) {
    throw new Error(`Record created but the extraction status was not updated: ${statusError.message}`);
  }

  if (alreadyPromoted) throw new Error('This document is already in the ledger.');
  return (inserted as { id: string }).id;
}

/**
 * Deletes every stored file belonging to one dataset.
 *
 * Re-lists after each batch, because a listing returns at most 100 files and
 * does not say whether there were more.
 *
 * Throws if anything is left behind, so the caller can stop before deleting the
 * dataset row. Once that row is gone nothing in the product points at the files
 * any more, and a client's statement would stay in storage with no way to find it.
 *
 * @param client - Supabase client bound to the signed-in user's session.
 * @param options - The owner and dataset, which together name the folder.
 * @throws {Error} If a listing or a deletion fails, or removes nothing.
 *
 * @see docs/REQUIREMENTS.md FR-2.4
 */
export async function deleteDatasetFiles(
  client: SupabaseClient,
  options: { readonly userId: string; readonly datasetId: string },
): Promise<void> {
  const bucket = client.storage.from('documents');
  // The same layout the upload endpoint writes and the storage policy keys on.
  const folder = `${options.userId}/${options.datasetId}`;
  for (;;) {
    const { data: files, error: listError } = await bucket.list(folder);
    if (listError !== null) throw new Error(`Could not list stored files: ${listError.message}`);
    if (files.length === 0) return;

    const { data: removed, error } = await bucket.remove(
      files.map((file) => `${folder}/${file.name}`),
    );
    // A file the policy will not release is skipped without an error. Without
    // the second check this would list the same files forever.
    if (error !== null || removed.length === 0) {
      throw new Error(`Could not delete stored files: ${error?.message ?? 'none were removed'}`);
    }
  }
}
