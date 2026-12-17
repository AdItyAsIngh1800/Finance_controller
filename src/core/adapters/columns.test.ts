/**
 * Tests for reading files in a client's own layout.
 *
 * Each case is a real-file problem from the Phase 3 plan. The Razorpay headings
 * are copied from the sample reports Razorpay publishes; every value is made up.
 */

import { describe, expect, it } from 'vitest';
import { settlementToCsv } from '../generate/csv';
import { generateSettlementDataset } from '../generate/settlement';
import { DEFAULT_RECON_PARAMS } from '../reconcile/config';
import { reconcile } from '../reconcile/engine';
import type { Domain, NormalizedRecord, RecordSide } from '../types';
import {
  checkDates,
  isAppLayout,
  layoutKey,
  missingChoices,
  previewTotals,
  readLayout,
  readWithLayout,
  recallLayout,
  suggestLayout,
  type FileLayout,
} from './columns';
import { parseGrid } from './csv';

/** Reads a file with the proposed layout, changed as a person might. */
function load(
  text: string,
  domain: Domain,
  side: RecordSide = 'source',
  change: Partial<FileLayout> = {},
) {
  return readWithLayout(text, domain, side, {
    ...suggestLayout(parseGrid(text), domain, side),
    ...change,
  });
}

/** Reference, date and amount of each record, for compact comparison. */
const facts = (records: readonly NormalizedRecord[]) =>
  records.map((record) => [record.externalRef, record.date, record.amountMinor]);

const HDFC = [
  'HDFC BANK Ltd.,,,,,,',
  'Account No :,50100000000000,,,,,',
  '',
  'Date,Narration,Chq./Ref.No.,Value Dt,Withdrawal Amt.,Deposit Amt.,Closing Balance',
  '01/08/26,NEFT CR-ACME,UTR1001,01/08/26,0.00,"1,25,000.00","1,30,000.00 Cr"',
  '13/08/26,SMS CHARGES,,13/08/26,17.70,0.00,"1,29,982.30 Cr"',
  '*************,,,,,,',
  'Total,,,,17.70,"1,25,000.00",',
].join('\n');

const RECON_HEADINGS =
  'transaction_entity,entity_id,amount,currency,fee (exclusive tax),tax,debit,credit,' +
  'payment_method,entity_created_at,order_id,order_receipt,settlement_id,settled_at,settlement_utr';

const RECON = [
  RECON_HEADINGS,
  'payment,pay_A,1000.00,INR,20.00,3.60,0.00,976.40,upi,29/06/2026 07:34:39,order_A,ORD-1,setl_1,01/07/2026,U1',
  'payment,pay_B,500.00,INR,10.00,1.80,0.00,488.20,upi,30/06/2026 07:34:39,order_B,,setl_1,01/07/2026,U1',
  'refund,rfnd_A,400.00,INR,0.00,0.00,400.00,0.00,upi,30/06/2026 08:00:00,order_A,ORD-1,setl_1,01/07/2026,U1',
  'adjustment,adj_A,10.12,INR,0.00,0.00,0.00,10.12,,30/06/2026 08:00:00,,,setl_1,01/07/2026,U1',
].join('\n');

describe('a bank statement as a portal exports it', () => {
  it('finds the headings, the columns and the lines that are not transactions', () => {
    const result = load(HDFC, 'bank');
    expect(result.errors).toEqual([]);
    expect(facts(result.records)).toEqual([
      ['UTR1001', '2026-08-01', 12_500_000n],
      ['', '2026-08-13', -1_770n],
    ]);
    expect(result.records[0]?.detail).toMatchObject({
      narration: 'NEFT CR-ACME',
      balanceMinor: 13_000_000n,
    });
    expect(result.skipped.map(({ lineNumber, reason }) => [lineNumber, reason])).toEqual([
      [1, 'above the headings'],
      [2, 'above the headings'],
      [7, 'no date'],
      [8, 'no date'],
    ]);
    expect(previewTotals(result)).toEqual({
      inMinor: 12_500_000n,
      outMinor: -1_770n,
      withoutReference: 1,
    });
  });

  it('leaves out balance lines that carry a date and an amount', () => {
    const tally =
      'Date,Particulars,Vch No.,Debit,Credit\n' +
      '1-Apr-26,By Opening Balance,,5000.00,\n2-Apr-26,Balance transfer fee,P1,,10.00\n';
    const result = load(tally, 'bank', 'ledger');
    expect(facts(result.records)).toEqual([['P1', '2026-04-02', -1_000n]]);
    expect(result.skipped.map((line) => line.reason)).toEqual(['a balance, not a transaction']);
  });

  it('never matches a row with no reference automatically', () => {
    const { records } = load(HDFC, 'bank');
    const books = load('Date,Vch No.,Debit,Credit\n13/08/26,,,17.70\n', 'bank', 'ledger').records;
    const { matches } = reconcile({
      domain: 'bank',
      source: records,
      ledger: books,
      params: DEFAULT_RECON_PARAMS,
    });
    expect(matches.map((match) => match.status)).toEqual(['suggested']);
    expect(matches[0]?.rationale).toContain('a line with no reference');
  });
});

describe('which way the money went', () => {
  const file = 'Date,Ref No,Debit,Credit\n13/08/2026,UTR1,100.00,\n14/08/2026,UTR2,,40.00\n';

  it('reads Debit as money out on a statement and money in on the books', () => {
    const amounts = (side: RecordSide) => load(file, 'bank', side).records.map((r) => r.amountMinor);
    expect(amounts('source')).toEqual([-10_000n, 4_000n]);
    expect(amounts('ledger')).toEqual([10_000n, -4_000n]);
  });

  it('reads one amount column: signed, suffixed, or with a Dr/Cr column', () => {
    const amounts = (text: string, side: RecordSide = 'source') =>
      load(text, 'bank', side).records.map((record) => record.amountMinor);
    expect(amounts('Date,Ref,Amount\n13/08/2026,A,100\n13/08/2026,B,-40\n')).toEqual([10_000n, -4_000n]);
    const suffixed = 'Date,Ref,Amount\n13/08/2026,A,"1,250.50 Cr"\n13/08/2026,B,40.00Dr\n';
    expect(amounts(suffixed)).toEqual([125_050n, -4_000n]);
    const marked = 'Date,Ref,Amount,Type\n13/08/2026,A,100,CR\n13/08/2026,B,40,DR\n';
    expect(amounts(marked)).toEqual([10_000n, -4_000n]);
    expect(amounts(marked, 'ledger')).toEqual([-10_000n, 4_000n]);
  });

  it('reads withdrawals printed as negatives, and refuses a row that is both', () => {
    const negative = 'Date,Ref,Withdrawal,Deposit\n13/08/2026,A,-40.00,\n14/08/2026,B,,100.00\n';
    expect(load(negative, 'bank').records.map((r) => r.amountMinor)).toEqual([-4_000n, 10_000n]);
    const both = 'Date,Ref,Withdrawal,Deposit\n13/08/2026,A,40.00,100.00\n';
    expect(load(both, 'bank').errors[0]?.reason).toContain('one or the other');
  });
});

describe('Razorpay reports', () => {
  it('reads Settlement Recon: fees plus GST, refunds negative, best reference first', () => {
    const result = load(RECON, 'settlement');
    expect(result.errors).toEqual([]);
    expect(facts(result.records)).toEqual([
      ['ORD-1', '2026-06-29', 97_640n],
      ['order_B', '2026-06-30', 48_820n],
      ['ORD-1', '2026-06-30', -40_000n],
      ['adj_A', '2026-06-30', 1_012n],
    ]);
    expect(result.records[0]?.detail).toEqual({
      kind: 'settlement',
      grossMinor: 100_000n,
      feesMinor: 2_360n,
      netMinor: 97_640n,
      feeLines: [
        { label: 'fee (exclusive tax)', amountMinor: 2_000n },
        { label: 'tax', amountMinor: 360n },
      ],
    });
    const { exceptions } = reconcile({
      domain: 'settlement',
      source: result.records,
      ledger: [],
      params: DEFAULT_RECON_PARAMS,
    });
    expect(exceptions.filter((item) => item.type === 'FEE_VARIANCE')).toEqual([]);
  });

  it('compares the sale amount instead when asked, refunds still negative', () => {
    const result = load(RECON, 'settlement', 'source', { compare: 'gross' });
    expect(result.records.map((record) => record.amountMinor)).toEqual([
      100_000n, 50_000n, -40_000n, 1_012n,
    ]);
    const books = load(
      'Date,Order No,Amount\n29/06/2026,ORD-1,1000\n30/06/2026,order_B,500\n30/06/2026,ORD-1,-400\n',
      'settlement',
      'ledger',
    );
    const { stats } = reconcile({
      domain: 'settlement',
      source: result.records,
      ledger: books.records,
      params: DEFAULT_RECON_PARAMS,
    });
    expect(stats.matchedCount).toBe(3);
    expect(stats.exceptionsByType.FEE_VARIANCE ?? 0).toBe(0);
  });

  it('reads the Combined report, whose fee already includes GST', () => {
    const combined = [
      'entity_id,type,debit,credit,amount,currency,fee,tax,on_hold,settled,created_at,settled_at,settlement_id,order_id,order_receipt',
      'pay_A,payment,0.00,976.40,1000.00,INR,23.60,3.60,0.0,1.0,29/06/2026,01/07/2026,setl_1,order_A,ORD-1',
      'trf_A,transfer,1002.96,0.00,1000.00,INR,2.96,0.46,0.0,1.0,29/06/2026,01/07/2026,setl_1,,',
      'setl_1,settlement,976.40,0.00,976.40,INR,0.00,0.00,0.0,1.0,01/07/2026,01/07/2026,,,',
      'pay_C,payment,0.00,488.20,500.00,INR,11.80,1.80,0.0,0.0,30/06/2026,,,order_C,ORD-3',
    ].join('\n');
    const result = load(combined, 'settlement');
    expect(result.errors).toEqual([]);
    expect(facts(result.records)).toEqual([
      ['ORD-1', '2026-06-29', 97_640n],
      ['trf_A', '2026-06-29', -100_296n],
    ]);
    expect(result.records[0]?.detail).toMatchObject({ grossMinor: 100_000n, feesMinor: 2_360n });
    expect(result.skipped.map(({ lineNumber, reason }) => [lineNumber, reason])).toEqual([
      [4, 'a payout total, already counted in the payments above'],
      [5, 'not settled yet'],
    ]);
  });
});

describe('dates a person has to settle', () => {
  const unclear = 'Date,Ref,Amount\n03/04/2026,A,100\n05/06/2026,B,40\n';

  it('asks instead of guessing, and loads nothing until answered', () => {
    const grid = parseGrid(unclear);
    const layout = suggestLayout(grid, 'bank', 'source');
    expect(layout.dateOrder).toBeNull();
    expect(missingChoices(layout, checkDates(grid, layout))).toHaveLength(1);
    expect(load(unclear, 'bank').records).toEqual([]);
    expect(load(unclear, 'bank').errors).toHaveLength(1);
    const dates = (dateOrder: FileLayout['dateOrder']) =>
      load(unclear, 'bank', 'source', { dateOrder }).records.map((record) => record.date);
    expect(dates('day-first')).toEqual(['2026-04-03', '2026-06-05']);
    expect(dates('month-first')).toEqual(['2026-03-04', '2026-05-06']);
  });

  it('lets the file overrule a remembered order', () => {
    const first = parseGrid(unclear);
    const saved = {
      key: layoutKey(['Date', 'Ref', 'Amount']),
      layout: { ...suggestLayout(first, 'bank', 'source'), dateOrder: 'day-first' as const },
    };
    // The same headings lower down, under a title the first file did not have.
    const next = (date: string) => parseGrid(`Acme Ltd\nDate, REF. ,Amount\n${date},A,100\n`);
    expect(recallLayout(next('03/05/2026'), [saved])).toEqual({ ...saved.layout, headerLine: 2 });
    expect(recallLayout(next('04/13/2026'), [saved])?.dateOrder).toBe('month-first');
    expect(recallLayout(parseGrid('Date,Amount\n1,2\n'), [saved])).toBeNull();
  });

  it('puts back days and months Excel swapped, only when told to', () => {
    const swapped = 'Date,Ref,Amount\n2022-12-07 15:29:57,A,100\n14/07/2022 13:37:15,B,40\n';
    expect(load(swapped, 'bank').errors[0]?.reason).toContain('Excel swapped');
    const fixed = load(swapped, 'bank', 'source', { unswapDates: true });
    expect(fixed.records.map((record) => record.date)).toEqual(['2022-07-12', '2022-07-14']);
    // The offer cannot be used on a column where the swap is not proven.
    const mixed = `${swapped}05/07/2022,C,10\n`;
    expect(load(mixed, 'bank', 'source', { unswapDates: true }).records).toEqual([]);
  });
});

describe('rows that cannot be read', () => {
  it('names the line and the client’s own heading', () => {
    const text = 'Trans Date,Cheque No,Amount\n13/08/2026,A,ten\n31/02/2026,B,5\n14/08/2026,2.19E+11,5\n';
    expect(load(text, 'bank').errors.map(({ lineNumber, column }) => [lineNumber, column])).toEqual([
      [2, 'Amount'],
      [3, 'Trans Date'],
      [4, 'Cheque No'],
    ]);
  });
});

describe('layouts from outside', () => {
  const good = suggestLayout(parseGrid(RECON), 'settlement', 'source');

  it('keeps a real layout and drops anything unknown', () => {
    expect(readLayout(JSON.parse(JSON.stringify(good)))).toEqual(good);
    expect(readLayout({ ...good, extra: 'x', columns: { ...good.columns, nope: 1 } })).toEqual(good);
  });

  it('refuses everything else', () => {
    for (const change of [
      { headerLine: 0 },
      { references: [-1] },
      { references: [0, 1, 2, 3] },
      { columns: { date: '0' } },
      { columns: null },
      { amountStyle: 'other' },
      { compare: 'fees' },
      { dateOrder: 'guess' },
      { unswapDates: 'yes' },
    ]) {
      expect(readLayout({ ...good, ...change }), JSON.stringify(change)).toBeNull();
    }
    expect(readLayout(null)).toBeNull();
  });
});

describe('the app’s own layout', () => {
  it('is recognised, and reads the same through either path', () => {
    const { source } = generateSettlementDataset();
    const text = settlementToCsv(source);
    expect(isAppLayout(parseGrid(text), 'settlement')).toBe(true);
    expect(isAppLayout(parseGrid(HDFC), 'bank')).toBe(false);
    expect(facts(load(text, 'settlement').records)).toEqual(facts(source));
  });
});
