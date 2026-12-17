/**
 * Puts a file through the same steps the upload screen does.
 *
 * Opens it, finds the headings, takes the app's proposal, corrects it as a
 * careful person would, and reads it. Then compares every row with what was
 * written. No database and no browser; `database.ts` covers the first.
 *
 * @see src/components/dataset-workbench.tsx — the steps copied here
 * @module
 */

import { parseBankCsv } from '../../src/core/adapters/bank';
import {
  isAppLayout,
  readWithLayout,
  splitAtHeader,
  suggestLayout,
  type FileLayout,
  type LayoutResult,
} from '../../src/core/adapters/columns';
import { parseGrid } from '../../src/core/adapters/csv';
import { parseSettlementCsv } from '../../src/core/adapters/settlement';
import { toMinor } from '../../src/core/money';
import { normalizeRef } from '../../src/core/refs';
import type { Domain, NormalizedRecord, RecordSide } from '../../src/core/types';
import { isSpreadsheet, readSpreadsheet } from '../../src/lib/spreadsheet';
import { MAX_UPLOAD_BYTES, MAX_UPLOAD_LABEL } from '../../src/lib/upload-limit';
import type { Choices, Line, TestFile } from './model';

/** One thing the app got wrong about a file. */
export interface ReadingProblem {
  readonly kind:
    | 'refused a good file'
    | 'accepted a bad file'
    | 'misread a row without saying so'
    | 'lost a row without saying so'
    | 'invented a row'
    | 'proposed the wrong columns'
    | 'crashed';
  readonly detail: string;
}

/** What became of a file. */
export interface Reading {
  /** The text the server would receive. `null` when the browser stopped it. */
  readonly text: string | null;
  /** The confirmed layout, or `null` when none was needed. */
  readonly layout: FileLayout | null;
  readonly records: readonly NormalizedRecord[];
  /** The line each record came from, by record id. */
  readonly lineOf: ReadonlyMap<string, Line>;
  readonly problems: readonly ReadingProblem[];
}

/**
 * The records a bank file should have produced.
 *
 * Used when the app refuses the whole file, so one bad footer does not also
 * leave matching untested.
 */
export function bankRecordsAsWritten(
  file: TestFile,
  side: RecordSide,
): Pick<Reading, 'records' | 'lineOf'> {
  const lineOf = new Map<string, Line>();
  const records = [...file.lineAt].map(([lineNumber, line]): NormalizedRecord => {
    const id = `${side === 'source' ? 's' : 'l'}-${lineNumber}`;
    lineOf.set(id, line);
    return {
      id,
      side,
      externalRef: line.ref,
      normalizedRef: normalizeRef(line.ref),
      date: line.date,
      amountMinor: toMinor(line.amount),
      description: line.text,
      detail: {
        kind: 'bank',
        narration: line.text,
        direction: line.amount < 0n ? 'debit' : 'credit',
      },
    };
  });
  return { records, lineOf };
}

/** Turns choices made by heading into the positions the app works with. */
export function layoutFrom(
  choices: Choices,
  headings: readonly string[],
  headerLine: number,
  side: RecordSide,
): FileLayout {
  const position = (heading: string): number => {
    const index = headings.indexOf(heading);
    if (index === -1) throw new Error(`The test data names a missing heading: "${heading}"`);
    return index;
  };
  return {
    headerLine,
    references: choices.references.map(position),
    columns: Object.fromEntries(
      Object.entries(choices.columns).map(([role, heading]) => [role, position(heading)]),
    ),
    amountStyle: choices.amountStyle,
    moneyInWord: choices.moneyInWord ?? (side === 'ledger' ? 'dr' : 'cr'),
    compare: choices.compare ?? 'net',
    dateOrder: choices.dateOrder ?? null,
    unswapDates: choices.unswapDates ?? false,
  };
}

/** Describes how a proposal differs from the right answer. Empty when it does not. */
export function proposalErrors(
  proposed: FileLayout,
  right: FileLayout,
  headings: readonly string[],
): readonly string[] {
  const name = (index: number | undefined): string =>
    index === undefined ? 'nothing' : `"${headings[index] ?? index}"`;
  const wrong: string[] = [];
  if (proposed.headerLine !== right.headerLine) {
    // Every position is meaningless under the wrong headings.
    return [`headings on line ${proposed.headerLine}, not ${right.headerLine}`];
  }
  for (const role of new Set([...Object.keys(proposed.columns), ...Object.keys(right.columns)])) {
    const key = role as keyof FileLayout['columns'];
    if (proposed.columns[key] !== right.columns[key]) {
      wrong.push(`${role} is ${name(proposed.columns[key])}, not ${name(right.columns[key])}`);
    }
  }
  if (JSON.stringify(proposed.references) !== JSON.stringify(right.references)) {
    const list = (indexes: readonly number[]): string => indexes.map(name).join(' then ') || 'nothing';
    wrong.push(`reference is ${list(proposed.references)}, not ${list(right.references)}`);
  }
  if (proposed.amountStyle !== right.amountStyle) wrong.push(`amounts are ${proposed.amountStyle}`);
  // A missing order is asked about, which is right. Only a wrong one is an error.
  if (proposed.dateOrder !== null && proposed.dateOrder !== right.dateOrder) {
    wrong.push(`dates are ${proposed.dateOrder}`);
  }
  return wrong;
}

/**
 * Reads one file as a user would load it.
 *
 * @param file - The file and the truth about it.
 * @param domain - The dataset's domain.
 * @param side - Which panel it is dropped on.
 */
export async function readAsUser(
  file: TestFile,
  domain: Domain,
  side: RecordSide,
): Promise<Reading> {
  const problems: ReadingProblem[] = [];
  const nothing = (problem: ReadingProblem | null): Reading => ({
    text: null,
    layout: null,
    records: [],
    lineOf: new Map(),
    problems: problem === null ? problems : [...problems, problem],
  });
  /** The app said no. Right for a bad file, wrong for a good one. */
  const refusedWith = (message: string): Reading =>
    nothing(
      file.refusal?.test(message) === true ? null : { kind: 'refused a good file', detail: message },
    );

  // Copied so the `File` owns a plain buffer whatever wrote the bytes.
  const upload = new File([new Uint8Array(file.bytes)], file.name);
  const tooLarge = `larger than ${MAX_UPLOAD_LABEL}`;
  if (upload.size > MAX_UPLOAD_BYTES) return refusedWith(tooLarge);

  let text: string;
  try {
    const sheets = isSpreadsheet(upload.name)
      ? await readSpreadsheet(upload)
      : [{ name: upload.name, text: await upload.text() }];
    const chosen = sheets.find((sheet) => sheet.name === file.sheet) ?? sheets[0];
    if (chosen === undefined) return refusedWith('no sheets');
    text = chosen.text;
  } catch (error) {
    return refusedWith(error instanceof Error ? error.message : String(error));
  }
  if (new Blob([text]).size > MAX_UPLOAD_BYTES) return refusedWith(`${tooLarge} once read`);

  let layout: FileLayout | null = null;
  let result: LayoutResult;
  let lineCount = 0;
  try {
    const grid = parseGrid(text);
    lineCount = grid.filter((row) => row.values.some((cell) => cell.trim() !== '')).length;
    if (isAppLayout(grid, domain)) {
      const read = domain === 'bank' ? parseBankCsv(text, side) : parseSettlementCsv(text, side);
      // One line is the headings, which no layout result reports.
      result = { ...read, skipped: [] };
    } else {
      const { headings } = splitAtHeader(grid, file.headerLine);
      const proposed = suggestLayout(grid, domain, side);
      const wanted = Object.values(file.choices?.columns ?? {});
      const absent = wanted.find((heading) => !headings.includes(heading));
      if (absent !== undefined) {
        // Not split into columns, so there is nothing for a person to choose.
        return refusedWith(`no "${absent}" column to choose; the headings read ${JSON.stringify(headings).slice(0, 90)}`);
      }
      if (file.choices === null) {
        layout = proposed;
      } else {
        layout = layoutFrom(file.choices, headings, file.headerLine, side);
        const wrong = proposalErrors(proposed, layout, headings);
        if (wrong.length > 0) {
          problems.push({ kind: 'proposed the wrong columns', detail: wrong.join('; ') });
        }
      }
      result = readWithLayout(text, domain, side, layout);
    }
  } catch (error) {
    // A parse error is a refusal with a reason. Anything else is a bug.
    const isRefusal = error instanceof Error && error.name.endsWith('ParseError');
    if (isRefusal) return refusedWith(error.message);
    return nothing({ kind: 'crashed', detail: String(error) });
  }

  const [firstError] = result.errors;
  if (firstError !== undefined) {
    const message = `line ${firstError.lineNumber}: ${firstError.reason}`;
    const reading = refusedWith(message);
    return result.errors.length > 1 && reading.problems.length > problems.length
      ? nothing({
          kind: 'refused a good file',
          detail: `${message} (and ${result.errors.length - 1} more)`,
        })
      : reading;
  }
  // The Load button stays off and the server refuses a file with no rows.
  if (result.records.length === 0) return refusedWith('no rows to load');
  if (file.refusal !== undefined) {
    problems.push({
      kind: 'accepted a bad file',
      detail: `${result.records.length} rows loaded; expected ${String(file.refusal)}`,
    });
  }

  // Every line of the file has to end up somewhere a person can see it.
  const accounted = result.records.length + result.skipped.length + 1;
  if (accounted !== lineCount) {
    problems.push({
      kind: 'lost a row without saying so',
      detail: `${lineCount} lines in the file, ${accounted} accounted for`,
    });
  }

  const lineOf = new Map<string, Line>();
  const prefix = side === 'source' ? 's' : 'l';
  const seen = new Set<number>();
  const records = result.records.map((record) => {
    const lineNumber = Number(record.id.replace('line-', ''));
    seen.add(lineNumber);
    const id = `${prefix}-${lineNumber}`;
    const line = file.lineAt.get(lineNumber);
    if (line === undefined) {
      problems.push({
        kind: 'invented a row',
        detail: `line ${lineNumber} is not a transaction but loaded as ${record.amountMinor} paise`,
      });
    } else {
      lineOf.set(id, line);
      // Descriptions are compared only where the person chose a column for them.
      const hasText = file.choices?.columns.narration !== undefined;
      const got = `${record.externalRef} | ${record.date} | ${record.amountMinor}${hasText ? ` | ${record.description}` : ''}`;
      const wrote = `${line.ref.trim()} | ${line.date} | ${line.amount}${hasText ? ` | ${line.text}` : ''}`;
      if (got !== wrote) {
        problems.push({
          kind: 'misread a row without saying so',
          detail: `line ${lineNumber}: wrote ${wrote}; read ${got}`,
        });
      }
    }
    return { ...record, id };
  });
  for (const [lineNumber, line] of file.lineAt) {
    if (seen.has(lineNumber)) continue;
    const skipped = result.skipped.find((entry) => entry.lineNumber === lineNumber);
    problems.push({
      kind: 'lost a row without saying so',
      detail:
        `line ${lineNumber} (${line.ref || 'no reference'}, ${line.amount} paise) ` +
        (skipped === undefined ? 'is missing' : `was left out as "${skipped.reason}"`),
    });
  }
  return { text, layout, records, lineOf, problems };
}
