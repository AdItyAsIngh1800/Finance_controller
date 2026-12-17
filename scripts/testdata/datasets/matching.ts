/**
 * Data built to make matching go wrong.
 *
 * Each dataset attacks one thing: identical prices, split payments, references
 * that look alike, and reasons that could be untrue. The files themselves are
 * simple, so a failure here is the engine's and not the reader's.
 *
 * @module
 */

import { addDays } from '../../../src/core/dates';
import type { Domain } from '../../../src/core/taxonomy';
import { dateText, magnitude, money, toCsv } from '../files';
import { pair, render, Story, type Line, type TestDataset, type TestFile } from '../model';

const START = '2026-04-01';

/** Makes a line. */
const line = (ref: string, date: string, amount: bigint, text: string): Line => ({
  ref, date, amount, text,
});

/** Writes one side as a plain four-column file with a signed amount. */
function plainFile(story: Story, side: 'source' | 'ledger', domain: Domain): TestFile {
  const { rows, headerLine, lineAt } = render(story.lines(side), {
    headings: ['Date', 'Reference', 'Description', 'Amount'],
    row: ({ ref, date, amount, text }) => [
      dateText(date, 'dd Mon yyyy'), ref, text,
      `${amount < 0n ? '-' : ''}${money(magnitude(amount), 'indian')}`,
    ],
  });
  return {
    name: `${side === 'source' ? (domain === 'bank' ? 'statement' : 'processor') : 'books'}.csv`,
    bytes: toCsv(rows),
    headerLine,
    lineAt,
    choices: {
      references: ['Reference'],
      columns: { date: 'Date', amount: 'Amount', narration: 'Description' },
      amountStyle: 'single',
    },
  };
}

/** Assembles a dataset from a story told in plain files. */
function plain(name: string, domain: Domain, about: string, story: Story): TestDataset {
  return {
    name,
    domain,
    about,
    scenarios: story.scenarios,
    source: plainFile(story, 'source', domain),
    ledger: plainFile(story, 'ledger', domain),
  };
}

/** A subscription business where almost every payment is the same amount. */
export function samePrice(): TestDataset {
  const story = new Story(301);
  const { rng } = story;
  const PLAN = 499_00n;
  const utr = (): string => `UPI${600_000_000 + story.next()}`;
  const invoice = (): string => `SUB/${String(story.next()).padStart(6, '0')}`;

  story.add('reference-agrees', 'Paid, and booked under the same reference.', { see: 'matched' }, 6_000, () => {
    const [ref, date] = [utr(), story.date(START, 89)];
    return pair(line(ref, date, PLAN, 'UPI subscription'), line(ref, date, PLAN, 'Subscription'));
  });
  story.add(
    'booked-under-invoice-number',
    'Right amount, right day, but nothing says which payment is whose.',
    { see: 'asked' },
    2_500,
    () => {
      const date = story.date(START, 89);
      return pair(line(utr(), date, PLAN, 'UPI subscription'), line(invoice(), date, PLAN, 'Subscription'));
    },
  );
  story.add(
    'annual-plan-under-invoice-number',
    'A rarer price, so some days have one payment and one invoice and no confusion.',
    { see: 'asked' },
    60,
    (n) => {
      const [date, amount] = [addDays(START, n), 4_999_00n + BigInt(n) * 100_00n];
      return pair(line(utr(), date, amount, 'UPI annual'), line(invoice(), date, amount, 'Annual plan'));
    },
  );
  story.add(
    'month-of-silence',
    'Charged long after the last invoice; nobody booked it.',
    { see: 'reported', as: ['UNMATCHED_SOURCE'] },
    50,
    () => pair(line(utr(), addDays(START, 120 + rng.int(0, 5)), PLAN, 'UPI subscription'), null),
  );
  return plain(
    'same-price',
    'settlement',
    'Nine thousand payments of one amount. The app must match those with a reference and ask about ' +
      'the rest, without pairing strangers.',
    story,
  );
}

/** Invoices paid in parts, in every way a customer labels them. */
export function instalments(): TestDataset {
  const story = new Story(302);
  const invoice = (): string => `INV-${20_000 + story.next()}`;
  /** Splits an amount into unequal parts that add up to it. */
  const split = (total: bigint, parts: number): bigint[] => {
    const each = total / BigInt(parts);
    const cuts = Array.from({ length: parts - 1 }, (_, n) => each + BigInt(n * 1_111 - 500));
    return [...cuts, total - cuts.reduce((a, b) => a + b, 0n)];
  };
  /** One invoice and its payments, a month apart. */
  const paidInParts = (parts: number, label: (ref: string, n: number) => string) => () => {
    const [ref, date, total] = [invoice(), story.date(START, 60), story.uniqueAmount() * 10n];
    return {
      source: split(total, parts).map((amount, n) =>
        line(label(ref, n + 1), addDays(date, n * 30), amount, `Part ${n + 1}`),
      ),
      ledger: [line(ref, date, total, 'Invoice')],
    };
  };
  const settled = { see: 'matched', also: ['PARTIAL_PAYMENT'] } as const;

  story.add('two-parts-numbered', 'INV-1-1 and INV-1-2.', settled, 300, paidInParts(2, (ref, n) => `${ref}-${n}`));
  story.add('three-parts-slash', 'INV-1/1, INV-1/2, INV-1/3.', settled, 200, paidInParts(3, (ref, n) => `${ref}/${n}`));
  story.add('twelve-parts', 'A year of monthly parts.', settled, 60, paidInParts(12, (ref, n) => `${ref}-${n}`));
  story.add('parts-lettered', 'INV-1 A and INV-1 B.', settled, 100, paidInParts(2, (ref, n) => `${ref} ${'AB'[n - 1]}`));
  story.add('parts-with-one-reference', 'The invoice number, unchanged, on every part.', settled, 200, paidInParts(3, (ref) => ref));
  story.add('parts-in-words', 'INV-1 PART 1 and INV-1 PART 2.', settled, 100, paidInParts(2, (ref, n) => `${ref} PART ${n}`));

  story.add(
    'last-part-missing',
    'Two of three parts arrived; the invoice is still partly owed.',
    { see: 'reported', as: ['AMOUNT_MISMATCH'] },
    150,
    () => {
      const [ref, date, total] = [invoice(), story.date(START, 60), story.uniqueAmount() * 10n];
      return {
        source: split(total, 3).slice(0, 2).map((amount, n) =>
          line(`${ref}-${n + 1}`, addDays(date, n), amount, `Part ${n + 1}`),
        ),
        ledger: [line(ref, date, total, 'Invoice')],
      };
    },
  );
  story.add(
    'last-part-missing-one-reference',
    'The same, with the invoice number unchanged on each part.',
    { see: 'reported', as: ['AMOUNT_MISMATCH'] },
    150,
    () => {
      const [ref, date, total] = [invoice(), story.date(START, 60), story.uniqueAmount() * 10n];
      return {
        source: split(total, 3).slice(0, 2).map((amount, n) => line(ref, addDays(date, n), amount, `Part ${n + 1}`)),
        ledger: [line(ref, date, total, 'Invoice')],
      };
    },
  );
  story.add(
    'paid-too-much',
    'The second part was sent twice.',
    { see: 'reported', as: ['AMOUNT_MISMATCH', 'DUPLICATE_SUSPECTED'] },
    80,
    () => {
      const [ref, date, total] = [invoice(), story.date(START, 60), story.uniqueAmount() * 10n];
      const [first = 0n, second = 0n] = split(total, 2);
      return {
        source: [first, second, second].map((amount, n) => line(ref, addDays(date, n), amount, 'Part')),
        ledger: [line(ref, date, total, 'Invoice')],
      };
    },
  );
  story.add(
    'deposit-and-balance-without-reference',
    'Two transfers that add up to one invoice and name no invoice.',
    { see: 'asked' },
    6,
    (n) => {
      const [ref, date] = [invoice(), addDays(START, 400 + n * 40)];
      const total = 7_654_321n + BigInt(n) * 1_000_003n;
      const [first = 0n, second = 0n] = split(total, 2);
      return {
        source: [line(`NEFT${story.next()}`, date, first, 'Deposit'), line(`NEFT${story.next()}`, addDays(date, 4), second, 'Balance')],
        ledger: [line(ref, date, total, 'Invoice')],
      };
    },
  );
  story.add(
    'one-payment-for-several-invoices',
    'A customer cleared four invoices with one transfer.',
    { see: 'noticed' },
    100,
    () => {
      const [date, total] = [story.date(START, 60), story.uniqueAmount() * 10n];
      return {
        source: [line(`RTGS${story.next()}`, date, total, 'Cleared four invoices')],
        ledger: split(total, 4).map((amount) => line(invoice(), date, amount, 'Invoice')),
      };
    },
  );
  story.add(
    'part-that-looks-like-another-invoice',
    'INV-9100 part 1 and the separate invoice INV-91001 are the same amount.',
    { see: 'noticed' },
    40,
    (n) => {
      const [parent, other] = [`BILL-${9_100 + n}`, `BILL-${9_100 + n}1`];
      const [date, amount] = [addDays(START, n), story.uniqueAmount()];
      return [
        pair(line(`${parent}-1`, date, amount, `Part 1 of ${parent}`), null),
        pair(null, line(other, date, amount, 'A different invoice')),
      ];
    },
  );
  return plain(
    'instalments',
    'settlement',
    'Invoices settled in two to twelve parts, labelled the ways customers label them, with parts ' +
      'missing, repeated, unlabelled, or easily confused with another invoice.',
    story,
  );
}

/** References that agree when the money does not, and the other way round. */
export function lookalikeReferences(): TestDataset {
  const story = new Story(303);
  const { rng } = story;
  const day = (): string => story.date(START, 60);
  /** Two unrelated lines that a careless comparison would join. */
  const strangers = (left: string, right: string, date: string, amount: bigint, apart = 0) => [
    pair(line(left, date, amount, 'One customer'), null),
    pair(null, line(right, addDays(date, apart), amount, 'Another customer')),
  ];

  story.add('ordinary', 'References agree.', { see: 'matched' }, 1_500, () => {
    const [ref, date, amount] = [`TXN${80_000 + story.next()}`, day(), BigInt(rng.int(100, 90_000)) * 100n];
    return pair(line(ref, date, amount, 'Receipt'), line(ref, date, amount, 'Receipt'));
  });

  // Removing every separator makes two different documents read the same.
  story.add(
    'numbering-that-reads-the-same',
    '12/345 and 123/45 are different documents from different books.',
    { see: 'noticed' },
    120,
    (n) => strangers(`${12 + n}/3${400 + n}`, `${12 + n}3/${400 + n}`, day(), story.uniqueAmount()),
  );
  story.add(
    'branch-codes-that-run-together',
    'Branch A1 invoice 100 and branch A invoice 1100.',
    { see: 'noticed' },
    60,
    (n) => strangers(`A1-${100 + n}`, `A-1${100 + n}`, day(), story.uniqueAmount()),
  );

  // Words people type when there is no reference. They identify nothing.
  for (const word of ['NA', 'N/A', 'CASH', 'NIL', 'NONE', '0', '000000000000', 'TRANSFER', 'UPI', 'REFUND']) {
    story.add(
      `placeholder-${word.replace('/', '-').toLowerCase()}`,
      `"${word}" typed where no reference exists, on two unrelated lines of one amount.`,
      { see: 'noticed' },
      1,
      () => strangers(word, word, day(), story.uniqueAmount(), 40),
    );
  }
  story.add(
    'placeholder-with-parts',
    'Payments marked UPI-1 and UPI-2 happen to add up to a cash entry marked UPI.',
    { see: 'noticed' },
    1,
    () => [
      pair(line('IMPS-1', '2026-04-03', 1_234_56n, 'One customer'), null),
      pair(line('IMPS-2', '2026-05-20', 2_345_67n, 'A second customer'), null),
      pair(null, line('IMPS', '2026-04-28', 3_580_23n, 'A third customer')),
    ],
  );

  story.add(
    'hindi-references',
    'Two bills numbered in Hindi that share only their digits.',
    { see: 'noticed' },
    40,
    (n) => strangers(`दिल्ली-${500 + n}`, `मुंबई-${500 + n}`, day(), story.uniqueAmount()),
  );
  story.add(
    'hindi-reference-without-digits',
    'A reference in letters the app does not compare. It must not be lost.',
    { see: 'asked' },
    20,
    (n) => {
      const [date, amount] = [day(), story.uniqueAmount()];
      const ref = `रसीद${'कखगघचछजझटठडढणतथदधनपफ'[n]}`;
      return pair(line(ref, date, amount, 'Receipt'), line(ref, date, amount, 'Receipt'));
    },
  );
  story.add(
    'number-series-restarts-each-year',
    'Invoice 0041 of last year and invoice 0041 of this year, same amount.',
    { see: 'noticed' },
    80,
    (n) => strangers(`S/${String(n + 1).padStart(4, '0')}`, `S/${String(n + 1).padStart(4, '0')}`, '2026-04-10', story.uniqueAmount(), -365),
  );

  story.add(
    'last-digit-differs',
    'Consecutive orders of one price on one day. One unpaid, the other unbooked.',
    { see: 'noticed' },
    200,
    (n) => strangers(`ORDER${700_000 + n * 10}`, `ORDER${700_001 + n * 10}`, day(), story.uniqueAmount()),
  );
  story.add(
    'leading-zeros-dropped',
    'Excel turned 000482 into 482.',
    { see: 'asked' },
    100,
    (n) => {
      const [date, amount] = [day(), story.uniqueAmount()];
      return pair(line(`000${4_820 + n}`, date, amount, 'Receipt'), line(`${4_820 + n}`, date, amount, 'Receipt'));
    },
  );
  story.add(
    'reference-inside-a-longer-one',
    'The bank adds a prefix and a suffix to the reference.',
    { see: 'asked' },
    150,
    () => {
      const [ref, date, amount] = [`Q${story.next()}X`, day(), story.uniqueAmount()];
      return pair(line(`UPI/${ref}/HDFC`, date, amount, 'Receipt'), line(ref, date, amount, 'Receipt'));
    },
  );
  story.add(
    'spaces-and-case',
    'The same reference typed with other spacing, case and dashes.',
    { see: 'matched' },
    150,
    () => {
      const [n, date, amount] = [story.next(), day(), story.uniqueAmount()];
      return pair(
        line(`PO ${n} / mum`, date, amount, 'Receipt'),
        line(`po${n}–MUM`, date, amount, 'Receipt'),
      );
    },
  );
  return plain(
    'lookalike-references',
    'bank',
    'References that look the same and are not, placeholders that mean nothing, other scripts, and ' +
      'number series that restart. Unrelated pairs share an exact amount, so any carelessness shows.',
    story,
  );
}

/** Amounts at the edges: a paisa apart, enormous, negative, and each with a reason. */
export function amountsAndReasons(): TestDataset {
  const story = new Story(304);
  const { rng } = story;
  const order = (): string => `ORD-${40_000 + story.next()}`;
  const day = (): string => story.date(START, 60);

  /** A settlement line with its breakdown. Net is always what the parts come to. */
  const payout = (
    ref: string,
    date: string,
    parts: { readonly sale: bigint; readonly fee?: bigint; readonly refund?: bigint; readonly chargeback?: bigint },
  ): Line => {
    const { sale, fee = 0n, refund = 0n, chargeback = 0n } = parts;
    return {
      ...line(ref, date, sale - fee - refund - chargeback, 'Payout'),
      cells: {
        gross: money(sale), fees: money(fee), refunds: money(refund), chargebacks: money(chargeback),
      },
    };
  };
  const SALE = 10_000_00n;
  const sale = (): bigint => SALE + BigInt(rng.int(1, 9_000)) * 100n;
  const mismatch = (says?: RegExp, neverSays?: RegExp) =>
    ({
      see: 'reported',
      as: ['AMOUNT_MISMATCH'],
      ...(says === undefined ? {} : { says }),
      ...(neverSays === undefined ? {} : { neverSays }),
    }) as const;

  story.add('agrees', 'Every figure agrees.', { see: 'matched' }, 1_200, () => {
    const [ref, date, parts] = [order(), day(), { sale: sale(), fee: 236_00n }];
    return pair(payout(ref, date, parts), payout(ref, date, parts));
  });
  story.add(
    'refund-unrecorded',
    'The processor deducted a refund the books do not have.',
    mismatch(/refund/i),
    100,
    () => {
      const [ref, date, parts] = [order(), day(), { sale: sale(), fee: 236_00n }];
      return pair(payout(ref, date, { ...parts, refund: 1_500_00n }), payout(ref, date, parts));
    },
  );
  story.add(
    'refund-only-in-books',
    'The books deducted a refund the processor never made.',
    mismatch(/refund/i, /the ledger never recorded/i),
    100,
    () => {
      const [ref, date, parts] = [order(), day(), { sale: sale(), fee: 236_00n }];
      return pair(payout(ref, date, parts), payout(ref, date, { ...parts, refund: 1_500_00n }));
    },
  );
  story.add(
    'chargeback-unrecorded',
    'The processor deducted a chargeback the books do not have.',
    mismatch(/chargeback/i),
    100,
    () => {
      const [ref, date, parts] = [order(), day(), { sale: sale(), fee: 236_00n }];
      return pair(payout(ref, date, { ...parts, chargeback: 2_100_00n }), payout(ref, date, parts));
    },
  );
  story.add(
    'chargeback-only-in-books',
    'The books deducted a chargeback the processor never took.',
    mismatch(/chargeback/i, /absent from the ledger/i),
    100,
    () => {
      const [ref, date, parts] = [order(), day(), { sale: sale(), fee: 236_00n }];
      return pair(payout(ref, date, parts), payout(ref, date, { ...parts, chargeback: 2_100_00n }));
    },
  );
  story.add(
    'fee-higher-than-booked',
    'The processor charged more than the books expected.',
    mismatch(/fee/i),
    100,
    () => {
      const [ref, date, amount] = [order(), day(), sale()];
      return pair(payout(ref, date, { sale: amount, fee: 300_00n }), payout(ref, date, { sale: amount, fee: 236_00n }));
    },
  );
  story.add(
    'fee-lower-than-booked',
    'The processor charged less than the books expected.',
    mismatch(/fee/i, /charged .* more in fees/i),
    100,
    () => {
      const [ref, date, amount] = [order(), day(), sale()];
      return pair(payout(ref, date, { sale: amount, fee: 200_00n }), payout(ref, date, { sale: amount, fee: 236_00n }));
    },
  );
  story.add(
    'refund-and-fee-together',
    'Two causes at once. Naming one of them as the whole reason would be wrong.',
    mismatch(undefined, /netted a refund of .* leaving the two sides/i),
    60,
    () => {
      const [ref, date, amount] = [order(), day(), sale()];
      return pair(
        payout(ref, date, { sale: amount, fee: 300_00n, refund: 700_00n }),
        payout(ref, date, { sale: amount, fee: 236_00n }),
      );
    },
  );

  for (const [name, gap, see] of [
    ['one-paisa-apart', 1n, 'asked'],
    ['ninety-nine-paise-apart', 99n, 'asked'],
    ['one-rupee-apart', 100n, 'asked'],
    ['one-rupee-and-a-paisa-apart', 101n, 'reported'],
  ] as const) {
    story.add(
      name,
      'Same reference; the difference sits on the edge of what may be called rounding.',
      see === 'asked' ? { see } : mismatch(),
      60,
      () => {
        const [ref, date, amount] = [order(), day(), sale()];
        return pair(payout(ref, date, { sale: amount }), payout(ref, date, { sale: amount + gap }));
      },
    );
  }
  story.add(
    'larger-than-a-number-can-hold',
    'Over ninety lakh crore rupees, one paisa apart. Ordinary numbers cannot tell them apart.',
    { see: 'asked' },
    20,
    (n) => {
      const [ref, date] = [order(), day()];
      const amount = 9_007_199_254_740_993n + BigInt(n) * 1_000_000n;
      return pair(payout(ref, date, { sale: amount }), payout(ref, date, { sale: amount - 1n }));
    },
  );
  story.add('one-paisa', 'The smallest possible payment.', { see: 'matched' }, 30, () => {
    const [ref, date] = [order(), day()];
    return pair(payout(ref, date, { sale: 1n }), payout(ref, date, { sale: 1n }));
  });
  story.add(
    'nothing-left-to-pay-out',
    'Refunds took the whole sale, so the payout is 0.00 on both sides.',
    { see: 'matched' },
    40,
    () => {
      const [ref, date, amount] = [order(), day(), sale()];
      const parts = { sale: amount, refund: amount };
      return pair(payout(ref, date, parts), payout(ref, date, parts));
    },
  );
  story.add(
    'payout-below-zero',
    'Refunds were larger than sales, so the processor is owed money.',
    { see: 'matched' },
    40,
    () => {
      const [ref, date, amount] = [order(), day(), sale()];
      const parts = { sale: amount, refund: amount + 2_500_00n };
      return pair(payout(ref, date, parts), payout(ref, date, parts));
    },
  );
  story.add(
    'refund-booked-as-a-sale',
    'Right amount, wrong sign.',
    mismatch(),
    60,
    () => {
      const [ref, date, amount] = [order(), day(), sale()];
      return pair(payout(ref, date, { sale: 0n, refund: amount }), payout(ref, date, { sale: amount }));
    },
  );

  /** Writes a side in the app's own settlement layout, which needs no preview. */
  const file = (side: 'source' | 'ledger'): TestFile => {
    const rendered = render(story.lines(side), {
      headings: ['order_ref', 'txn_date', 'gross', 'fees_total', 'refunds', 'chargebacks', 'net', 'description'],
      row: ({ ref, date, amount, text, cells = {} }) => [
        ref, date, cells.gross ?? '', cells.fees ?? '', cells.refunds ?? '', cells.chargebacks ?? '',
        `${amount < 0n ? '-' : ''}${money(magnitude(amount))}`, text,
      ],
    });
    return {
      name: side === 'source' ? 'processor.csv' : 'books.csv',
      bytes: toCsv(rendered.rows, { encoding: 'utf-8-bom' }),
      headerLine: rendered.headerLine,
      lineAt: rendered.lineAt,
      choices: null,
    };
  };
  return {
    name: 'amounts-and-reasons',
    domain: 'settlement',
    about:
      'Differences of a paisa, sums beyond what ordinary numbers hold, payouts of zero and below, and ' +
      'whether the reason given for each mismatch is true. Loaded in the app’s own layout.',
    scenarios: story.scenarios,
    source: file('source'),
    ledger: file('ledger'),
  };
}
