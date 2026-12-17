/**
 * Writes test files the way other software writes them.
 *
 * Nothing here comes from the app's own parsers or CSV writer. Data written and
 * read by the same code agrees with itself even when both are wrong, so every
 * format is built from scratch and only the app's reading side is under test.
 *
 * @see scripts/testdata/README.md
 * @module
 */

import { crc32, deflateRawSync } from 'node:zlib';

/** How a file writes amounts. All take paise and none uses a float. */
export type MoneyStyle =
  | 'plain' // 125000.50
  | 'indian' // 1,25,000.50
  | 'western' // 125,000.50
  | 'rupee' // ₹1,25,000.50
  | 'rs' // Rs. 1,25,000.50
  | 'no-paise'; // 125000 when there are none, 125000.5 for fifty

/** Writes a non-negative number of paise. The caller decides where a sign goes. */
export function money(paise: bigint, style: MoneyStyle = 'plain'): string {
  if (paise < 0n) throw new RangeError('money() writes magnitudes; place the sign yourself');
  const rupees = (paise / 100n).toString();
  const rest = (paise % 100n).toString().padStart(2, '0');
  switch (style) {
    case 'plain':
      return `${rupees}.${rest}`;
    case 'no-paise':
      return rest === '00' ? rupees : `${rupees}.${rest.replace(/0$/, '')}`;
    case 'western':
      return `${rupees.replace(/\B(?=(\d{3})+$)/g, ',')}.${rest}`;
    case 'indian':
    case 'rupee':
    case 'rs': {
      const head = rupees.slice(0, -3);
      const grouped =
        head === '' ? rupees : `${head.replace(/\B(?=(\d{2})+$)/g, ',')},${rupees.slice(-3)}`;
      const prefix = style === 'rupee' ? '₹' : style === 'rs' ? 'Rs. ' : '';
      return `${prefix}${grouped}.${rest}`;
    }
  }
}

/** The absolute value of an amount in paise. */
export const magnitude = (paise: bigint): bigint => (paise < 0n ? -paise : paise);

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

/** How a file writes dates. */
export type DateStyle =
  | 'iso' // 2026-08-01
  | 'dd/mm/yyyy'
  | 'dd/mm/yy'
  | 'dd-mm-yyyy'
  | 'dd.mm.yyyy'
  | 'mm/dd/yyyy'
  | 'd/m/yyyy'
  | 'd-Mon-yy' // 1-Aug-26, as Tally prints
  | 'dd Mon yyyy'
  | 'dd-MON-yyyy'
  | 'Month d, yyyy'
  | 'dd/mm/yyyy hh:mm:ss'
  | 'iso-time'; // 2026-08-01T23:59:59+05:30

/** Writes a `YYYY-MM-DD` date in another style. */
export function dateText(iso: string, style: DateStyle): string {
  const [year = '', month = '', day = ''] = iso.split('-');
  const name = MONTH_NAMES[Number(month) - 1] ?? '';
  switch (style) {
    case 'iso':
      return iso;
    case 'dd/mm/yyyy':
      return `${day}/${month}/${year}`;
    case 'dd/mm/yy':
      return `${day}/${month}/${year.slice(2)}`;
    case 'dd-mm-yyyy':
      return `${day}-${month}-${year}`;
    case 'dd.mm.yyyy':
      return `${day}.${month}.${year}`;
    case 'mm/dd/yyyy':
      return `${month}/${day}/${year}`;
    case 'd/m/yyyy':
      return `${Number(day)}/${Number(month)}/${year}`;
    case 'd-Mon-yy':
      return `${Number(day)}-${name.slice(0, 3)}-${year.slice(2)}`;
    case 'dd Mon yyyy':
      return `${day} ${name.slice(0, 3)} ${year}`;
    case 'dd-MON-yyyy':
      return `${day}-${name.slice(0, 3).toUpperCase()}-${year}`;
    case 'Month d, yyyy':
      return `${name} ${Number(day)}, ${year}`;
    case 'dd/mm/yyyy hh:mm:ss':
      return `${day}/${month}/${year} 07:34:39`;
    case 'iso-time':
      // Near midnight in India, where converting to UTC would change the day.
      return `${iso}T23:59:59+05:30`;
  }
}

/** Character encodings seen on bank and accounting exports. */
export type Encoding = 'utf-8' | 'utf-8-bom' | 'utf-16le' | 'windows-1252';

/** Options for {@link toCsv}. */
export interface CsvStyle {
  readonly delimiter?: ',' | ';' | '\t' | '|';
  readonly newline?: '\n' | '\r\n' | '\r';
  readonly encoding?: Encoding;
  /** Quote every cell, not only those that need it. */
  readonly quoteAll?: boolean;
  /** Write `sep=;` first, as Excel does in some regions. */
  readonly sepLine?: boolean;
}

/** Turns text into bytes in a given encoding. */
export function encode(text: string, encoding: Encoding = 'utf-8'): Uint8Array {
  switch (encoding) {
    case 'utf-8':
      return Buffer.from(text, 'utf8');
    case 'utf-8-bom':
      return Buffer.from(`﻿${text}`, 'utf8');
    case 'utf-16le':
      return Buffer.from(`﻿${text}`, 'utf16le');
    case 'windows-1252':
      // The same as Latin-1 for every character these files use.
      return Buffer.from(text, 'latin1');
  }
}

/** Writes rows as delimited text. */
export function toCsv(rows: readonly (readonly string[])[], style: CsvStyle = {}): Uint8Array {
  const { delimiter = ',', newline = '\n', encoding = 'utf-8', quoteAll = false } = style;
  const cell = (text: string): string =>
    quoteAll || text.includes(delimiter) || /["\r\n]/.test(text)
      ? `"${text.replaceAll('"', '""')}"`
      : text;
  const lines = rows.map((row) => row.map(cell).join(delimiter));
  if (style.sepLine === true) lines.unshift(`sep=${delimiter}`);
  return encode(`${lines.join(newline)}${newline}`, encoding);
}

/** One cell of a workbook. */
export type XlsxCell =
  | string
  | null
  /** A number cell, given as the digits Excel would store in the file. */
  | { readonly number: string }
  /** A real date cell. */
  | { readonly date: string };

/** One sheet of a workbook. */
export interface XlsxSheet {
  readonly name: string;
  readonly rows: readonly (readonly XlsxCell[])[];
}

/** Escapes text for XML, dropping control characters XML cannot hold. */
function xml(text: string): string {
  return text
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

/** `0` is `A`, `26` is `AA`. */
function columnName(index: number): string {
  const rest = Math.floor(index / 26);
  return `${rest === 0 ? '' : columnName(rest - 1)}${String.fromCharCode(65 + (index % 26))}`;
}

/** Days since 30 December 1899, which is how a workbook stores a date. */
function serialDate(iso: string): number {
  return (Date.parse(`${iso}T00:00:00Z`) - Date.UTC(1899, 11, 30)) / 86_400_000;
}

/**
 * Writes a real `.xlsx` workbook.
 *
 * ponytail: just enough of the format for Excel and the app's reader: inline
 * strings, numbers and one date style. Use a library if styling ever matters.
 */
export function toXlsx(sheets: readonly XlsxSheet[]): Uint8Array {
  const head = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const officeRel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const packageRel = 'http://schemas.openxmlformats.org/package/2006/relationships';
  const type = 'application/vnd.openxmlformats-officedocument.spreadsheetml';

  const cellXml = (cell: XlsxCell, at: string): string => {
    if (cell === null || cell === '') return '';
    if (typeof cell === 'string') {
      return `<c r="${at}" t="inlineStr"><is><t xml:space="preserve">${xml(cell)}</t></is></c>`;
    }
    if ('number' in cell) return `<c r="${at}"><v>${cell.number}</v></c>`;
    return `<c r="${at}" s="1"><v>${serialDate(cell.date)}</v></c>`;
  };
  const sheetXml = ({ rows }: XlsxSheet): string => {
    const body = rows
      .map((row, r) => {
        const cells = row.map((cell, c) => cellXml(cell, `${columnName(c)}${r + 1}`)).join('');
        return cells === '' ? '' : `<row r="${r + 1}">${cells}</row>`;
      })
      .join('');
    return `${head}<worksheet xmlns="${main}"><sheetData>${body}</sheetData></worksheet>`;
  };

  return zip([
    [
      '[Content_Types].xml',
      `${head}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        `<Override PartName="/xl/workbook.xml" ContentType="${type}.sheet.main+xml"/>` +
        `<Override PartName="/xl/styles.xml" ContentType="${type}.styles+xml"/>` +
        sheets
          .map(
            (_, i) =>
              `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="${type}.worksheet+xml"/>`,
          )
          .join('') +
        '</Types>',
    ],
    [
      '_rels/.rels',
      `${head}<Relationships xmlns="${packageRel}">` +
        `<Relationship Id="rId1" Type="${officeRel}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    ],
    [
      'xl/workbook.xml',
      `${head}<workbook xmlns="${main}" xmlns:r="${officeRel}"><sheets>` +
        sheets
          .map((sheet, i) => `<sheet name="${xml(sheet.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`)
          .join('') +
        '</sheets></workbook>',
    ],
    [
      'xl/_rels/workbook.xml.rels',
      `${head}<Relationships xmlns="${packageRel}">` +
        sheets
          .map(
            (_, i) =>
              `<Relationship Id="rId${i + 1}" Type="${officeRel}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`,
          )
          .join('') +
        `<Relationship Id="rId${sheets.length + 1}" Type="${officeRel}/styles" Target="styles.xml"/></Relationships>`,
    ],
    [
      'xl/styles.xml',
      `${head}<styleSheet xmlns="${main}"><fonts count="1"><font/></fonts><fills count="1"><fill/></fills>` +
        '<borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs>' +
        // Style 1 is number format 14, Excel's built-in short date.
        '<cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="14" applyNumberFormat="1"/></cellXfs></styleSheet>',
    ],
    ...sheets.map((sheet, i) => [`xl/worksheets/sheet${i + 1}.xml`, sheetXml(sheet)] as const),
  ]);
}

/** Packs files into a zip archive, with fixed timestamps so output never varies. */
function zip(files: readonly (readonly [name: string, content: string])[]): Uint8Array {
  const locals: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of files) {
    const data = Buffer.from(content, 'utf8');
    const packed = deflateRawSync(data);
    const path = Buffer.from(name, 'utf8');
    // The fields shared by a file's local header and its directory entry.
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0); // version needed
    common.writeUInt16LE(8, 4); // deflate
    common.writeUInt16LE(0x21, 8); // 1 January 1980
    common.writeUInt32LE(crc32(data), 10);
    common.writeUInt32LE(packed.length, 14);
    common.writeUInt32LE(data.length, 18);
    common.writeUInt16LE(path.length, 22);
    const local = Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), common, path, packed]);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(offset, 10);
    directory.push(
      Buffer.concat([Buffer.from('PK\x01\x02\x14\x00', 'latin1'), common, tail, path]),
    );
    locals.push(local);
    offset += local.length;
  }
  const central = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06', 0, 'latin1');
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, central, end]);
}
