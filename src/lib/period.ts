/**
 * Calendar months, as datasets are filed under them.
 *
 * A period is stored as the first day of its month (`2026-08-01`) and written in
 * a URL without the day (`2026-08`). Everything here works on the text or in
 * UTC, so a server in another timezone cannot move a month.
 *
 * @see docs/DATA_MODEL.md §4.1
 * @module
 */

import type { IsoDate } from '@/core/types';

/** Full month names, January first. Fixed, so the server and browser agree. */
const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
] as const;

/** How far back the month lists reach. */
const MONTHS_BACK = 36;

/**
 * Reads a month from a URL or form.
 *
 * @param value - Untrusted input, such as `2026-08`.
 * @returns The first day of the month, or `null` if it is not one.
 *
 * @example
 * parsePeriod('2026-08'); // '2026-08-01'
 * parsePeriod('2026-13'); // null
 */
export function parsePeriod(value: unknown): IsoDate | null {
  if (typeof value !== 'string' || !/^20\d{2}-(0[1-9]|1[0-2])$/.test(value)) return null;
  return `${value}-01`;
}

/** The form {@link parsePeriod} reads: `2026-08`. */
export function periodParam(period: IsoDate): string {
  return period.slice(0, 7);
}

/** A month as a person reads it: `August 2026`. */
export function periodLabel(period: IsoDate): string {
  return `${MONTH_NAMES[Number(period.slice(5, 7)) - 1] ?? ''} ${period.slice(0, 4)}`;
}

/**
 * Moves a number of months forward or back.
 *
 * @example
 * shiftPeriod('2026-12-01', 1); // '2027-01-01'
 */
export function shiftPeriod(period: IsoDate, months: number): IsoDate {
  const index = Number(period.slice(0, 4)) * 12 + Number(period.slice(5, 7)) - 1 + months;
  return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, '0')}-01`;
}

/**
 * The months to offer in a list, newest first.
 *
 * Runs from next month back three years, plus any month already in use, so a
 * list can never be missing the month it is showing.
 *
 * @param today - Today's date.
 * @param inUse - Months that must be present.
 */
export function periodChoices(today: IsoDate, inUse: readonly IsoDate[]): readonly IsoDate[] {
  const current = `${today.slice(0, 7)}-01`;
  const range = Array.from({ length: MONTHS_BACK + 2 }, (_, back) => shiftPeriod(current, 1 - back));
  return [...new Set([...range, ...inUse])].sort().reverse();
}

/**
 * Says how many of a file's rows fall outside its month.
 *
 * Said, never refused: a payment that crosses the month-end is real, and leaving
 * it out would make its other half look unmatched.
 *
 * @param dates - The date of every row.
 * @param period - The dataset's month, or `null` if it has none.
 * @returns A sentence to show, or `null` when there is nothing to say.
 */
export function outsidePeriodMessage(
  dates: readonly IsoDate[],
  period: IsoDate | null,
): string | null {
  if (period === null) return null;
  const outside = dates.filter((date) => !date.startsWith(period.slice(0, 7))).length;
  if (outside === 0) return null;
  const month = periodLabel(period);
  if (outside === dates.length) {
    return `No row is dated in ${month}. Check that this is the right file and the right month.`;
  }
  return outside === 1
    ? `1 row is dated outside ${month}. It is still included.`
    : `${outside.toLocaleString('en-IN')} rows are dated outside ${month}. They are still included.`;
}

/**
 * Today's date in India, where the books are kept.
 *
 * The server runs in UTC, which is still in the previous month for the first
 * five and a half hours of the 1st.
 */
export function todayInIndia(): IsoDate {
  // The Canadian format is the one that writes YYYY-MM-DD.
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}
