/**
 * The order of the status rules.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';
import { datasetStatus, type OverviewRow } from './dataset-status';

/** An account with nothing left to do; each test changes one thing. */
const FINISHED: OverviewRow = {
  dataset_id: 'd1',
  client_id: 'c1',
  client_name: 'Acme Traders',
  account: 'HDFC current',
  domain: 'bank',
  period: '2026-08-01',
  source_loaded_at: '2026-09-02T10:00:00.1+00:00',
  ledger_loaded_at: '2026-09-02T10:00:00+00:00',
  documents_waiting: 0,
  run_id: 'r1',
  run_at: '2026-09-02T10:05:00.12+00:00',
  match_rate: 0.9,
  open_suggestions: 0,
  open_exceptions: 0,
  next_dataset_id: null,
};

const labelOf = (change: Partial<OverviewRow>): string => datasetStatus({ ...FINISHED, ...change }).label;

describe('datasetStatus', () => {
  it('names each state', () => {
    expect(datasetStatus(FINISHED)).toEqual({
      label: 'Nothing left to answer',
      tone: 'done',
      href: '/datasets/d1/runs/r1',
    });
    expect(labelOf({ ledger_loaded_at: null })).toBe('Needs files');
    expect(labelOf({ run_id: null, run_at: null })).toBe('Ready to reconcile');
    expect(labelOf({ open_suggestions: 3, open_exceptions: 1 })).toBe('4 to answer');
  });

  it('is never finished while anything is open', () => {
    const open: Partial<OverviewRow>[] = [
      { open_suggestions: 1 },
      { open_exceptions: 1 },
      { documents_waiting: 1 },
      { source_loaded_at: null },
      { run_id: null, run_at: null },
      // One digit more than the run's time, so a longer fraction must still sort later.
      { source_loaded_at: '2026-09-02T10:05:00.123+00:00' },
      { ledger_loaded_at: '2026-09-02T10:05:01+00:00' },
    ];
    for (const change of open) expect(datasetStatus({ ...FINISHED, ...change }).tone).not.toBe('done');
  });

  it('puts changed files before the old run’s questions, and unread documents first', () => {
    const changed = { source_loaded_at: '2026-09-03T00:00:00+00:00', open_exceptions: 5 };
    expect(labelOf(changed)).toBe('Files changed since last run');
    expect(labelOf({ ...changed, documents_waiting: 2 })).toBe('2 documents to check');
    // A document can be the only thing loaded so far.
    expect(labelOf({ documents_waiting: 1, source_loaded_at: null })).toBe('1 document to check');
  });
});
