/**
 * Reading files that are not in the app's own layout.
 *
 * A {@link FileLayout} says which column of a client's file is which. This
 * module proposes one from the headings ({@link suggestLayout}) and rearranges
 * the file into the app's own layout with it ({@link readWithLayout}), so the
 * settlement and bank adapters go on doing the checking they always did.
 *
 * The browser's preview and the server's import both call
 * {@link readWithLayout}. What a person approved is therefore what gets stored.
 *
 * Everything here is plain code. A column is proposed by its name or by what its
 * cells contain, and a person confirms it before anything loads.
 *
 * @see docs/ARCHITECTURE.md §3 — the adapter pattern
 * @see docs/REQUIREMENTS.md FR-3
 * @module
 */

import {
  detectDateOrder,
  detectSwappedDates,
  parseDate,
  swapDayAndMonth,
  type DateOrder,
} from '../dates';
import {
  ZERO_MINOR,
  absMinor,
  parseMinor,
  subMinor,
  sumMinor,
  toDecimalString,
  toMinor,
  type Minor,
} from '../money';
import type { Domain, RecordSide } from '../taxonomy';
import { BANK_REQUIRED_COLUMNS, readBankTable } from './bank';
import { CsvParseError, parseGrid, type CsvRow } from './csv';
import { SETTLEMENT_REQUIRED_COLUMNS, readSettlementTable } from './settlement';
import type { AdapterResult, RowError } from './types';

/** Parts of a record that come from one column each. */
export const COLUMN_ROLES = [
  'date',
  'moneyIn',
  'moneyOut',
  'amount',
  'marker',
  'gross',
  'fee',
  'feeTax',
  'refunds',
  'chargebacks',
  'narration',
  'balance',
  'rowType',
  'settled',
] as const;

/** One of {@link COLUMN_ROLES}. */
export type ColumnRole = (typeof COLUMN_ROLES)[number];

/** How many columns can stand in for a reference, each used when those before it are blank. */
export const MAX_REFERENCE_COLUMNS = 3;

/** Which column of a file is which, and how to read it. Columns are 0-based positions. */
export interface FileLayout {
  /** The line the headings are on, counted as the file shows it. */
  readonly headerLine: number;
  /** Reference columns in order of preference. Empty when the file has none. */
  readonly references: readonly number[];
  /** The column for each part of a record. Absent when the file has none. */
  readonly columns: Readonly<Partial<Record<ColumnRole, number>>>;
  /**
   * Whether amounts sit in separate money-in and money-out columns, or in one.
   * One column may be signed, or marked Cr/Dr in the cell or in a second column.
   */
  readonly amountStyle: 'split' | 'single';
  /**
   * Which word means money in. A bank statement credits a deposit; a company's
   * own bank ledger debits it. Read wrongly, every amount changes sign.
   */
  readonly moneyInWord: 'cr' | 'dr';
  /** Which figure to reconcile on. Only settlement files have a choice. */
  readonly compare: 'net' | 'gross';
  /** How to read `03/04/2026`. `null` until the file proves it or a person says. */
  readonly dateOrder: DateOrder | null;
  /** Put back dates whose day and month Excel swapped. */
  readonly unswapDates: boolean;
}

/** A line left out of the import, and why. */
export interface SkippedLine {
  readonly lineNumber: number;
  readonly reason: string;
  /** The start of the line, so a person can recognise it. */
  readonly text: string;
}

/** What a file becomes under a layout. */
export interface LayoutResult extends AdapterResult {
  /** Lines left out. Shown before loading, so nothing disappears quietly. */
  readonly skipped: readonly SkippedLine[];
}

/** What the date column shows about itself. */
export interface DateCheck {
  /** The order the dates prove, or why they do not. See {@link detectDateOrder}. */
  readonly order: ReturnType<typeof detectDateOrder>;
  /** Whether Excel swapped some days and months. See {@link detectSwappedDates}. */
  readonly swap: ReturnType<typeof detectSwappedDates>;
  /** Up to three cells that show the problem. */
  readonly examples: readonly string[];
}

/** Lines searched for the headings. Bank portals print an address block first. */
const HEADER_SEARCH_LINES = 40;

/** Longest stretch of a skipped line worth showing. */
const SKIPPED_TEXT_LENGTH = 80;

/** A balance line printed among the transactions, as Tally does: "By Opening Balance". */
const BALANCE_LINE = /^(?:(?:to|by)\s+)?(?:opening|closing)\s+balance\W*$|^(?:brought|carried)\s+forward\W*$/i;

/** A reference Excel displayed as a number, losing its last digits: `2.19E+11`. */
const SHORTENED_REFERENCE = /^\d(?:\.\d+)?E\+\d+$/i;

/** Reduces a heading to letters and digits, so `Chq./Ref.No.` is `chqrefno`. */
function headingKey(heading: string): string {
  return heading.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * Identifies a file's layout by its headings.
 *
 * @param headings - The heading cells.
 * @returns A key equal for any two files with the same columns in the same order.
 */
export function layoutKey(headings: readonly string[]): string {
  return headings.map(headingKey).join('|');
}

/**
 * Reports whether a file is already in the app's own layout.
 *
 * Such a file needs no preview: there is nothing to decide about it.
 *
 * @param grid - The file's lines.
 * @param domain - Which domain the dataset belongs to.
 */
export function isAppLayout(grid: readonly CsvRow[], domain: Domain): boolean {
  const present = new Set(grid[0]?.values.map((name) => name.trim().toLowerCase()));
  const required = domain === 'bank' ? BANK_REQUIRED_COLUMNS : SETTLEMENT_REQUIRED_COLUMNS;
  return required.every((name) => present.has(name));
}

/** Heading patterns for one role, most specific first. */
type Patterns = readonly RegExp[];

const DATE: Patterns = [
  /^(txn|tran|transaction|posting|posted|voucher|invoice|order|payment)date$/,
  /^entitycreatedat$/,
  /^createdat$/,
  /^date$/,
  /^valued(ate|t)$/,
  /date/,
  /^settledat$/,
];
const REFERENCE: Record<Domain, Patterns> = {
  settlement: [
    /^orderref/,
    /^orderreceipt$/,
    /^order(id|no|number)$/,
    /^(invoice|bill|voucher|vch|receipt)(id|no|number|ref)?$/,
    /ref(?!und)/,
    /^entityid$/,
    /^(payment|transaction|txn)id$/,
  ],
  bank: [
    /utr/,
    /^(chq|cheque)/,
    /^ref/,
    /ref/,
    /^(txn|tran|transaction)(id|no|number)$/,
    /^(voucher|vch)(no|number)$/,
  ],
};
const GROSS: Patterns = [/^gross/, /^(sale|order)s?(amount|value|total)$/];
const FEE: Patterns = [/^feestotal$|^totalfees$/, /^fee/, /commission|^mdr/, /charges$/];
const FEE_TAX: Patterns = [/^tax$/, /gst/, /gateway/, /taxonfee|feetax/];
const REFUNDS: Patterns = [/^refunds?(amount)?$/];
const CHARGEBACKS: Patterns = [/^chargebacks?(amount)?$/];
const NET: Patterns = [/^net/, /^settle(d|ment)amount$/, /^payout(amount)?$/];
const ANY_AMOUNT: Patterns = [/^amount/, /amount|^total$|^value$/];
const NARRATION: Patterns = [/narration/, /particular/, /description/, /remark|detail/];
const BALANCE: Patterns = [/balance/];
const DEPOSIT: Patterns = [/deposit/, /moneyin|paidin/];
const WITHDRAWAL: Patterns = [/withdraw/, /moneyout|paidout/];
const CREDIT: Patterns = [/^credit/, /credit(amount|amt)?$/, /^cr(amount|amt)?$/];
const DEBIT: Patterns = [/^debit/, /debit(amount|amt)?$/, /^dr(amount|amt)?$/];

/** Every pattern, used to tell a heading line from a line of data. */
const ANY_HEADING: Patterns = [
  ...DATE,
  ...REFERENCE.settlement,
  ...REFERENCE.bank,
  ...FEE,
  ...NET,
  ...ANY_AMOUNT,
  ...NARRATION,
  ...BALANCE,
  ...DEPOSIT,
  ...WITHDRAWAL,
  ...CREDIT,
  ...DEBIT,
];

/**
 * Finds the line the headings are on.
 *
 * @param grid - The file's lines.
 * @returns The line with the most recognised headings among the first
 *   {@link HEADER_SEARCH_LINES}, or the first line if none is recognised.
 */
export function findHeaderLine(grid: readonly CsvRow[]): number {
  let best = { line: grid[0]?.lineNumber ?? 1, score: 0 };
  for (const row of grid.slice(0, HEADER_SEARCH_LINES)) {
    const score = row.values.filter((cell) => {
      const key = headingKey(cell);
      // A heading is a short label. "Statement of account, with details of all
      // amounts…" matches several patterns and is not one.
      return key.length > 0 && key.length <= 30 && ANY_HEADING.some((pattern) => pattern.test(key));
    }).length;
    // Fewer than two is a title or an address, not a row of headings.
    if (score >= 2 && score > best.score) best = { line: row.lineNumber, score };
  }
  return best.line;
}

/**
 * Splits a file at its headings.
 *
 * @param grid - The file's lines.
 * @param headerLine - The line the headings are on.
 * @returns The headings and the lines after them.
 */
export function splitAtHeader(
  grid: readonly CsvRow[],
  headerLine: number,
): { readonly headings: readonly string[]; readonly rows: readonly CsvRow[] } {
  const index = grid.findIndex((row) => row.lineNumber === headerLine);
  if (index === -1) return { headings: [], rows: [] };
  return {
    headings: grid[index]?.values.map((name) => name.trim()) ?? [],
    rows: grid.slice(index + 1),
  };
}

/** The trimmed cell at a column, or `''` when the column or cell is missing. */
function cellAt(row: CsvRow, column: number | undefined): string {
  return column === undefined ? '' : (row.values[column] ?? '').trim();
}

/** Reads a Cr/Dr marker, alone in its cell or after an amount. */
function markerIn(text: string): 'cr' | 'dr' | null {
  const match = /(?:^|[\d\s)])(cr|dr|credit|debit|c|d)\.?$/i.exec(text);
  return match === null ? null : match[1]?.toLowerCase().startsWith('c') ? 'cr' : 'dr';
}

/** Reads an amount that may be blank, or a dash standing for blank. */
function optionalAmount(text: string): Minor | null {
  return text.length === 0 || /^[-–—]+$/.test(text) ? null : parseMinor(text);
}

/** The same, for judging a whole column: an unreadable cell is no evidence. */
function amountOrNull(text: string): Minor | null {
  try {
    return optionalAmount(text);
  } catch {
    return null;
  }
}

/** Reports whether a line belongs to Razorpay's list but is not a payment made. */
function notAPayment(row: CsvRow, columns: FileLayout['columns']): string | null {
  if (/^settlements?$/i.test(cellAt(row, columns.rowType))) {
    return 'a payout total, already counted in the payments above';
  }
  if (/^(0(\.0+)?|false|no)$/i.test(cellAt(row, columns.settled))) return 'not settled yet';
  return null;
}

/**
 * Decides whether GST on the fee is a separate deduction in this file.
 *
 * Razorpay's two reports differ. One heads the column "fee (exclusive tax)"; in
 * the other, going by the API's own example, the fee already includes the tax.
 * The rows settle it: whichever reading makes sale amount less fees equal the
 * amount paid on more of them is right. A tie falls back to the heading.
 */
function feeTaxIsSeparate(
  rows: readonly CsvRow[],
  headings: readonly string[],
  columns: FileLayout['columns'],
): boolean {
  let separate = 0;
  let included = 0;
  for (const row of rows) {
    const read = (role: ColumnRole): Minor =>
      amountOrNull(cellAt(row, columns[role])) ?? ZERO_MINOR;
    const [fee, tax, out] = [read('fee'), read('feeTax'), read('moneyOut')];
    if (tax === 0n) continue;
    const sale = out > 0n ? toMinor(-read('gross')) : read('gross');
    const net =
      columns.amount === undefined ? subMinor(read('moneyIn'), out) : read('amount');
    if (subMinor(sale, fee) === net) included += 1;
    if (subMinor(subMinor(sale, fee), tax) === net) separate += 1;
  }
  if (separate !== included) return separate > included;
  const isRazorpay = columns.rowType !== undefined;
  return !isRazorpay || /exclu/i.test(headings[columns.fee ?? -1] ?? '');
}

/**
 * Proposes a layout for a file.
 *
 * A proposal, never a decision: the person sees it filled in and can change any
 * of it. Roles the headings do not make clear are left empty.
 *
 * @param grid - The file's lines.
 * @param domain - Which domain the dataset belongs to.
 * @param side - Which side the file is for. A `Debit` column means money in on
 *   the books side and money out on a statement.
 * @param headerLine - The heading line, when a person has corrected it.
 * @returns The proposed layout.
 */
export function suggestLayout(
  grid: readonly CsvRow[],
  domain: Domain,
  side: RecordSide,
  headerLine: number = findHeaderLine(grid),
): FileLayout {
  const { headings, rows } = splitAtHeader(grid, headerLine);
  const keys = headings.map(headingKey);
  const taken = new Set<number>();

  /** The first untaken column matching the strongest pattern. */
  const find = (patterns: Patterns): number | undefined => {
    for (const pattern of patterns) {
      const index = keys.findIndex((key, position) => !taken.has(position) && pattern.test(key));
      if (index !== -1) return index;
    }
    return undefined;
  };
  const columns: Partial<Record<ColumnRole, number>> = {};
  const claim = (role: ColumnRole, patterns: Patterns): void => {
    const index = find(patterns);
    if (index === undefined) return;
    taken.add(index);
    columns[role] = index;
  };

  claim('date', DATE);

  const moneyInWord = side === 'ledger' ? 'dr' : 'cr';
  claim('moneyIn', [...DEPOSIT, ...(moneyInWord === 'dr' ? DEBIT : CREDIT)]);
  claim('moneyOut', [...WITHDRAWAL, ...(moneyInWord === 'dr' ? CREDIT : DEBIT)]);
  const amountStyle =
    columns.moneyIn !== undefined && columns.moneyOut !== undefined ? 'split' : 'single';
  if (amountStyle === 'single') {
    for (const role of ['moneyIn', 'moneyOut'] as const) {
      const index = columns[role];
      if (index !== undefined) taken.delete(index);
      delete columns[role];
    }
  }

  if (amountStyle === 'single') claim('amount', NET);
  if (domain === 'settlement') {
    claim('gross', GROSS);
    // With paid-in and taken-out columns, a plain "amount" is the sale itself.
    if (columns.gross === undefined && amountStyle === 'split') claim('gross', [/^amount$/]);
    claim('fee', FEE);
    if (columns.fee !== undefined) claim('feeTax', FEE_TAX);
    claim('refunds', REFUNDS);
    claim('chargebacks', CHARGEBACKS);
    if (keys.includes('settlementid')) {
      claim('rowType', [/^type$/, /^transactionentity$/]);
      claim('settled', [/^settled$/]);
    }
  } else {
    claim('balance', BALANCE);
  }

  if (amountStyle === 'single') {
    if (columns.amount === undefined) claim('amount', ANY_AMOUNT);
    // Books often list one figure, the order total. It is then what to compare.
    if (columns.amount === undefined && columns.gross !== undefined) {
      columns.amount = columns.gross;
      delete columns.gross;
    }
    const marker = headings.findIndex((_, index) => {
      if (taken.has(index)) return false;
      const cells = rows.map((row) => cellAt(row, index)).filter((cell) => cell.length > 0);
      return cells.length > 0 && cells.every((cell) => /^(cr|dr|credit|debit|c|d)\.?$/i.test(cell));
    });
    if (marker !== -1) {
      taken.add(marker);
      columns.marker = marker;
    }
  }

  if (columns.feeTax !== undefined && !feeTaxIsSeparate(rows, headings, columns)) {
    delete columns.feeTax;
  }

  const references: number[] = [];
  while (references.length < MAX_REFERENCE_COLUMNS) {
    const index = find(REFERENCE[domain]);
    if (index === undefined) break;
    taken.add(index);
    references.push(index);
  }
  claim('narration', NARRATION);

  const layout: FileLayout = {
    headerLine,
    references,
    columns,
    amountStyle,
    moneyInWord,
    compare: 'net',
    dateOrder: null,
    unswapDates: false,
  };
  return withProvenDates(grid, layout);
}

/** A layout a person confirmed earlier, with the headings it belongs to. */
export interface SavedLayout {
  readonly key: string;
  readonly layout: FileLayout;
}

/**
 * Reuses a confirmed layout for a file with the same headings.
 *
 * The heading line is found again, since the block above it varies by month.
 *
 * @param grid - The file's lines.
 * @param saved - Layouts confirmed earlier for this domain and side.
 * @returns The layout fitted to this file, or `null` if none has its headings.
 */
export function recallLayout(
  grid: readonly CsvRow[],
  saved: readonly SavedLayout[],
): FileLayout | null {
  for (const row of grid.slice(0, HEADER_SEARCH_LINES)) {
    const match = saved.find(({ key }) => key === layoutKey(row.values));
    if (match === undefined) continue;
    return withProvenDates(grid, {
      ...match.layout,
      headerLine: row.lineNumber,
      unswapDates: false,
    });
  }
  return null;
}

/**
 * Examines the date column under a layout.
 *
 * @param grid - The file's lines.
 * @param layout - The layout to check.
 */
export function checkDates(grid: readonly CsvRow[], layout: FileLayout): DateCheck {
  const { rows } = splitAtHeader(grid, layout.headerLine);
  const cells = rows
    .filter((row) => notAPayment(row, layout.columns) === null)
    .map((row) => cellAt(row, layout.columns.date))
    .filter((cell) => /\d/.test(cell));
  const swap = detectSwappedDates(cells);
  const order = detectDateOrder(cells);
  const examples =
    swap === 'clean'
      ? cells.filter((cell) => !/^\d{4}-/.test(cell))
      : cells.filter((cell) => /^\d{4}-/.test(cell)).map((cell) => cell.slice(0, 10));
  return { order, swap, examples: [...new Set(examples)].slice(0, 3) };
}

/**
 * Sets the date order the file proves, over whatever the layout said.
 *
 * The file wins over a remembered choice: last month's answer is a guess about
 * this month's file, and a day above 12 is not.
 *
 * @param grid - The file's lines.
 * @param layout - The layout to adjust.
 * @returns The layout, with a proven order filled in.
 */
export function withProvenDates(grid: readonly CsvRow[], layout: FileLayout): FileLayout {
  const { order } = checkDates(grid, layout);
  return order === 'day-first' || order === 'month-first' ? { ...layout, dateOrder: order } : layout;
}

/**
 * Lists what a person still has to choose before a file can be read.
 *
 * @param layout - The layout so far.
 * @param dates - What {@link checkDates} found under it.
 * @returns One plain sentence for each missing answer; empty when ready.
 */
export function missingChoices(layout: FileLayout, dates: DateCheck): readonly string[] {
  const { columns } = layout;
  const missing: string[] = [];
  if (columns.date === undefined) missing.push('Choose the date column.');
  if (layout.amountStyle === 'split') {
    if (columns.moneyIn === undefined) missing.push('Choose the money-in column.');
    if (columns.moneyOut === undefined) missing.push('Choose the money-out column.');
  } else if (columns.amount === undefined) {
    missing.push('Choose the amount column.');
  }
  if (layout.compare === 'gross' && columns.gross === undefined) {
    missing.push('Choose the sale amount column, or compare the amount paid.');
  }
  if (dates.order === 'conflict') {
    missing.push('Some dates have the day first and others the month first. Fix the file.');
  } else if (dates.order === 'unproven' && layout.dateOrder === null) {
    missing.push('Say whether dates have the day or the month first.');
  }
  if (dates.swap === 'mixed') {
    missing.push(
      'Some dates are real Excel dates and others are text, so some may be wrong. ' +
        'Download the file again and upload it without opening it in Excel.',
    );
  } else if (dates.swap === 'swapped' && !layout.unswapDates) {
    missing.push('Excel swapped the day and month in some dates. Choose to put them back.');
  }
  return missing;
}

/** Reads one row's signed amount: positive is money in. */
function amountOf(row: CsvRow, layout: FileLayout, outIsNegative: boolean): Minor | null {
  const { columns } = layout;
  if (layout.amountStyle === 'split') {
    const moneyIn = optionalAmount(cellAt(row, columns.moneyIn)) ?? ZERO_MINOR;
    const stated = optionalAmount(cellAt(row, columns.moneyOut)) ?? ZERO_MINOR;
    const moneyOut = outIsNegative ? absMinor(stated) : stated;
    if (moneyIn === 0n && moneyOut === 0n) return null;
    if (moneyIn !== 0n && moneyOut !== 0n) {
      throw new Error('row has both money in and money out; a line is one or the other');
    }
    return subMinor(moneyIn, moneyOut);
  }

  const text = cellAt(row, columns.amount);
  const marker = markerIn(cellAt(row, columns.marker)) ?? (/\d/.test(text) ? markerIn(text) : null);
  const amount = optionalAmount(text.replace(/\s*(?:cr|dr|credit|debit)\.?$/i, ''));
  if (amount === null || marker === null) return amount;
  // The word carries the direction. A minus beside it repeats the same fact.
  return marker === layout.moneyInWord ? absMinor(amount) : toMinor(-absMinor(amount));
}

/**
 * Converts a file into records using a layout.
 *
 * @param text - Raw file contents.
 * @param domain - Which domain the dataset belongs to.
 * @param side - Which side of the reconciliation this file represents.
 * @param layout - Which column is which.
 * @returns The records, an error for each row that could not be read, and the
 *   lines left out with the reason for each.
 */
export function readWithLayout(
  text: string,
  domain: Domain,
  side: RecordSide,
  layout: FileLayout,
): LayoutResult {
  let grid: readonly CsvRow[];
  try {
    grid = parseGrid(text);
  } catch (error) {
    const lineNumber = error instanceof CsvParseError ? (error.lineNumber ?? 1) : 1;
    const reason = error instanceof Error ? error.message : String(error);
    return { records: [], errors: [{ lineNumber, reason }], skipped: [] };
  }
  return readGridWithLayout(grid, domain, side, layout);
}

/**
 * The same as {@link readWithLayout}, for a file already split into lines.
 *
 * The preview calls this on every change of a column, without splitting again.
 */
export function readGridWithLayout(
  grid: readonly CsvRow[],
  domain: Domain,
  side: RecordSide,
  layout: FileLayout,
): LayoutResult {
  const { headings, rows } = splitAtHeader(grid, layout.headerLine);
  const missing = missingChoices(layout, checkDates(grid, layout));
  if (headings.length === 0 || missing.length > 0) {
    const reasons = headings.length === 0 ? ['the heading line is not in the file'] : missing;
    const errors = reasons.map((reason) => ({ lineNumber: layout.headerLine, reason }));
    return { records: [], errors, skipped: [] };
  }

  const { columns } = layout;
  const skipped: SkippedLine[] = [];
  const errors: RowError[] = [];
  const tableRows: CsvRow[] = [];

  const skip = (row: CsvRow, reason: string): void => {
    const shown = row.values.map((cell) => cell.trim()).filter((cell) => cell.length > 0);
    if (shown.length === 0) return; // A blank row in Excel. Nothing was left out.
    skipped.push({
      lineNumber: row.lineNumber,
      reason,
      text: shown.join(' · ').slice(0, SKIPPED_TEXT_LENGTH),
    });
  };

  for (const row of grid) {
    if (row.lineNumber >= layout.headerLine) break;
    skip(row, 'above the headings');
  }

  // Some exports print withdrawals as negatives in their own column. When every
  // one is, the sign repeats the heading; otherwise a minus is a reversal.
  const stated = rows
    .map((row) => amountOrNull(cellAt(row, columns.moneyOut)))
    .filter((amount) => amount !== null && amount !== 0n);
  const outIsNegative = stated.length > 0 && stated.every((amount) => amount !== null && amount < 0n);

  for (const row of rows) {
    const notPaid = notAPayment(row, columns);
    if (notPaid !== null) {
      skip(row, notPaid);
      continue;
    }
    if (row.values.some((cell) => BALANCE_LINE.test(cell.trim()))) {
      skip(row, 'a balance, not a transaction');
      continue;
    }
    const dateText = cellAt(row, columns.date);
    if (!/\d/.test(dateText)) {
      skip(row, 'no date');
      continue;
    }

    /** Runs one cell's parser, recording a failure against the client's own heading. */
    const attempt = <T>(column: number | undefined, parse: () => T): T | undefined => {
      try {
        return parse();
      } catch (error) {
        errors.push({
          lineNumber: row.lineNumber,
          ...(column === undefined ? {} : { column: headings[column] }),
          reason: error instanceof Error ? error.message : String(error),
        });
        return undefined;
      }
    };

    const errorsBefore = errors.length;
    const amountColumn = layout.amountStyle === 'single' ? columns.amount : undefined;
    const amount = attempt(amountColumn, () => amountOf(row, layout, outIsNegative));
    if (amount === null) {
      skip(row, 'no amount');
      continue;
    }

    const date = attempt(columns.date, () => {
      const parsed = parseDate(dateText, layout.dateOrder);
      if (parsed === null) throw new Error(`"${dateText}" is not a date this can read`);
      // Only converted cells are year-first, and only those were swapped.
      return layout.unswapDates && /^\d{4}-/.test(dateText) ? swapDayAndMonth(parsed) : parsed;
    });

    const referenceColumn = layout.references.find((column) => cellAt(row, column).length > 0);
    const reference = attempt(referenceColumn, () => {
      const value = cellAt(row, referenceColumn);
      if (SHORTENED_REFERENCE.test(value)) {
        throw new Error(
          `Excel shortened this reference to "${value}" and the missing digits cannot be ` +
            `recovered. Download the file again and upload it without opening it in Excel`,
        );
      }
      return value;
    });

    /** An optional figure, as canonical text. Blank stays blank: not stated. */
    const figure = (role: ColumnRole): Minor | null =>
      attempt(columns[role], () => optionalAmount(cellAt(row, columns[role]))) ?? null;
    const text = (value: Minor | null): string => (value === null ? '' : toDecimalString(value));

    let values: readonly string[];
    if (domain === 'bank') {
      const signed = amount ?? ZERO_MINOR;
      const balance = cellAt(row, columns.balance);
      values = [
        reference ?? '',
        date ?? '',
        signed < 0n ? toDecimalString(absMinor(signed)) : '',
        signed < 0n ? '' : toDecimalString(signed),
        // Display only, and often suffixed Cr/Dr: never worth refusing a file over.
        text(amountOrNull(balance.replace(/\s*(?:cr|dr)\.?$/i, ''))),
        cellAt(row, columns.narration),
      ];
    } else {
      const net = amount ?? ZERO_MINOR;
      const listed = figure('gross');
      // Beside paid-in and taken-out columns a sale amount has no sign of its
      // own: Razorpay lists a 400 refund as amount 400, debit 400.
      const gross =
        listed !== null && layout.amountStyle === 'split' && net < 0n ? toMinor(-absMinor(listed)) : listed;
      if (layout.compare === 'gross' && gross === null && errors.length === errorsBefore) {
        errors.push({
          lineNumber: row.lineNumber,
          ...(columns.gross === undefined ? {} : { column: headings[columns.gross] }),
          reason: 'the sale amount is blank, and it is the figure being compared',
        });
      }
      values = [
        reference ?? '',
        date ?? '',
        toDecimalString(net),
        text(gross),
        text(figure('fee')),
        text(figure('feeTax')),
        text(figure('refunds')),
        text(figure('chargebacks')),
        cellAt(row, columns.narration),
        layout.compare === 'gross' ? text(gross) : '',
      ];
    }
    if (errors.length === errorsBefore) tableRows.push({ lineNumber: row.lineNumber, values });
  }

  const header =
    domain === 'bank'
      ? ['reference', 'txn_date', 'debit', 'credit', 'balance', 'narration']
      : [
          'order_ref',
          'txn_date',
          'net',
          'gross',
          'commission',
          'gateway_fee',
          'refunds',
          'chargebacks',
          'description',
          'compared_amount',
        ];
  const table = { header, rows: tableRows };
  const result =
    domain === 'bank'
      ? readBankTable(table, side, { allowBlankReference: true })
      : readSettlementTable(table, side, {
          allowBlankReference: true,
          feeLabels: [
            headings[columns.fee ?? -1] ?? 'Fee',
            headings[columns.feeTax ?? -1] ?? 'Tax on fee',
          ],
        });
  return { records: result.records, errors: [...errors, ...result.errors], skipped };
}

/** Totals shown before loading, so a swapped or wrong column is obvious. */
export interface PreviewTotals {
  readonly inMinor: Minor;
  readonly outMinor: Minor;
  /** Rows that can only ever be suggested, having nothing to match on. */
  readonly withoutReference: number;
}

/**
 * Adds up what a file would load.
 *
 * @param result - The converted file.
 */
export function previewTotals(result: AdapterResult): PreviewTotals {
  const amounts = result.records.map((record) => record.amountMinor);
  return {
    inMinor: sumMinor(amounts.filter((amount) => amount > 0n)),
    outMinor: sumMinor(amounts.filter((amount) => amount < 0n)),
    withoutReference: result.records.filter((record) => record.normalizedRef.length === 0).length,
  };
}

/** Reports whether a value is a usable column position. */
function isColumn(value: unknown): value is number {
  // Excel's own limit on columns, and far past any real export.
  return Number.isInteger(value) && (value as number) >= 0 && (value as number) < 16_384;
}

/**
 * Checks a layout that came from outside: a request, or a saved row.
 *
 * Returns a fresh object with only the known fields, so nothing else in the
 * request can reach the database.
 *
 * @param value - The untrusted value.
 * @returns The layout, or `null` if it is not one.
 */
export function readLayout(value: unknown): FileLayout | null {
  if (value === null || typeof value !== 'object') return null;
  const raw = value as Record<keyof FileLayout, unknown>;
  const { headerLine, references, dateOrder } = raw;

  if (!Number.isInteger(headerLine) || (headerLine as number) < 1) return null;
  if (!Array.isArray(references) || references.length > MAX_REFERENCE_COLUMNS) return null;
  if (!references.every(isColumn)) return null;
  if (raw.amountStyle !== 'split' && raw.amountStyle !== 'single') return null;
  if (raw.moneyInWord !== 'cr' && raw.moneyInWord !== 'dr') return null;
  if (raw.compare !== 'net' && raw.compare !== 'gross') return null;
  if (dateOrder !== null && dateOrder !== 'day-first' && dateOrder !== 'month-first') return null;
  if (typeof raw.unswapDates !== 'boolean') return null;
  if (raw.columns === null || typeof raw.columns !== 'object') return null;

  const columns: Partial<Record<ColumnRole, number>> = {};
  for (const role of COLUMN_ROLES) {
    const column = (raw.columns as Partial<Record<ColumnRole, unknown>>)[role];
    if (column === undefined) continue;
    if (!isColumn(column)) return null;
    columns[role] = column;
  }
  return {
    headerLine: headerLine as number,
    references: references as number[],
    columns,
    amountStyle: raw.amountStyle,
    moneyInWord: raw.moneyInWord,
    compare: raw.compare,
    dateOrder,
    unswapDates: raw.unswapDates,
  };
}
