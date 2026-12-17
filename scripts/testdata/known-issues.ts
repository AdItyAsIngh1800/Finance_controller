/**
 * Faults these datasets have found that are not fixed yet.
 *
 * The check prints them as "known" instead of failing. It fails once one stops
 * happening, so a fix always comes with its line being removed from here.
 *
 * @see scripts/testdata/README.md
 * @module
 */

const PLACEHOLDER = 'Words that stand for "no reference" are treated as real references, so equal amounts match.';
const JOINED = 'Separators are removed before references are compared, so different numbers can read the same.';
const WIDTH = 'Rows with more or fewer cells than the headings are accepted, so figures can land in the wrong column.';
const SIGN = 'The reason checks the size of a difference and not its direction, so it can blame the wrong side.';
const PAGE = 'The run page sends every finding at once, about 5 KB each, however many there are.';
const SUMMARY = 'A summary under the last row has sums in both amount columns, which refuses the whole file.';

/** `dataset/check` to the fault, in one sentence. */
export const KNOWN_ISSUES: Readonly<Record<string, string>> = {
  // Wrong automatic matches. The most serious kind: nobody is asked.
  'instalments/part-that-looks-like-another-invoice': JOINED,
  'lookalike-references/numbering-that-reads-the-same': JOINED,
  'lookalike-references/branch-codes-that-run-together': JOINED,
  'lookalike-references/hindi-references':
    'Letters outside A to Z are dropped, so references in other scripts are compared by their digits alone.',
  'lookalike-references/number-series-restarts-each-year':
    'An exact reference and amount match at any distance in time, so last year’s invoice can take this year’s payment.',
  ...Object.fromEntries(
    ['na', 'n-a', 'cash', 'nil', 'none', '0', '000000000000', 'transfer', 'upi', 'refund', 'with-parts'].map(
      (word) => [`lookalike-references/placeholder-${word}`, PLACEHOLDER],
    ),
  ),
  'database/undo-automatic': 'A person cannot reject an automatic match, so a wrong one cannot be corrected.',

  // Wrong figures loaded from a malformed file.
  'damaged-files/separator-missing': WIDTH,
  'damaged-files/separator-extra': WIDTH,
  'damaged-files/unquoted-thousands': WIDTH,
  'damaged-files/line-break-missing': WIDTH,

  // Untrue or missing explanations.
  'amounts-and-reasons/refund-only-in-books': SIGN,
  'amounts-and-reasons/chargeback-only-in-books': SIGN,
  'amounts-and-reasons/fee-lower-than-booked': SIGN,
  'instalments/last-part-missing':
    'Numbered parts are linked to their invoice only when they add up to it, so a part-paid invoice looks unpaid.',

  // Files that should load.
  'bank-year/reading-source': SUMMARY,
  'format-grid/summary-block': SUMMARY,
  'format-grid/utf-16': 'Files are always read as UTF-8, so Excel’s "Unicode Text" is unreadable.',
  'format-grid/windows-1252': 'Files are always read as UTF-8, so accented letters in older encodings are lost silently.',
  'format-grid/pipe-separated': 'Only commas, semicolons and tabs are recognised as separators.',
  'format-grid/headings-on-line-61': 'Headings are only looked for in the first 40 lines.',
  'bank-year/reading-ledger':
    'Tally’s voucher number is offered as a second reference, though the bank never sees it.',

  // Use at size.
  'scale/one-price-questions': 'Rows with one price and nearby dates chain into a single question thousands of rows long.',
  'database/page-instalments-run': PAGE,
  'database/page-unmatched-10000-run': PAGE,

  // Search.
  'database/lookup-wildcards': 'A search for % or _ is treated as "anything", so it returns unrelated rows.',
};
