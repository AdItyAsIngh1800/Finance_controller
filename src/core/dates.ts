/**
 * Calendar-date helpers for the reconciliation core.
 *
 * Dates in this system are calendar facts, not instants: a settlement dated
 * 2026-08-14 happened on that day regardless of the reader's timezone. All
 * arithmetic here is performed in UTC and returns `YYYY-MM-DD` strings, so a
 * process running in IST can never shift a date across midnight and manufacture
 * a `TIMING_DIFFERENCE` that does not exist.
 *
 * @see docs/DATA_MODEL.md §1 — why dates are `date`, not `timestamptz`
 * @module
 */

import type { IsoDate } from './types';

/** Milliseconds in one day. Exact — UTC has no daylight-saving transitions. */
const MS_PER_DAY = 86_400_000;

/**
 * Thrown when a string is not a valid `YYYY-MM-DD` calendar date.
 */
export class DateParseError extends Error {
  /** The raw input that could not be parsed. */
  public readonly input: string;

  constructor(input: string, reason: string) {
    super(`Cannot parse "${input}" as a calendar date: ${reason}`);
    this.name = 'DateParseError';
    this.input = input;
  }
}

/**
 * Reports whether a value is a well-formed `YYYY-MM-DD` calendar date.
 *
 * Rejects structurally valid but non-existent dates such as `2026-02-30`,
 * which `Date` would silently roll forward into March.
 *
 * @param value - An unknown value.
 * @returns `true` if the value is a real calendar date in ISO form.
 */
export function isIsoDate(value: unknown): value is IsoDate {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const timestamp = Date.parse(`${value}T00:00:00Z`);
  if (Number.isNaN(timestamp)) return false;
  // Round-trip guard: Date rolls 2026-02-30 forward to 2026-03-02 rather than
  // failing, so compare the normalised output against the input.
  return new Date(timestamp).toISOString().slice(0, 10) === value;
}

/**
 * Converts an ISO date to a UTC epoch timestamp.
 *
 * @param date - A `YYYY-MM-DD` calendar date.
 * @returns Milliseconds since the epoch at UTC midnight on that date.
 * @throws {DateParseError} If the input is not a real calendar date.
 */
function toTimestamp(date: IsoDate): number {
  if (!isIsoDate(date)) {
    throw new DateParseError(String(date), 'expected YYYY-MM-DD');
  }
  return Date.parse(`${date}T00:00:00Z`);
}

/**
 * Returns the calendar date `days` after the given date.
 *
 * @param date - The starting `YYYY-MM-DD` date.
 * @param days - Whole days to add; negative values move backwards.
 * @returns The resulting `YYYY-MM-DD` date.
 * @throws {DateParseError} If `date` is invalid.
 * @throws {RangeError} If `days` is not an integer.
 *
 * @example
 * addDays('2026-08-14', 3);  // '2026-08-17'
 * addDays('2026-03-01', -1); // '2026-02-28'
 */
export function addDays(date: IsoDate, days: number): IsoDate {
  if (!Number.isInteger(days)) {
    throw new RangeError(`days must be an integer, got ${days}`);
  }
  const shifted = new Date(toTimestamp(date) + days * MS_PER_DAY);
  return shifted.toISOString().slice(0, 10);
}

/**
 * Returns the signed number of days from `from` to `to`.
 *
 * Positive when `to` is later. Used to compute the `dayDelta` carried on every
 * match, and to test date windows during reconciliation.
 *
 * @param from - The earlier (or reference) date.
 * @param to - The date being compared.
 * @returns Whole days between the two dates; `0` when they are the same day.
 * @throws {DateParseError} If either input is invalid.
 *
 * @example
 * daysBetween('2026-08-14', '2026-08-16'); //  2
 * daysBetween('2026-08-16', '2026-08-14'); // -2
 */
export function daysBetween(from: IsoDate, to: IsoDate): number {
  // Both operands are UTC midnight, so the difference is always a whole
  // multiple of MS_PER_DAY and this division is exact.
  return (toTimestamp(to) - toTimestamp(from)) / MS_PER_DAY;
}

/** Whether a numeric date puts the day or the month first. */
export type DateOrder = 'day-first' | 'month-first';

/** Month names as exports print them, by their first three letters. */
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** Drops a time of day: these are calendar dates, and the time is not used. */
function withoutTime(raw: string): string {
  return raw.trim().replace(/(?:T|,?\s+)\d{1,2}:\d{2}.*$/, '').trim();
}

/**
 * Splits a date like `03/04/2026`, whose order the text alone does not settle.
 *
 * @returns The two leading numbers and the year, or `null` for any other form.
 */
function numericParts(raw: string): readonly [number, number, string] | null {
  const match = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4}|\d{2})$/.exec(withoutTime(raw));
  if (match === null) return null;
  return [Number(match[1]), Number(match[2]), match[3] ?? ''];
}

/**
 * Reads a date as exports write it.
 *
 * Accepts year-first (`2026-04-03`), day- or month-first numbers (`03/04/26`),
 * and month names (`3-Apr-2026`, `Apr 3, 2026`), each with an optional time.
 * A two-digit year is taken as 20xx.
 *
 * @param raw - The cell as it appears in the file.
 * @param order - How to read `03/04/2026`. `null` when nobody has said, in which
 *   case such a date is refused rather than guessed.
 * @returns The calendar date, or `null` if it is not one.
 *
 * @example
 * parseDate('03/04/26', 'day-first'); // '2026-04-03'
 * parseDate('03/04/26', null);        // null
 */
export function parseDate(raw: string, order: DateOrder | null): IsoDate | null {
  const text = withoutTime(raw);

  const build = (year: string, month: number, day: number): IsoDate | null => {
    const full = year.length === 2 ? `20${year}` : year;
    const iso = `${full}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    return isIsoDate(iso) ? iso : null;
  };

  const yearFirst = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(text);
  if (yearFirst !== null) {
    return build(yearFirst[1] ?? '', Number(yearFirst[2]), Number(yearFirst[3]));
  }

  const numeric = numericParts(raw);
  if (numeric !== null) {
    if (order === null) return null;
    const [first, second, year] = numeric;
    return order === 'day-first' ? build(year, second, first) : build(year, first, second);
  }

  const named =
    /^(\d{1,2})[-/.\s]*([a-z]{3,9})\.?[-/.,\s]*(\d{4}|\d{2})$/i.exec(text) ??
    /^([a-z]{3,9})\.?[-/.\s]*(\d{1,2})[-/.,\s]+(\d{4}|\d{2})$/i.exec(text);
  if (named === null) return null;
  const [, a = '', b = '', year = ''] = named;
  const [name, day] = /^\d/.test(a) ? [b, a] : [a, b];
  const month = MONTHS.indexOf(name.slice(0, 3).toLowerCase()) + 1;
  return month === 0 ? null : build(year, month, Number(day));
}

/**
 * Works out from the dates themselves whether the day or the month comes first.
 *
 * A number above 12 can only be a day, so one such date settles the column.
 *
 * @param values - Every date cell in the column.
 * @returns The proven order; `'none'` if no date depends on it; `'unproven'` if
 *   the file cannot say; `'conflict'` if some dates prove each.
 */
export function detectDateOrder(
  values: readonly string[],
): DateOrder | 'none' | 'unproven' | 'conflict' {
  const parts = values.map(numericParts).filter((item) => item !== null);
  if (parts.length === 0) return 'none';
  const dayFirst = parts.some(([first]) => first > 12);
  const monthFirst = parts.some(([, second]) => second > 12);
  if (dayFirst && monthFirst) return 'conflict';
  return dayFirst ? 'day-first' : monthFirst ? 'month-first' : 'unproven';
}

/**
 * Detects dates whose day and month a spreadsheet swapped, and nothing else.
 *
 * Opening `12/07/2022` (12 July) in a month-first Excel turns it into a real
 * date of 7 December, while `14/07/2022` stays text because there is no month
 * 14. The result is a column that is part dates, part text. The swap is proven
 * only when the split is exact: every remaining text date is one Excel could
 * not have converted, and every converted date could have been swapped.
 *
 * Razorpay's own published sample report has this damage.
 *
 * @param values - Every date cell in the column, real dates written year-first.
 * @returns `'clean'` when the column is all one kind, `'swapped'` when the swap
 *   is proven, `'mixed'` when both kinds are present and it is not.
 */
export function detectSwappedDates(values: readonly string[]): 'clean' | 'swapped' | 'mixed' {
  const converted = values.filter((value) => /^\d{4}-\d{2}-\d{2}/.test(value.trim()));
  const text = values.map(numericParts).filter((item) => item !== null);
  if (converted.length === 0 || text.length === 0) return 'clean';

  const swappable = converted.every((value) => Number(value.trim().slice(8, 10)) <= 12);
  const unconvertible =
    text.every(([first]) => first > 12) || text.every(([, second]) => second > 12);
  return swappable && unconvertible ? 'swapped' : 'mixed';
}

/**
 * Swaps the day and month of a date back.
 *
 * @param date - A date whose day is 12 or lower.
 * @returns The corrected date.
 */
export function swapDayAndMonth(date: IsoDate): IsoDate {
  const [year, month, day] = date.split('-');
  return `${year}-${day}-${month}`;
}
