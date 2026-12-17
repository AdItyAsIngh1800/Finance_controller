/**
 * What one client account still needs this month, in words.
 *
 * The database returns facts (`month_overview`); this decides what they mean.
 * Kept apart from the page so the order of the rules can be tested, because the
 * one mistake that matters is saying "nothing left" when something is.
 *
 * @see docs/DATA_MODEL.md §4.10
 * @module
 */

import type { Domain, IsoDate } from '@/core/types';

/** One row of `month_overview`. Times are ISO text from one database clock. */
export interface OverviewRow {
  readonly dataset_id: string;
  /** Null, with `client_name` and `period`, for a dataset made before clients existed. */
  readonly client_id: string | null;
  readonly client_name: string | null;
  readonly account: string;
  readonly domain: Domain;
  readonly period: IsoDate | null;
  /** When the newest row of each side was loaded. Null when the side is empty. */
  readonly source_loaded_at: string | null;
  readonly ledger_loaded_at: string | null;
  readonly documents_waiting: number;
  /** The latest run, if there is one. */
  readonly run_id: string | null;
  readonly run_at: string | null;
  readonly match_rate: number | null;
  readonly open_suggestions: number;
  readonly open_exceptions: number;
  /** The same account one month later, if it has been started. */
  readonly next_dataset_id: string | null;
}

/** Which colour a status takes. */
export type StatusTone = 'waiting' | 'action' | 'done';

/** A status, and the screen where it is dealt with. */
export interface DatasetStatus {
  readonly label: string;
  readonly tone: StatusTone;
  readonly href: string;
}

/**
 * Works out what an account needs next.
 *
 * The first rule that applies wins, in the order the work has to be done: an
 * unread document or a newer file changes the results, so both come before the
 * questions a run raised.
 *
 * ponytail: a file loaded while a run is in progress carries an earlier time
 * than the run, so it does not show as changed. Store the rows' load time on the
 * run if two people ever work on one account.
 *
 * @param row - The account's facts.
 * @returns Its status.
 */
export function datasetStatus(row: OverviewRow): DatasetStatus {
  const home = `/datasets/${row.dataset_id}`;

  if (row.documents_waiting > 0) {
    const noun = row.documents_waiting === 1 ? 'document' : 'documents';
    return { label: `${row.documents_waiting} ${noun} to check`, tone: 'action', href: `${home}/review` };
  }
  if (row.source_loaded_at === null || row.ledger_loaded_at === null) {
    return { label: 'Needs files', tone: 'waiting', href: home };
  }
  if (row.run_id === null || row.run_at === null) {
    return { label: 'Ready to reconcile', tone: 'action', href: home };
  }
  const ranAt = row.run_at;
  // Compared as text: one clock wrote all three, in one format.
  if (row.source_loaded_at > ranAt || row.ledger_loaded_at > ranAt) {
    return { label: 'Files changed since last run', tone: 'action', href: home };
  }

  const run = `${home}/runs/${row.run_id}`;
  const open = row.open_suggestions + row.open_exceptions;
  return open > 0
    ? { label: `${open.toLocaleString('en-IN')} to answer`, tone: 'action', href: run }
    : { label: 'Nothing left to answer', tone: 'done', href: run };
}
