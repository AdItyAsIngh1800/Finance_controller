/**
 * One set of transactions, written every way a bank might write it.
 *
 * Every version must give exactly the same rows, or be refused with a reason.
 * Reading a file wrongly without saying so is the only real failure, because
 * nobody would notice.
 *
 * @module
 */

import {
  dateText, encode, magnitude, money, toCsv, toXlsx,
  type CsvStyle, type DateStyle, type MoneyStyle, type XlsxCell,
} from '../files';
import { render, Story, type Choices, type Line, type Template, type TestFile } from '../model';
import { readAsUser } from '../reader';
import type { Trial, TrialCheck } from './trial';

/** The transactions behind every version. */
function transactions(): Line[] {
  const story = new Story(501);
  const texts = [
    'NEFT CR-ACME', 'Rent, August', 'Paid "in full"', "D'Souza & Sons", 'एसीएमई से प्राप्त', 'Café 24×7',
    'UPI/9876/x@okbank', '=SUM(A1:A9)', '-5% discount reversal', 'Total Gas Services', 'Balance Beauty Parlour',
  ];
  return Array.from({ length: 200 }, (_, n) => ({
    ref: `UTR${900_000 + n}`,
    date: story.date('2026-01-01', 250),
    amount: story.uniqueAmount() * (n % 3 === 0 ? -1n : 1n) + BigInt(n % 100),
    text: texts[n % texts.length] ?? '',
  }));
}

/** How a file states whether money came in or went out. */
type SignStyle = 'two-columns' | 'two-columns-zero' | 'minus' | 'minus-after' | 'brackets' | 'cr-dr-after' | 'cr-dr-column';

const SIGNS: readonly SignStyle[] = [
  'two-columns', 'two-columns-zero', 'minus', 'minus-after', 'brackets', 'cr-dr-after', 'cr-dr-column',
];
const DATES: readonly DateStyle[] = [
  'iso', 'dd/mm/yyyy', 'dd/mm/yy', 'dd-mm-yyyy', 'dd.mm.yyyy', 'mm/dd/yyyy', 'd/m/yyyy', 'd-Mon-yy',
  'dd Mon yyyy', 'dd-MON-yyyy', 'Month d, yyyy', 'dd/mm/yyyy hh:mm:ss', 'iso-time',
];
const MONEY: readonly MoneyStyle[] = ['plain', 'indian', 'western', 'rupee', 'rs', 'no-paise'];

/** The headings and rows for one combination. */
function layout(date: DateStyle, style: MoneyStyle, sign: SignStyle): { template: Template; choices: Choices } {
  const isSplit = sign === 'two-columns' || sign === 'two-columns-zero';
  const unused = sign === 'two-columns-zero' ? '0.00' : '';
  const amountCells = ({ amount }: Line): string[] => {
    const text = money(magnitude(amount), style);
    const isOut = amount < 0n;
    switch (sign) {
      case 'two-columns':
      case 'two-columns-zero':
        return isOut ? [text, unused] : [unused, text];
      case 'minus':
        return [isOut ? `-${text}` : text];
      case 'minus-after':
        return [isOut ? `${text}-` : text];
      case 'brackets':
        return [isOut ? `(${text})` : text];
      case 'cr-dr-after':
        return [`${text} ${isOut ? 'Dr' : 'Cr'}`];
      case 'cr-dr-column':
        return [text, isOut ? 'DR' : 'CR'];
    }
  };
  const amountHeadings = isSplit ? ['Withdrawals', 'Deposits'] : sign === 'cr-dr-column' ? ['Amount', 'Dr/Cr'] : ['Amount'];
  return {
    template: {
      headings: ['Txn Date', 'Reference No', 'Description', ...amountHeadings],
      row: (line) => [dateText(line.date, date), line.ref, line.text, ...amountCells(line)],
    },
    choices: {
      references: ['Reference No'],
      columns: {
        date: 'Txn Date',
        narration: 'Description',
        ...(isSplit ? { moneyIn: 'Deposits', moneyOut: 'Withdrawals' } : { amount: 'Amount' }),
        ...(sign === 'cr-dr-column' ? { marker: 'Dr/Cr' } : {}),
      },
      amountStyle: isSplit ? 'split' : 'single',
      ...(date === 'mm/dd/yyyy'
        ? { dateOrder: 'month-first' as const }
        : /^(dd?)[/.-]mm?/.test(date) ? { dateOrder: 'day-first' as const } : {}),
    },
  };
}

/** Builds a statement in one combination. */
function statement(
  lines: readonly Line[],
  options: {
    readonly date?: DateStyle;
    readonly money?: MoneyStyle;
    readonly sign?: SignStyle;
    readonly csv?: CsvStyle;
    readonly template?: Partial<Template>;
  } = {},
): TestFile {
  const { template, choices } = layout(options.date ?? 'dd/mm/yyyy', options.money ?? 'plain', options.sign ?? 'two-columns');
  const { rows, headerLine, lineAt } = render(lines, { ...template, ...options.template });
  // A `sep=` line is a line of the file like any other.
  const shift = options.csv?.sepLine === true ? 1 : 0;
  return {
    name: 'statement.csv',
    bytes: toCsv(rows, options.csv),
    headerLine: headerLine + shift,
    lineAt: new Map([...lineAt].map(([at, line]) => [at + shift, line])),
    choices,
  };
}

/** Every combination, grouped so that one broken format gives one problem. */
export const formatGrid: Trial = {
  name: 'format-grid',
  about:
    'The same 200 transactions in every mix of 13 date styles, 6 money styles, 7 ways to show in and out ' +
    'and 3 separators, then in awkward encodings and layouts. All must read the same or be refused.',
  run: async () => {
    const lines = transactions();
    const checks: TrialCheck[] = [];
    const add = async (name: string, title: string, files: readonly (readonly [string, TestFile])[]): Promise<void> => {
      const problems = new Map<string, { count: number; example: string }>();
      for (const [label, file] of files) {
        const reading = await readAsUser(file, 'bank', 'source');
        // One problem per file is enough to judge it.
        const [worst] = reading.problems;
        if (worst === undefined) continue;
        const found = problems.get(worst.kind);
        if (found === undefined) problems.set(worst.kind, { count: 1, example: `${label}: ${worst.detail}` });
        else found.count += 1;
      }
      checks.push({
        name,
        title: files.length === 1 ? title : `${title} (${files.length} files)`,
        problems: [...problems].map(([kind, { count, example }]) => `${kind} ×${count} files: ${example}`),
      });
    };

    for (const date of DATES) {
      await add(
        `dates-${date.replaceAll(/[^A-Za-z]+/g, '-')}`,
        `dates like ${dateText('2026-08-01', date)}`,
        MONEY.flatMap((style) =>
          SIGNS.flatMap((sign) =>
            ([',', ';', '\t'] as const).map((delimiter) => [
              `${date}, ${style}, ${sign}, separator ${JSON.stringify(delimiter)}`,
              statement(lines, { date, money: style, sign, csv: { delimiter } }),
            ] as const),
          ),
        ),
      );
    }

    const one = (name: string, title: string, file: TestFile): Promise<void> => add(name, title, [['it', file]]);
    const plainText = lines.map((line) => ({ ...line, text: 'Receipt' }));
    const westernText = lines.map((line) => ({ ...line, text: /[^\u0000-ÿ]/.test(line.text) ? 'Café' : line.text }));
    await one('utf-8-bom', 'UTF-8 with a byte-order mark', statement(lines, { csv: { encoding: 'utf-8-bom' } }));
    await one('utf-16', 'UTF-16, which Excel writes as "Unicode Text"', statement(lines, { csv: { encoding: 'utf-16le', delimiter: '\t' } }));
    await one('windows-1252', 'Windows-1252 with an accented name', statement(westernText, { csv: { encoding: 'windows-1252' } }));
    await one('windows-lines', 'Windows line endings', statement(lines, { csv: { newline: '\r\n' } }));
    await one('old-mac-lines', 'old Mac line endings', statement(lines, { csv: { newline: '\r' } }));
    await one('all-quoted', 'every cell in quotes', statement(lines, { csv: { quoteAll: true } }));
    await one('pipe-separated', 'columns separated by |', statement(lines, { csv: { delimiter: '|' } }));
    await one('sep-line', 'a "sep=;" first line, which Excel writes in some regions', statement(lines, { csv: { delimiter: ';', sepLine: true } }));
    await one('headings-on-line-13', 'twelve lines above the headings', statement(lines, {
      template: { before: Array.from({ length: 12 }, (_, n) => [`Address line ${n + 1}`, '', 'Branch: Fort', '', '']) },
    }));
    await one('headings-on-line-61', 'sixty lines above the headings', statement(lines, {
      template: { before: Array.from({ length: 60 }, (_, n) => [`Terms and conditions ${n + 1}`]) },
    }));
    await one('repeated-headings', 'headings printed again every 50 lines', statement(lines, {
      template: { pageBreak: { every: 50, rows: [[], ['Page 2 of 5'], ['Txn Date', 'Reference No', 'Description', 'Withdrawals', 'Deposits']] } },
    }));
    await one('page-totals', 'a carried-forward total on every page', statement(lines, {
      template: { pageBreak: { every: 50, rows: [['', '', 'Page total', '12,000.00', '34,000.00'], ['', '', 'Brought forward', '', '34,000.00']] } },
    }));
    await one('total-with-label-in-date', 'a last line reading "Total" with both sums', statement(lines, {
      template: { after: [['Total', '', '', '12,000.00', '34,000.00']] },
    }));
    await one('total-dated', 'a closing balance line that carries a date', statement(lines, {
      template: { after: [['30/09/2026', '', 'Closing Balance', '', '34,000.00']] },
    }));
    await one('summary-block', 'a summary below, with sums under both amount columns', statement(lines, {
      template: { after: [['Opening Balance', 'Dr Count', 'Cr Count', 'Debits', 'Credits'], ['25,000.00', '67', '133', '12,000.00', '34,000.00']] },
    }));
    await one('empty-columns', 'blank columns at the right, as Excel leaves', statement(lines, {
      template: {
        headings: ['Txn Date', 'Reference No', 'Description', 'Withdrawals', 'Deposits', '', ''],
        row: (line) => [...layout('dd/mm/yyyy', 'plain', 'two-columns').template.row(line, 0), '', ''],
      },
    }));
    await one('hard-spaces', 'non-breaking spaces around amounts and dates, as web pages copy', statement(plainText, {
      template: { row: (line) => layout('dd/mm/yyyy', 'indian', 'two-columns').template.row(line, 0).map((cell) => (cell === '' ? ' ' : ` ${cell} `)) },
    }));
    await one('notes-on-two-lines', 'descriptions with a line break inside the quotes', (() => {
      const broken = lines.map((line) => ({ ...line, text: 'Receipt from\nACME Ltd' }));
      const file = statement(broken);
      // Each transaction takes two lines of the file, and the first is its number.
      return { ...file, lineAt: new Map(broken.map((line, n) => [2 + n * 2, line])) };
    })());
    await one('early-dates-only', 'every date on the 12th or before, so the order cannot be known', statement(
      lines.map((line) => ({ ...line, date: `${line.date.slice(0, 8)}${String((Number(line.date.slice(8)) % 12) + 1).padStart(2, '0')}` })),
    ));

    const sheet = (cells: (line: Line) => readonly XlsxCell[]): TestFile => {
      const { rows, headerLine, lineAt } = render<XlsxCell>(lines, {
        headings: ['Txn Date', 'Reference No', 'Description', 'Amount'],
        row: cells,
      });
      const choices: Choices = {
        references: ['Reference No'],
        columns: { date: 'Txn Date', narration: 'Description', amount: 'Amount' },
        amountStyle: 'single',
      };
      return { name: 'statement.xlsx', bytes: toXlsx([{ name: 'Sheet1', rows }]), headerLine, lineAt, choices };
    };
    await one('excel-real-cells', 'Excel with real dates and numbers', sheet((line) => [
      { date: line.date }, line.ref, line.text, { number: (Number(line.amount) / 100).toString() },
    ]));
    await one('text-named-xls', 'tab-separated text named .xls, as some bank portals give', {
      ...statement(lines, { csv: { delimiter: '\t' } }),
      name: 'statement.xls',
    });
    await one('excel-drifted-numbers', 'Excel amounts stored as 0.98999999999999999', sheet((line) => [
      { date: line.date }, line.ref, line.text, { number: (Number(line.amount) / 100).toPrecision(17) },
    ]));

    // Files that must be refused, with words that help.
    const bad = async (name: string, title: string, bytes: Uint8Array, refusal: RegExp, fileName = 'bad.csv'): Promise<void> => {
      await one(name, title, { name: fileName, bytes, headerLine: 1, lineAt: new Map(), choices: null, refusal });
    };
    await bad('refuse-empty', 'refuses an empty file', encode(''), /empty|nothing|no /i);
    await bad('refuse-headings-only', 'refuses headings with no rows', encode('Date,Reference,Amount\n'), /no rows/);
    await bad('refuse-pdf', 'refuses a PDF renamed to .csv', encode('%PDF-1.7\n%âãÏÓ\n1 0 obj\n<</Type/Catalog>>\nendobj\n'), /./);
    await bad('refuse-old-excel', 'refuses .xls and says what to do', 
      // The first bytes of every workbook Excel wrote before 2007.
      Uint8Array.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, ...Array<number>(600).fill(0)]), /xlsx/i, 'old.xls');
    await bad('refuse-html-excel', 'refuses a web page saved as .xlsx', encode('<html><table><tr><td>Date</td></tr></table></html>'), /./, 'page.xlsx');
    await bad('refuse-large', 'refuses a file over the limit', encode('x'.repeat(4 * 1024 * 1024 + 1)), /larger than/i);
    return checks;
  },
};
