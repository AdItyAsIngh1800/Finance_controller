/**
 * Tests for turning Excel cells into CSV text.
 *
 * Opening real workbooks is the library's job. What is checked here is what
 * this project adds: exact amounts, readable dates and row numbers that agree
 * with Excel's.
 */

import { describe, expect, it } from 'vitest';
import { parseGrid } from '@/core/adapters/csv';
import { isSpreadsheet, numberText, readSpreadsheet, rowsToCsv } from './spreadsheet';

describe('numberText', () => {
  it('writes what Excel shows, not the binary fraction it stores', () => {
    expect(numberText('0.98999999999999999')).toBe('0.99');
    expect(numberText('0.30000000000000004')).toBe('0.3');
    expect(numberText('1234567.89')).toBe('1234567.89');
    expect(numberText('2.19510147152E11')).toBe('219510147152');
  });

  it('does not hide a real fraction of a paisa', () => {
    expect(numberText('1250.505')).toBe('1250.505');
  });

  it('shows that a long number has lost its last digits', () => {
    expect(numberText('1.23456789012345E+17')).toBe('1.23456789012345E+17');
  });
});

describe('rowsToCsv', () => {
  it('keeps row numbers, quotes separators and writes dates year-first', () => {
    const csv = rowsToCsv([
      [],
      ['Date', 'Ref', 'Paid'],
      [null, null, null],
      [new Date(Date.UTC(2026, 7, 13, 9, 5)), 'say "hi", twice\nplease', '10'],
    ]);
    const rows = parseGrid(csv);
    expect(rows.at(-1)).toEqual({
      lineNumber: 4,
      values: ['2026-08-13 09:05:00', 'say "hi", twice please', '10'],
    });
  });
});

describe('readSpreadsheet', () => {
  it('reads text that a bank named .xls', async () => {
    const text = 'Txn Date\tRef No\tDebit\n1 Aug 2026\tA\t5.00\n';
    expect(await readSpreadsheet(new File([text], 'a.xls'))).toEqual([{ name: 'a.xls', text }]);
  });

  it('explains what to do with files it cannot read', async () => {
    const old = new File([new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), '\0'.repeat(600)], 'a.xls');
    await expect(readSpreadsheet(old)).rejects.toThrow('older .xls');
    await expect(readSpreadsheet(new File(['<html></html>'], 'a.xls'))).rejects.toThrow('could not be read');
  });
});

describe('isSpreadsheet', () => {
  it('goes by name, because browsers label CSV as Excel', () => {
    expect(['a.xlsx', 'A.XLS'].every(isSpreadsheet)).toBe(true);
    expect(['a.csv', 'xlsx.txt'].some(isSpreadsheet)).toBe(false);
  });
});
