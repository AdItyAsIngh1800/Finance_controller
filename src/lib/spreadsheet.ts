/**
 * Turns an Excel file into CSV, in the browser.
 *
 * The server never opens a spreadsheet: it receives the CSV made here and
 * checks it like any other upload. A malformed workbook can therefore only
 * trouble the tab of the person who chose it.
 *
 * @see docs/TECH_STACK.md — why `read-excel-file`
 * @module
 */

import type { CellValue, Row } from 'read-excel-file/browser';

/** One sheet, as CSV. */
export interface SheetText {
  readonly name: string;
  readonly text: string;
}

/**
 * Writes a number the way Excel shows it.
 *
 * Excel keeps 15 significant digits but stores the nearest binary fraction, so
 * a cell showing 0.99 can hold `0.98999999999999999`. Rounding to those 15
 * digits recovers what was typed; it never rounds money, whose later digits are
 * refused when the amount is parsed.
 *
 * A longer whole number has already lost its last digits. It is written as
 * `1.2E+16`, which the reference check refuses, rather than as a plausible
 * number ending in zeros.
 *
 * @param raw - The number as stored in the workbook.
 * @returns The number as text.
 */
export function numberText(raw: string): string {
  const value = Number(raw);
  if (!Number.isFinite(value)) return raw;
  if (Math.abs(value) >= 1e15) return value.toExponential().replace('e', 'E');
  return String(Number(value.toPrecision(15)));
}

/** Writes one cell as text. Dates become year-first, which has one reading. */
function cellText(cell: CellValue<string> | null): string {
  if (cell === null) return '';
  if (cell instanceof Date) return cell.toISOString().slice(0, 19).replace('T', ' ');
  return String(cell);
}

/**
 * Writes rows of cells as CSV, one line per row.
 *
 * Blank rows are kept and line breaks inside a cell become spaces, so line 12
 * of the CSV is row 12 in Excel and an error message points at the right row.
 *
 * @param rows - The sheet's rows.
 * @returns CSV text.
 */
export function rowsToCsv(rows: readonly Row<string>[]): string {
  return rows
    .map((row) =>
      row
        .map((cell) => cellText(cell).replace(/\s*[\r\n]+\s*/g, ' '))
        .map((text) => (/[",;\t]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text))
        .join(','),
    )
    .join('\n');
}

/**
 * Reports whether a file is a spreadsheet rather than text.
 *
 * Judged by name: browsers report `application/vnd.ms-excel` for plain CSV too.
 */
export function isSpreadsheet(fileName: string): boolean {
  return /\.xls[xmb]?$/i.test(fileName);
}

/**
 * Reads every sheet that has something in it.
 *
 * @param file - The chosen `.xlsx` file.
 * @returns The sheets as CSV, in workbook order.
 * @throws {Error} With a message fit to show, if the file cannot be used.
 */
export async function readSpreadsheet(file: File): Promise<readonly SheetText[]> {
  // Some bank portals give tab-separated text an .xls name, which Excel opens
  // without complaint. Real workbooks start with a zip or an OLE signature.
  const [first, second] = new Uint8Array(await file.slice(0, 2).arrayBuffer());
  const isWorkbook = (first === 0x50 && second === 0x4b) || (first === 0xd0 && second === 0xcf);
  if (!isWorkbook) {
    const text = await file.text();
    // Others save a web page under that name. It has no columns to split.
    if (!/^\s*</.test(text)) return [{ name: file.name, text }];
  }

  // Loaded on demand, so people who upload CSV never download the Excel reader.
  const { default: readXlsxFile } = await import('read-excel-file/browser');
  let sheets;
  try {
    sheets = await readXlsxFile<string>(file, { parseNumber: numberText });
  } catch (error) {
    // Matched by field, as the library advises: `instanceof` is unreliable
    // once a bundler has loaded it.
    const code = (error as { code?: unknown } | null)?.code;
    throw new Error(
      code === 'XLS_FILE_NOT_SUPPORTED'
        ? 'This is an older .xls file. Open it in Excel, save it as .xlsx, and upload that.'
        : 'This Excel file could not be read. Save it again as .xlsx, or as CSV.',
    );
  }
  const filled = sheets
    .map(({ sheet, data }) => ({ name: sheet, text: rowsToCsv(data) }))
    .filter(({ text }) => /[^,\s]/.test(text));
  if (filled.length === 0) throw new Error('This Excel file is empty.');
  return filled;
}
