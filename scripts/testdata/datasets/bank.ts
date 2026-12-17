/**
 * A trading company's current account for a full financial year.
 *
 * The statement is laid out like a downloaded one, with an address block,
 * headings repeated on every page and totals at the end. The books are a
 * Tally-style bank ledger, where Debit is money in.
 *
 * @module
 */

import { addDays } from '../../../src/core/dates';
import { dateText, magnitude, money, toCsv } from '../files';
import { pair, render, Story, type Line, type TestDataset } from '../model';

const PARTIES = [
  'ACME RETAIL', 'BLUEBIRD LOGISTICS', 'CEDAR SUPPLIES', "D'SOUZA & SONS", 'EASTGATE FOODS, PUNE',
  'FERNANDES "QUICK" PRINT', 'GUPTA TRADERS', 'HIMALAYA TEXTILES',
] as const;

/** A year of one bank account. */
export function bankYear(): TestDataset {
  const story = new Story(201);
  const { rng } = story;
  const START = '2025-04-01';
  const END = '2026-03-31';
  const day = (): string => story.date(START, 350);
  const party = (): string => rng.pick(PARTIES);
  const digits = (length: number): string =>
    String(rng.int(1, 10 ** 6 - 1)).padStart(6, '0') + String(story.next()).padStart(length - 6, '0');
  const utr = (): string => `${rng.pick(['HDFCN', 'ICICR', 'SBINR', 'AXISP'])}${digits(14)}`;
  const line = (ref: string, date: string, amount: bigint, text: string): Line => ({
    ref, date, amount, text,
  });
  const amount = (): bigint => BigInt(rng.int(500, 500_000)) * 100n;

  story.add('transfer-received', 'A customer paid by NEFT or RTGS.', { see: 'matched' }, 4_000, () => {
    const [ref, date, value, who] = [utr(), day(), amount(), party()];
    return pair(
      line(ref, addDays(date, rng.int(0, 2)), value, `NEFT CR-${ref}-${who}`),
      line(ref, date, value, `By ${who}`),
    );
  });
  story.add('supplier-paid', 'A payment out, with its bank reference.', { see: 'matched' }, 3_000, () => {
    const [ref, date, value, who] = [utr(), day(), -amount(), party()];
    return pair(
      line(ref, date, value, `IMPS-${ref}-${who}`),
      line(ref, date, value, `To ${who}`),
    );
  });

  let cheque = 100_000;
  const nextCheque = (): string => String((cheque += 1)).padStart(12, '0');
  story.add(
    'cheque-cleared-late',
    'Written on one day, presented one to eight weeks later.',
    { see: 'matched', also: ['TIMING_DIFFERENCE'] },
    600,
    () => {
      const [ref, date, value, who] = [nextCheque(), story.date(START, 290), -amount(), party()];
      return pair(
        line(ref, addDays(date, rng.int(7, 56)), value, `CHQ PAID-${who}`),
        line(ref, date, value, `To ${who} chq`),
      );
    },
  );
  story.add(
    'cheque-number-without-zeros',
    'The statement pads the cheque number with zeros; the books do not.',
    { see: 'asked' },
    200,
    () => {
      const [ref, date, value, who] = [nextCheque(), day(), -story.uniqueAmount(), party()];
      return pair(
        line(ref, addDays(date, 2), value, `CHQ PAID-${who}`),
        line(String(Number(ref)), date, value, `To ${who} chq`),
      );
    },
  );
  story.add(
    'cheque-never-presented',
    'Written near year end and still outstanding.',
    { see: 'noticed' },
    60,
    () => pair(null, line(nextCheque(), story.date('2026-03-15', 16), -amount(), `To ${party()} chq`)),
  );
  story.add(
    'cheque-bounced-and-booked',
    'A deposit and its return carry the same number and opposite amounts.',
    { see: 'matched' },
    80,
    () => {
      const [ref, date, value, who] = [nextCheque(), story.date(START, 340), amount(), party()];
      const returned = addDays(date, 3);
      return [
        pair(line(ref, date, value, `CHQ DEP-${who}`), line(ref, date, value, `By ${who} chq`)),
        pair(line(ref, returned, -value, `CHQ RET-${who}`), line(ref, returned, -value, `To ${who} returned`)),
      ];
    },
  );
  story.add(
    'bounce-missing-from-books',
    'The bank took the money back and nobody recorded it.',
    { see: 'reported', as: ['UNMATCHED_SOURCE'] },
    50,
    () => pair(
      line(nextCheque(), day(), -story.uniqueAmount(), `I/W CHQ RET-${party()}-FUNDS INSUFFICIENT`),
      null,
    ),
  );

  for (const [name, fee] of [['SMS CHARGES', 17_70n], ['AMB CHARGES', 590_00n], ['NEFT CHG GST', 2_95n]] as const) {
    story.add(
      `bank-charge-${name.toLowerCase().replaceAll(' ', '-')}`,
      'A charge with no reference that the books do not have.',
      { see: 'noticed' },
      90,
      () => pair(line('', day(), -fee, name), null),
    );
  }
  story.add(
    'interest-booked-without-reference',
    'Neither side gives a reference; amount and date agree.',
    { see: 'asked' },
    40,
    () => {
      const [date, value] = [day(), story.uniqueAmount()];
      return pair(line('', date, value, 'CREDIT INTEREST CAPITALISED'), line('', date, value, 'By Interest'));
    },
  );

  story.add(
    'tax-deducted-by-customer',
    'The customer kept back 10% TDS; the books expect the full invoice.',
    { see: 'reported', as: ['AMOUNT_MISMATCH'] },
    150,
    () => {
      const [ref, date, value, who] = [utr(), day(), amount(), party()];
      return pair(
        line(ref, date, value - value / 10n, `NEFT CR-${ref}-${who}`),
        line(ref, date, value, `By ${who}`),
      );
    },
  );
  story.add(
    'digits-swapped-in-books',
    'Someone typed 12,430 as 12,340.',
    { see: 'reported', as: ['AMOUNT_MISMATCH'] },
    80,
    () => {
      const [ref, date, who] = [utr(), day(), party()];
      const tens = rng.int(0, 8);
      const base = BigInt(rng.int(100, 900)) * 1000n + BigInt(tens * 10 + 9) * 10n;
      const swapped = (base / 1000n) * 1000n + BigInt(90 + tens) * 10n;
      return pair(
        line(ref, date, base * 100n, `NEFT CR-${ref}-${who}`),
        line(ref, date, swapped * 100n, `By ${who}`),
      );
    },
  );
  story.add(
    'booked-on-the-wrong-side',
    'A receipt entered as a payment.',
    { see: 'reported', as: ['AMOUNT_MISMATCH'] },
    40,
    () => {
      const [ref, date, value, who] = [utr(), day(), amount(), party()];
      return pair(line(ref, date, value, `NEFT CR-${who}`), line(ref, date, -value, `To ${who}`));
    },
  );
  story.add(
    'reference-mistyped',
    'One character of the bank reference is wrong in the books.',
    { see: 'asked' },
    120,
    () => {
      const [ref, date, value, who] = [utr(), day(), story.uniqueAmount(), party()];
      const at = rng.int(6, ref.length - 1);
      const typed = `${ref.slice(0, at)}${(Number(ref[at]) + 1) % 10}${ref.slice(at + 1)}`;
      return pair(line(ref, date, value, `NEFT CR-${who}`), line(typed, date, value, `By ${who}`));
    },
  );
  story.add(
    'booked-twice',
    'One receipt, entered twice.',
    { see: 'asked' },
    60,
    () => {
      const [ref, date, value, who] = [utr(), day(), amount(), party()];
      return {
        source: [line(ref, date, value, `NEFT CR-${who}`)],
        ledger: [line(ref, date, value, `By ${who}`), line(ref, addDays(date, 1), value, `By ${who}`)],
      };
    },
  );
  story.add(
    'one-transfer-for-two-invoices',
    'The books split one receipt across two invoices under the same reference.',
    { see: 'asked' },
    80,
    () => {
      const [ref, date, value, who] = [utr(), day(), amount(), party()];
      const part = value / 3n;
      return {
        source: [line(ref, date, value, `NEFT CR-${who}`)],
        ledger: [line(ref, date, part, `By ${who} inv 1`), line(ref, date, value - part, `By ${who} inv 2`)],
      };
    },
  );
  story.add(
    'salaries-in-one-debit',
    'One transfer on the statement, forty entries in the books.',
    { see: 'noticed' },
    12,
    (n) => {
      const date = addDays(START, n * 30 + 28);
      const salaries = Array.from({ length: 40 }, () => -BigInt(rng.int(18_000, 95_000)) * 100n);
      return {
        source: [line('', date, salaries.reduce((a, b) => a + b, 0n), 'SALARY BULK UPLOAD')],
        ledger: salaries.map((value, i) => line('', date, value, `To Salary employee ${i + 1}`)),
      };
    },
  );
  story.add(
    'rent-under-one-standing-reference',
    'The same amount under the same reference every month, on both sides.',
    { see: 'asked' },
    1,
    () => {
      const months = Array.from({ length: 12 }, (_, n) => addDays(START, n * 30 + 4));
      return {
        source: months.map((date) => line('SI-RENT-4402', addDays(date, 1), -85_000_00n, 'ACH DR RENT')),
        ledger: months.map((date) => line('SI-RENT-4402', date, -85_000_00n, 'To Rent')),
      };
    },
  );

  // --- The two files -------------------------------------------------------
  let balance = 25_00_000_00n;
  const indian = (paise: bigint): string => money(paise, 'indian');
  const headings = [
    'Date', 'Narration', 'Chq./Ref.No.', 'Value Dt', 'Withdrawal Amt.', 'Deposit Amt.', 'Closing Balance',
  ];
  const source = render(story.lines('source'), {
    before: [
      ['NORTHERN COMMERCE BANK LTD', '', '', '', '', '', ''],
      ['MERIDIAN TRADING COMPANY', '', '', '', 'Account Branch :', 'FORT, MUMBAI', ''],
      ['12, DALAL STREET, 400001', '', '', '', 'Account No :', '00000000001234', ''],
      ['Statement From : 01/04/2025  To : 31/03/2026', '', '', '', '', '', ''],
    ],
    headings,
    row: ({ ref, date, amount: value, text }) => {
      balance += value;
      const shown = dateText(date, 'dd/mm/yy');
      return [
        shown, text, ref, shown,
        value < 0n ? indian(-value) : '0.00',
        value < 0n ? '0.00' : indian(value),
        `${indian(magnitude(balance))} ${balance < 0n ? 'Dr' : 'Cr'}`,
      ];
    },
    // A downloaded PDF-style statement prints its headings again on every page.
    pageBreak: {
      every: 60,
      rows: [['**Continued**', '', '', '', '', '', ''], headings],
    },
    after: [
      ['********', '', '', '', '', '', ''],
      ['STATEMENT SUMMARY', '', '', '', '', '', ''],
      ['Opening Balance', '', '', '', 'Debits', 'Credits', 'Closing Bal'],
      ['25,00,000.00', '', '', '', '1,00,000.00', '2,00,000.00', '26,00,000.00'],
    ],
  });
  const ledger = render(story.lines('ledger'), {
    before: [['Meridian Trading Company'], ['Northern Commerce Bank', 'Ledger Account'], ['1-Apr-25 to 31-Mar-26']],
    headings: ['Date', 'Particulars', 'Vch Type', 'Vch No.', 'Ref No', 'Debit', 'Credit'],
    row: ({ ref, date, amount: value, text }, index) => [
      dateText(date, 'd-Mon-yy'), text, value < 0n ? 'Payment' : 'Receipt', String(index + 1), ref,
      value < 0n ? '' : indian(value),
      value < 0n ? indian(-value) : '',
    ],
    after: [
      ['', 'By Closing Balance', '', '', '', '', '26,00,000.00'],
      ['', '', '', '', '', '9,99,999.00', '9,99,999.00'],
    ],
  });

  return {
    name: 'bank-year',
    domain: 'bank',
    about:
      `One current account, ${START} to ${END}. Cheques, charges, bounces, tax deducted at source ` +
      'and typing mistakes, in a statement with repeated headings and a Tally-style ledger.',
    scenarios: story.scenarios,
    source: {
      name: 'bank-statement.csv',
      bytes: toCsv(source.rows, { newline: '\r\n' }),
      headerLine: source.headerLine,
      lineAt: source.lineAt,
      choices: {
        references: ['Chq./Ref.No.'],
        columns: {
          date: 'Date', moneyIn: 'Deposit Amt.', moneyOut: 'Withdrawal Amt.',
          narration: 'Narration', balance: 'Closing Balance',
        },
        amountStyle: 'split',
        dateOrder: 'day-first',
      },
    },
    ledger: {
      name: 'tally-bank-ledger.csv',
      bytes: toCsv(ledger.rows, { delimiter: '\t' }),
      headerLine: ledger.headerLine,
      lineAt: ledger.lineAt,
      choices: {
        // Not the voucher number: that is the company's own, and the bank never sees it.
        references: ['Ref No'],
        columns: { date: 'Date', moneyIn: 'Debit', moneyOut: 'Credit', narration: 'Particulars' },
        amountStyle: 'split',
      },
    },
  };
}
