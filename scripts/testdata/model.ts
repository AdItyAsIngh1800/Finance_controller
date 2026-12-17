/**
 * What a test dataset is: real events, and the two files that describe them.
 *
 * A dataset is built from {@link Happening}s: a customer paid, a cheque bounced,
 * a clerk typed a wrong digit. Each one knows which lines it put in each file,
 * so the right answer is known without asking the engine. Expectations state
 * what an accountant needs to be told, not what the code does today.
 *
 * @see scripts/testdata/README.md
 * @module
 */

import type { FileLayout } from '../../src/core/adapters/columns';
import { addDays } from '../../src/core/dates';
import { createRng, type Rng } from '../../src/core/generate/random';
import type { Domain, ExceptionType, RecordSide } from '../../src/core/taxonomy';

/** One line of a file, before it is written in any particular format. */
export interface Line {
  /** The reference as this file states it. Blank when it has none. */
  readonly ref: string;
  /** `YYYY-MM-DD`. */
  readonly date: string;
  /** Paise. Positive is money in, whichever column the file puts it in. */
  readonly amount: bigint;
  readonly text: string;
  /** Anything else a particular layout prints, by column heading. */
  readonly cells?: Readonly<Record<string, string>>;
}

/** Lines that are truly about the same money. One side may be empty. */
export interface Happening {
  readonly source: readonly Line[];
  readonly ledger: readonly Line[];
}

/** A happening with at most one line on each side. */
export function pair(source: Line | null, ledger: Line | null): Happening {
  return {
    source: source === null ? [] : [source],
    ledger: ledger === null ? [] : [ledger],
  };
}

/**
 * What a person using the app must see.
 *
 * - `matched`: reconciled without asking. `also` lists findings that must still
 *   be attached, such as a late payment.
 * - `asked`: put to a person, as a suggestion or a group to pair. Never matched
 *   automatically.
 * - `reported`: every line is in a finding of one of these types. `says` is
 *   wording the reason must contain, `neverSays` wording that would be untrue.
 * - `noticed`: every line is in a finding or a suggestion of some kind.
 */
export type Expectation =
  | { readonly see: 'matched'; readonly also?: readonly ExceptionType[] }
  | { readonly see: 'asked' }
  | {
      readonly see: 'reported';
      readonly as: readonly ExceptionType[];
      readonly says?: RegExp;
      readonly neverSays?: RegExp;
    }
  | { readonly see: 'noticed' };

/** One kind of event, repeated many times with different figures. */
export interface Scenario {
  readonly name: string;
  /** What happened in the business, in one sentence. */
  readonly what: string;
  readonly expect: Expectation;
  readonly happenings: readonly Happening[];
}

/**
 * The right column choices for a file, by heading.
 *
 * What a careful person would confirm. The app's own proposal is compared with
 * it, so a wrong proposal is a finding even though the person corrects it.
 */
export interface Choices {
  readonly references: readonly string[];
  readonly columns: Readonly<Partial<Record<keyof FileLayout['columns'], string>>>;
  readonly amountStyle: FileLayout['amountStyle'];
  readonly moneyInWord?: FileLayout['moneyInWord'];
  readonly compare?: FileLayout['compare'];
  readonly dateOrder?: FileLayout['dateOrder'];
  readonly unswapDates?: boolean;
}

/** One file, ready to write to disk or hand to the app. */
export interface TestFile {
  readonly name: string;
  readonly bytes: Uint8Array;
  /** Sheet to choose, where a workbook has several. */
  readonly sheet?: string;
  /** The line the headings are on. */
  readonly headerLine: number;
  /** The line of the file each {@link Line} was written on. */
  readonly lineAt: ReadonlyMap<number, Line>;
  /** Right choices, or `null` for a file in the app's own layout. */
  readonly choices: Choices | null;
  /** Set when the app should refuse the file; the message must match. */
  readonly refusal?: RegExp;
}

/** A complete dataset. */
export interface TestDataset {
  readonly name: string;
  readonly domain: Domain;
  /** Which features it exercises, in one or two sentences. */
  readonly about: string;
  readonly source: TestFile;
  readonly ledger: TestFile;
  readonly scenarios: readonly Scenario[];
}

/** Collects scenarios, handing each one a seeded random source. */
export class Story {
  public readonly scenarios: Scenario[] = [];
  public readonly rng: Rng;
  private serial = 0;

  public constructor(seed: number) {
    this.rng = createRng(seed);
  }

  /**
   * Adds one kind of event.
   *
   * @param make - Builds one occurrence. Return several happenings for events
   *   that sit close together but are separate money.
   */
  public add(
    name: string,
    what: string,
    expect: Expectation,
    count: number,
    make: (n: number) => Happening | readonly Happening[],
  ): void {
    const happenings = Array.from({ length: count }, (_, n) => make(n)).flat();
    this.scenarios.push({ name, what, expect, happenings });
  }

  /** A number never handed out before, for references that must not collide. */
  public next(): number {
    this.serial += 1;
    return this.serial;
  }

  /** A date up to `span` days after `start`. */
  public date(start: string, span: number): string {
    return addDays(start, this.rng.int(0, span));
  }

  /** An amount no other call returns, so nothing can match it by coincidence. */
  public uniqueAmount(): bigint {
    // Stepping by a prime number of paise keeps every amount distinct, and far
    // apart enough that no two fall within the app's 0.5% tolerance by date.
    return 5_000_00n + BigInt(this.next()) * 10_007n;
  }

  /** Every line for one side, in the order a file would list them. */
  public lines(side: RecordSide): Line[] {
    const all = this.scenarios.flatMap((scenario) =>
      scenario.happenings.flatMap((happening) => happening[side]),
    );
    // Shuffled first, so lines of one event are not conveniently adjacent on a
    // day; then by date, as every statement and ledger is.
    const keyed = all.map((line) => ({ line, at: this.rng.next() }));
    keyed.sort((a, b) =>
      a.line.date < b.line.date ? -1 : a.line.date > b.line.date ? 1 : a.at - b.at,
    );
    return keyed.map(({ line }) => line);
  }
}

/** How one kind of software lays out its export. */
export interface Template<Cell = string> {
  /** Rows above the headings. */
  readonly before?: readonly (readonly Cell[])[];
  readonly headings: readonly string[];
  readonly row: (line: Line, index: number) => readonly Cell[];
  /** Rows repeated after every so many lines, as a printed page break does. */
  readonly pageBreak?: { readonly every: number; readonly rows: readonly (readonly Cell[])[] };
  /** Rows after the last line. */
  readonly after?: readonly (readonly Cell[])[];
}

/** A file's rows, and which row holds which line. */
export interface Rendered<Cell = string> {
  readonly rows: readonly (readonly Cell[])[];
  readonly headerLine: number;
  readonly lineAt: ReadonlyMap<number, Line>;
}

/** Lays lines out under a template. One row becomes one line of the file. */
export function render<Cell>(
  lines: readonly Line[],
  template: Template<Cell>,
): Rendered<Cell | string> {
  const rows: (readonly (Cell | string)[])[] = [...(template.before ?? []), template.headings];
  const headerLine = rows.length;
  const lineAt = new Map<number, Line>();
  lines.forEach((line, index) => {
    const { pageBreak } = template;
    if (pageBreak !== undefined && index > 0 && index % pageBreak.every === 0) {
      rows.push(...pageBreak.rows);
    }
    rows.push(template.row(line, index));
    lineAt.set(rows.length, line);
  });
  rows.push(...(template.after ?? []));
  return { rows, headerLine, lineAt };
}
