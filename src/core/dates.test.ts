/**
 * Tests for reading dates as real exports write them.
 *
 * The rule under test is that a date is never guessed: `03/04/2026` has two
 * readings, and choosing the wrong one moves a payment by months.
 */

import { describe, expect, it } from 'vitest';
import { detectDateOrder, detectSwappedDates, parseDate, swapDayAndMonth } from './dates';

describe('parseDate', () => {
  it('reads every common layout as the same day', () => {
    for (const text of [
      '2026-04-03',
      '2026/4/3',
      '2026-04-03T10:20:30Z',
      '03/04/2026',
      '3-4-26',
      '03.04.2026 10:20:30',
      '03/04/2026, 10:20 AM',
      '3-Apr-2026',
      '03 April 26',
      'Apr 3, 2026',
      '03APR2026',
    ]) {
      expect(parseDate(text, 'day-first'), text).toBe('2026-04-03');
    }
    expect(parseDate('03/04/2026', 'month-first')).toBe('2026-03-04');
  });

  it('refuses a date with two readings when nobody has said which', () => {
    expect(parseDate('03/04/2026', null)).toBeNull();
    expect(parseDate('3-Apr-2026', null)).toBe('2026-04-03');
  });

  it('refuses dates that do not exist, and text that is not a date', () => {
    for (const text of ['30/02/2026', '31/04/2026', '3-Foo-2026', 'Total', '', '44719', '1/2']) {
      expect(parseDate(text, 'day-first'), text).toBeNull();
    }
  });
});

describe('detectDateOrder', () => {
  it('needs one day above 12 to settle the column', () => {
    expect(detectDateOrder(['03/04/2026', '13/04/2026'])).toBe('day-first');
    expect(detectDateOrder(['03/04/2026', '04/13/2026'])).toBe('month-first');
    expect(detectDateOrder(['03/04/2026', '05/06/2026'])).toBe('unproven');
    expect(detectDateOrder(['13/04/2026', '04/13/2026'])).toBe('conflict');
    expect(detectDateOrder(['2026-04-03', '3-Apr-2026', ''])).toBe('none');
  });
});

describe('detectSwappedDates', () => {
  it('proves the swap in the pattern Razorpay\u2019s own sample shows', () => {
    expect(detectSwappedDates(['2022-12-07 15:29:57', '14/07/2022 13:37:15'])).toBe('swapped');
    expect(swapDayAndMonth('2022-12-07')).toBe('2022-07-12');
  });

  it('does not claim a swap it cannot prove', () => {
    // 05/07 could have been converted and was not, so something else happened.
    expect(detectSwappedDates(['2022-12-07', '14/07/2022', '05/07/2022'])).toBe('mixed');
    // A 20th month does not exist, so this date was never swapped.
    expect(detectSwappedDates(['2022-07-20', '14/07/2022'])).toBe('mixed');
    expect(detectSwappedDates(['2022-07-12', '2022-07-20'])).toBe('clean');
    expect(detectSwappedDates(['14/07/2022', '05/07/2022'])).toBe('clean');
  });
});
