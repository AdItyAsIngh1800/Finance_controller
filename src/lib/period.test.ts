/**
 * Month arithmetic and the out-of-month message.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';
import {
  outsidePeriodMessage,
  parsePeriod,
  periodChoices,
  periodLabel,
  periodParam,
  shiftPeriod,
} from './period';

describe('periods', () => {
  it('reads a month and refuses anything else', () => {
    expect(parsePeriod('2026-08')).toBe('2026-08-01');
    for (const bad of ['2026-13', '2026-00', '2026-8', '2026-08-01', '1999-01', '', null, ['2026-08']]) {
      expect(parsePeriod(bad)).toBeNull();
    }
    expect(parsePeriod(periodParam('2026-08-01'))).toBe('2026-08-01');
    expect(periodLabel('2026-08-01')).toBe('August 2026');
  });

  it('moves across a year end in both directions', () => {
    expect(shiftPeriod('2026-12-01', 1)).toBe('2027-01-01');
    expect(shiftPeriod('2026-01-01', -1)).toBe('2025-12-01');
    expect(shiftPeriod('2026-01-01', -13)).toBe('2024-12-01');
  });

  it('offers next month back three years, and any older month in use', () => {
    const choices = periodChoices('2026-12-17', ['2019-04-01', '2026-11-01']);
    expect(choices[0]).toBe('2027-01-01');
    expect(choices).toContain('2023-12-01');
    expect(choices.at(-1)).toBe('2019-04-01');
    expect(new Set(choices).size).toBe(choices.length);
  });
});

describe('outsidePeriodMessage', () => {
  it('says nothing when every row fits, or there is no month', () => {
    expect(outsidePeriodMessage(['2026-08-01', '2026-08-31'], '2026-08-01')).toBeNull();
    expect(outsidePeriodMessage(['2026-07-31'], null)).toBeNull();
  });

  it('counts rows either side of the month', () => {
    expect(outsidePeriodMessage(['2026-07-31', '2026-08-01'], '2026-08-01')).toBe(
      '1 row is dated outside August 2026. It is still included.',
    );
  });

  it('questions the file when no row fits', () => {
    expect(outsidePeriodMessage(['2025-08-04'], '2026-08-01')).toMatch(/^No row is dated in August 2026/);
  });
});
