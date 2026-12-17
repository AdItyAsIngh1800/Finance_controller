/**
 * Online shops paid through Razorpay.
 *
 * `razorpay-month` compares Razorpay's Settlement Recon report with the shop's
 * own order export, on the sale amount. `razorpay-excel` compares the Combined
 * report, saved from Excel with its dates damaged, on the amount paid out.
 *
 * Headings come from the sample reports Razorpay publishes. Values are made up.
 *
 * @module
 */

import { addDays } from '../../../src/core/dates';
import { dateText, magnitude, money, toCsv, toXlsx, type XlsxCell } from '../files';
import { pair, render, Story, type Line, type TestDataset } from '../model';

/** Prices a shop really charges, so thousands of orders share an amount. */
const PRICES = [
  199_00n, 299_00n, 349_00n, 499_00n, 599_00n, 799_00n, 999_00n, 1_299_00n, 1_499_00n, 1_999_00n,
  2_499_00n, 2_999_00n, 4_999_00n, 9_999_00n, 24_999_00n, 1_149_50n, 1_49_99n,
];

const METHODS = ['upi', 'card', 'netbanking', 'wallet', 'emi'] as const;

/** Two percent of the sale, as Razorpay charges, rounded to the paisa. */
const feeOn = (sale: bigint): bigint => (magnitude(sale) * 2n + 50n) / 100n;
/** GST at 18% on that fee. */
const gstOn = (fee: bigint): bigint => (fee * 18n + 50n) / 100n;

/** A Razorpay-style id: a prefix and fourteen letters and digits. */
function razorpayId(prefix: string, n: number): string {
  // Multiplying by a number coprime with the range scatters consecutive ids.
  const body = ((BigInt(n) * 6_700_417n) % 36n ** 8n).toString(36).padStart(8, '0');
  return `${prefix}_Rz${body}${(n % 1296).toString(36).padStart(2, '0')}Qa`;
}

/** One row of a Razorpay report before it is laid out. */
function razorpayLine(
  story: Story,
  kind: 'payment' | 'refund' | 'adjustment',
  options: {
    readonly order: string;
    readonly date: string;
    readonly sale: bigint;
    /** Money withheld that no column explains. */
    readonly unexplained?: bigint;
    /** Compare the sale amount or the amount paid. */
    readonly compare: 'gross' | 'net';
    readonly settled?: boolean;
    readonly withoutReceipt?: boolean;
  },
): Line {
  const { order, date, sale, compare, unexplained = 0n } = options;
  const n = story.next();
  const fee = kind === 'payment' ? feeOn(sale) : 0n;
  const tax = gstOn(fee);
  const net = sale - fee - tax - unexplained;
  const id = razorpayId(kind === 'payment' ? 'pay' : kind === 'refund' ? 'rfnd' : 'adj', n);
  const orderId = kind === 'adjustment' ? '' : razorpayId('order', n + 500_000);
  const receipt = options.withoutReceipt === true ? '' : order;
  return {
    ref: receipt || orderId || id,
    date,
    amount: compare === 'gross' ? sale : net,
    text: `${kind} ${order}`.trim(),
    cells: {
      kind,
      id,
      orderId,
      receipt,
      amount: money(magnitude(sale)),
      fee: money(fee),
      tax: money(tax),
      feeWithTax: money(fee + tax),
      debit: net < 0n ? money(-net) : '0.00',
      credit: net < 0n ? '0.00' : money(net),
      method: story.rng.pick(METHODS),
      settled: options.settled === false ? '0' : '1',
      payout: `setl_${date.replaceAll('-', '')}`,
      utr: `AXISCN${date.replaceAll('-', '').slice(2)}${String(n % 100).padStart(2, '0')}`,
      settledOn: addDays(date, 2),
    },
  };
}

/** The shop's line for an order or a credit note. */
function shopLine(order: string, date: string, amount: bigint, text: string): Line {
  return { ref: order, date, amount, text };
}

/** One busy month: payments, refunds and everything that goes wrong with them. */
export function razorpayMonth(): TestDataset {
  const story = new Story(101);
  const START = '2026-08-01';
  const order = (): string => `BLR-${100_000 + story.next()}`;
  const day = (): string => story.date(START, 30);
  const price = (): bigint => story.rng.pick(PRICES);
  const paid = (name: string, date: string, sale: bigint, unexplained = 0n): Line =>
    razorpayLine(story, 'payment', { order: name, date, sale, compare: 'gross', unexplained });
  const refunded = (name: string, date: string, sale: bigint): Line =>
    razorpayLine(story, 'refund', { order: name, date, sale: -sale, compare: 'gross' });

  story.add('paid-order', 'A customer paid and the shop recorded it.', { see: 'matched' }, 9_000, () => {
    const [name, date, sale] = [order(), day(), price()];
    return pair(paid(name, addDays(date, story.rng.int(0, 1)), sale), shopLine(name, date, sale, 'Sale'));
  });
  story.add(
    'order-number-styled-differently',
    'The shop writes #BLR 100123, the payment says BLR-100123.',
    { see: 'matched' },
    400,
    () => {
      const [name, date, sale] = [order(), day(), price()];
      const styled = story.rng.pick([`#${name}`, name.toLowerCase(), name.replace('-', ' '), name.replace('-', '/')]);
      return pair(paid(name, date, sale), shopLine(styled, date, sale, 'Sale'));
    },
  );
  story.add(
    'refund-recorded-both-sides',
    'Sale and full refund, under one order number, in both files.',
    { see: 'matched' },
    300,
    () => {
      const [name, date, sale] = [order(), day(), price()];
      const later = addDays(date, story.rng.int(1, 12));
      return [
        pair(paid(name, date, sale), shopLine(name, date, sale, 'Sale')),
        pair(refunded(name, later, sale), shopLine(name, later, -sale, 'Credit note')),
      ];
    },
  );
  const forgottenRefunds = Array.from({ length: 180 }, () => {
    const [name, date, sale] = [order(), day(), price()];
    return { name, date, sale };
  });
  story.add(
    'sale-behind-a-forgotten-refund',
    'The sale itself is right in both files.',
    { see: 'matched' },
    180,
    (n) => {
      const { name, date, sale } = forgottenRefunds[n] as (typeof forgottenRefunds)[number];
      return pair(paid(name, date, sale), shopLine(name, date, sale, 'Sale'));
    },
  );
  story.add(
    'refund-missing-from-books',
    'Razorpay refunded part of an order and the shop never recorded it.',
    { see: 'reported', as: ['UNMATCHED_SOURCE'] },
    180,
    (n) => {
      const { name, date, sale } = forgottenRefunds[n] as (typeof forgottenRefunds)[number];
      return pair(refunded(name, addDays(date, 4), sale / 4n + BigInt(n)), null);
    },
  );
  story.add(
    'customer-paid-twice',
    'Two payments for one order; the shop expects one.',
    { see: 'asked' },
    60,
    () => {
      const [name, date, sale] = [order(), day(), price()];
      return {
        source: [paid(name, date, sale), paid(name, date, sale)],
        ledger: [shopLine(name, date, sale, 'Sale')],
      };
    },
  );
  story.add(
    'paid-less-than-invoiced',
    'A coupon was applied at payment and not in the books.',
    { see: 'reported', as: ['AMOUNT_MISMATCH'] },
    120,
    () => {
      const [name, date, sale] = [order(), day(), price()];
      const coupon = story.rng.pick([50_00n, 100_00n, 25_00n]);
      return pair(paid(name, date, sale - coupon), shopLine(name, date, sale, 'Sale'));
    },
  );
  story.add(
    'books-rounded-to-the-rupee',
    'The shop rounds 1,149.50 to 1,150.00.',
    { see: 'asked' },
    80,
    () => {
      const [name, date] = [order(), day()];
      return pair(paid(name, date, 1_149_50n), shopLine(name, date, 1_150_00n, 'Sale'));
    },
  );
  story.add(
    'cash-on-delivery',
    'The shop recorded the order but Razorpay was never involved.',
    { see: 'noticed' },
    250,
    () => pair(null, shopLine(order(), day(), price(), 'Sale, cash on delivery')),
  );
  story.add(
    'sale-missing-from-books',
    'Razorpay collected money the shop has no order for.',
    { see: 'noticed' },
    120,
    () => pair(paid(order(), day(), price()), null),
  );
  story.add(
    'strangers-with-one-price',
    'A missing order and an unrelated unpaid one, same price, same day.',
    { see: 'noticed' },
    150,
    () => {
      const [date, sale] = [day(), price()];
      return [pair(paid(order(), date, sale), null), pair(null, shopLine(order(), date, sale, 'Sale'))];
    },
  );
  story.add(
    'payment-link-without-order-number',
    'Paid through a link, so only Razorpay’s own id is there. Amount and date agree.',
    { see: 'asked' },
    100,
    () => {
      const [name, date, sale] = [order(), day(), story.uniqueAmount()];
      const line = razorpayLine(story, 'payment', {
        order: name, date, sale, compare: 'gross', withoutReceipt: true,
      });
      return pair(line, shopLine(name, date, sale, 'Sale'));
    },
  );
  story.add(
    'dispute-deducted',
    'Razorpay took money back for a chargeback. No order number, not in the books.',
    { see: 'reported', as: ['UNMATCHED_SOURCE'] },
    40,
    () => pair(
      razorpayLine(story, 'adjustment', { order: '', date: day(), sale: -story.uniqueAmount(), compare: 'gross' }),
      null,
    ),
  );
  story.add(
    'processor-kept-too-much',
    'The amount paid is less than sale minus fee minus GST.',
    { see: 'matched', also: ['FEE_VARIANCE'] },
    60,
    () => {
      const [name, date, sale] = [order(), day(), price()];
      return pair(paid(name, date, sale, BigInt(story.rng.int(1, 5_000))), shopLine(name, date, sale, 'Sale'));
    },
  );
  story.add(
    'invoiced-when-shipped',
    'Paid at once, invoiced over a week later.',
    { see: 'matched', also: ['TIMING_DIFFERENCE'] },
    200,
    () => {
      const [name, date, sale] = [order(), story.date(START, 15), price()];
      return pair(paid(name, date, sale), shopLine(name, addDays(date, story.rng.int(8, 14)), sale, 'Sale'));
    },
  );

  const source = render(story.lines('source'), {
    headings: [
      'transaction_entity', 'entity_id', 'amount', 'currency', 'fee (exclusive tax)', 'tax', 'debit',
      'credit', 'payment_method', 'card_type', 'issuer_name', 'entity_created_at', 'payment_notes',
      'arn', 'entity_description', 'order_id', 'order_receipt', 'dispute_id', 'settlement_id',
      'settled_at', 'settlement_utr',
    ],
    row: ({ date, text, cells = {} }) => [
      cells.kind ?? '', cells.id ?? '', cells.amount ?? '', 'INR', cells.fee ?? '', cells.tax ?? '',
      cells.debit ?? '', cells.credit ?? '', cells.method ?? '', '', '',
      dateText(date, 'dd/mm/yyyy hh:mm:ss'), '', '', text, cells.orderId ?? '', cells.receipt ?? '',
      '', cells.payout ?? '', dateText(cells.settledOn ?? date, 'dd/mm/yyyy'), cells.utr ?? '',
    ],
  });
  const ledger = render(story.lines('ledger'), {
    before: [['Blue Lotus Retail'], ['Sales register', '1 Aug 2026 to 31 Aug 2026']],
    headings: ['Invoice Date', 'Order No', 'Type', 'Customer', 'GSTIN', 'Order Total'],
    row: (line, index) => [
      dateText(line.date, 'dd-mm-yyyy'), line.ref, line.text, `Customer ${index % 700}`, '',
      `${line.amount < 0n ? '-' : ''}${money(magnitude(line.amount), 'indian')}`,
    ],
    after: [['', '', '', '', 'Total', '']],
  });

  return {
    name: 'razorpay-month',
    domain: 'settlement',
    about:
      'A shop’s busiest month from Razorpay’s Settlement Recon report, against its order export, ' +
      'compared on the sale amount. Few prices, so thousands of orders share an amount.',
    scenarios: story.scenarios,
    source: {
      name: 'razorpay-settlement-recon.csv',
      bytes: toCsv(source.rows),
      headerLine: source.headerLine,
      lineAt: source.lineAt,
      choices: {
        references: ['order_receipt', 'order_id', 'entity_id'],
        columns: {
          date: 'entity_created_at', moneyIn: 'credit', moneyOut: 'debit', gross: 'amount',
          fee: 'fee (exclusive tax)', feeTax: 'tax', rowType: 'transaction_entity',
          narration: 'entity_description',
        },
        amountStyle: 'split',
        compare: 'gross',
        dateOrder: 'day-first',
      },
    },
    ledger: {
      name: 'shop-sales-register.csv',
      bytes: toCsv(ledger.rows),
      headerLine: ledger.headerLine,
      lineAt: ledger.lineAt,
      choices: {
        references: ['Order No'],
        columns: { date: 'Invoice Date', amount: 'Order Total' },
        amountStyle: 'single',
        dateOrder: 'day-first',
      },
    },
  };
}

/** The Combined report, opened and saved in a month-first Excel. */
export function razorpayExcel(): TestDataset {
  const story = new Story(102);
  const START = '2026-07-01';
  const order = (): string => `${7_000_000 + story.next()}`;
  const day = (): string => story.date(START, 60);
  const line = (
    kind: 'payment' | 'refund' | 'adjustment',
    name: string,
    date: string,
    sale: bigint,
    unexplained = 0n,
  ): Line => razorpayLine(story, kind, { order: name, date, sale, compare: 'net', unexplained });
  const book = (name: string, date: string, amount: bigint): Line =>
    shopLine(name, date, amount, 'Razorpay receipt');

  story.add('paid-order', 'Paid out and booked at the same net amount.', { see: 'matched' }, 4_500, () => {
    const [name, date] = [order(), day()];
    const source = line('payment', name, date, story.rng.pick(PRICES));
    return { source: [source], ledger: [book(name, date, source.amount)] };
  });
  story.add(
    'booked-before-fees',
    'The books hold the sale amount, so each is higher by the fee.',
    { see: 'reported', as: ['AMOUNT_MISMATCH'], says: /fee/i },
    150,
    () => {
      const [name, date, sale] = [order(), day(), story.rng.pick(PRICES)];
      return { source: [line('payment', name, date, sale)], ledger: [book(name, date, sale)] };
    },
  );
  story.add('refund-in-both', 'A refund, booked.', { see: 'matched' }, 200, () => {
    const [name, date] = [order(), day()];
    const source = line('refund', name, date, -story.rng.pick(PRICES));
    return { source: [source], ledger: [book(name, date, source.amount)] };
  });
  story.add(
    'not-in-books',
    'Paid out, never booked.',
    { see: 'noticed' },
    120,
    () => ({ source: [line('payment', order(), day(), story.rng.pick(PRICES))], ledger: [] }),
  );
  story.add(
    'processor-kept-too-much',
    'Less was paid than the sale minus fees, and the books took the paid figure.',
    { see: 'matched', also: ['FEE_VARIANCE'] },
    50,
    () => {
      const [name, date] = [order(), day()];
      const source = line('payment', name, date, 2_499_00n, BigInt(story.rng.int(100, 9_000)));
      return { source: [source], ledger: [book(name, date, source.amount)] };
    },
  );

  /**
   * What a month-first Excel leaves behind: 12/07 becomes 7 December, a real
   * date, and 14/07 stays text because there is no month 14.
   */
  const damaged = (iso: string): XlsxCell => {
    const [year, month, date] = iso.split('-');
    return Number(date) <= 12
      ? { date: `${year}-${date}-${month}` }
      : dateText(iso, 'dd/mm/yyyy hh:mm:ss');
  };
  const number = (text = '0'): XlsxCell => ({ number: text.replace(/\.?0+$/, '') || '0' });
  /** Rows the report holds that are not money paid: payout totals and held payments. */
  const aside = (kind: string, settled: string, n: number): XlsxCell[] => [
    kind, razorpayId('x', n), { date: '2026-07-07' }, number('9999.00'), 'INR', number('0.00'),
    number('0.00'), number('0.00'), number('9999.00'), settled, '', '', 'setl_total', 'netbanking',
  ];
  const source = render<XlsxCell>(story.lines('source'), {
    headings: [
      'type', 'entity_id', 'created_at', 'amount', 'currency', 'fee', 'tax', 'debit', 'credit',
      'settled', 'order_id', 'order_receipt', 'settlement_id', 'method',
    ],
    row: ({ date, cells = {} }) => [
      cells.kind ?? '', cells.id ?? '', damaged(date), number(cells.amount), 'INR',
      number(cells.feeWithTax), number(cells.tax), number(cells.debit), number(cells.credit),
      cells.settled ?? '1', cells.orderId ?? '',
      // Order numbers are digits, so Excel stored them as numbers.
      cells.receipt === undefined || cells.receipt === '' ? null : { number: cells.receipt },
      cells.payout ?? '', cells.method ?? '',
    ],
    pageBreak: { every: 75, rows: [aside('settlement', '1', 1), aside('payment', '0', 2)] },
  });
  const ledger = render<XlsxCell>(story.lines('ledger'), {
    headings: ['Date', 'Receipt No', 'Particulars', 'Amount'],
    row: ({ date, ref, text, amount }) => [
      { date }, { number: ref }, text, { number: (Number(amount) / 100).toString() },
    ],
  });

  return {
    name: 'razorpay-excel',
    domain: 'settlement',
    about:
      'Razorpay’s Combined report saved from Excel: swapped dates, order numbers stored as numbers, ' +
      'payout totals and held payments between the rows. Compared on the amount paid.',
    scenarios: story.scenarios,
    source: {
      name: 'razorpay-combined.xlsx',
      bytes: toXlsx([
        { name: 'Read me', rows: [['Generated by Razorpay'], ['Amounts in INR']] },
        { name: 'Transactions', rows: source.rows },
      ]),
      sheet: 'Transactions',
      headerLine: source.headerLine,
      lineAt: source.lineAt,
      choices: {
        references: ['order_receipt', 'order_id', 'entity_id'],
        columns: {
          date: 'created_at', moneyIn: 'credit', moneyOut: 'debit', gross: 'amount', fee: 'fee',
          rowType: 'type', settled: 'settled',
        },
        amountStyle: 'split',
        dateOrder: 'day-first',
        unswapDates: true,
      },
    },
    ledger: {
      name: 'receipts-book.xlsx',
      bytes: toXlsx([{ name: 'Receipts', rows: ledger.rows }]),
      headerLine: ledger.headerLine,
      lineAt: ledger.lineAt,
      choices: {
        references: ['Receipt No'],
        columns: { date: 'Date', amount: 'Amount', narration: 'Particulars' },
        amountStyle: 'single',
      },
    },
  };
}
