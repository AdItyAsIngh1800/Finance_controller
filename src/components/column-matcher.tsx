'use client';

/**
 * The step between choosing a client's file and loading it (docs/DESIGN.md §S-3).
 *
 * Says which column is which, filled in as far as the headings allow, and shows
 * what the file becomes: the first rows, the totals, and every line left out.
 * Nothing is sent until the person presses Load.
 *
 * The figures come from the same function the server runs on the file
 * (`readGridWithLayout`), so the preview cannot show one thing and store another.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  MAX_REFERENCE_COLUMNS,
  checkDates,
  layoutKey,
  missingChoices,
  previewTotals,
  readGridWithLayout,
  recallLayout,
  splitAtHeader,
  suggestLayout,
  withProvenDates,
  type ColumnRole,
  type FileLayout,
  type SavedLayout,
} from '@/core/adapters/columns';
import { parseGrid, type CsvRow } from '@/core/adapters/csv';
import { parseDate } from '@/core/dates';
import { formatMinor, sumMinor, type Minor } from '@/core/money';
import type { Domain, IsoDate, NormalizedRecord, RecordSide } from '@/core/types';
import { outsidePeriodMessage } from '@/lib/period';
import type { SheetText } from '@/lib/spreadsheet';
import { Button, Card, Notice, SelectField, TableScroller } from './ui';

/** Money in and out already loaded on the other side, for comparison. */
export interface OtherSide {
  readonly name: string;
  readonly inMinor: Minor;
  readonly outMinor: Minor;
}

/** Rows shown as they will be stored. */
const PREVIEW_ROWS = 5;

/** Lines listed under "left out" and "cannot be read" before the rest are counted. */
const LISTED_LINES = 50;

/** Heading lines offered when the wrong one was found. */
const HEADING_CHOICES = 40;

/** Splits a sheet into lines, or explains why it cannot be. */
function gridOf(text: string): { readonly grid: readonly CsvRow[]; readonly problem: string | null } {
  try {
    return { grid: parseGrid(text), problem: null };
  } catch (error) {
    return { grid: [], problem: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * @param props.fileName - The file as the person knows it.
 * @param props.sheets - Its contents. A CSV is one sheet; a workbook may have more.
 * @param props.saved - Column choices confirmed before, for this domain and side.
 * @param props.other - Totals already loaded on the other side, if any.
 * @param props.period - The month the dataset is for, if it has one.
 * @param props.busy - Whether the file is being sent.
 * @param props.onLoad - Called with the CSV text and the confirmed choices.
 * @param props.onCancel - Called when the person backs out.
 */
export function ColumnMatcher({
  fileName,
  title,
  domain,
  side,
  sheets,
  saved,
  other,
  period,
  busy,
  onLoad,
  onCancel,
}: {
  readonly fileName: string;
  readonly title: string;
  readonly domain: Domain;
  readonly side: RecordSide;
  readonly sheets: readonly SheetText[];
  readonly saved: readonly SavedLayout[];
  readonly other: OtherSide | null;
  readonly period: IsoDate | null;
  readonly busy: boolean;
  readonly onLoad: (text: string, layout: FileLayout) => void;
  readonly onCancel: () => void;
}) {
  const [sheetIndex, setSheetIndex] = useState(0);
  const text = sheets[sheetIndex]?.text ?? '';
  const { grid, problem } = useMemo(() => gridOf(text), [text]);
  const recalled = useMemo(() => recallLayout(grid, saved), [grid, saved]);
  /** The person's own version, once they have changed anything on this sheet. */
  const [edited, setEdited] = useState<FileLayout | null>(null);
  const proposed = useMemo(
    () => recalled ?? suggestLayout(grid, domain, side),
    [recalled, grid, domain, side],
  );
  const layout = edited ?? proposed;

  const { headings, rows } = useMemo(
    () => splitAtHeader(grid, layout.headerLine),
    [grid, layout.headerLine],
  );
  const dates = useMemo(() => checkDates(grid, layout), [grid, layout]);
  const missing = missingChoices(layout, dates);
  const ready = problem === null && missing.length === 0;
  const result = useMemo(
    () => (ready ? readGridWithLayout(grid, domain, side, layout) : null),
    [ready, grid, domain, side, layout],
  );
  /** How many lines have something in each column, to tell references apart. */
  const filled = useMemo(
    () => headings.map((_, index) => rows.filter((row) => (row.values[index] ?? '').trim()).length),
    [headings, rows],
  );

  // The panel appears below the control that opened it. Moving focus there is
  // what tells a keyboard or screen-reader user that something happened.
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => headingRef.current?.focus(), []);

  /** Applies a change, letting the dates decide their own order again. */
  const change = (next: Partial<FileLayout>): void => {
    const merged = { ...layout, ...next };
    setEdited('dateOrder' in next ? merged : withProvenDates(grid, merged));
  };
  const changeColumn = (role: ColumnRole, value: string): void => {
    const columns = { ...layout.columns };
    if (value === '') delete columns[role];
    else columns[role] = Number(value);
    // A different date column is a different question about day and month.
    change({ columns, ...(role === 'date' ? { unswapDates: false } : {}) });
  };
  const changeReference = (position: number, value: string): void => {
    const references = [...layout.references];
    if (value === '') references.splice(position);
    else references[position] = Number(value);
    change({ references });
  };

  const columnOptions = headings.map((heading, index) => (
    <option key={index} value={index}>
      {heading === '' ? `Column ${index + 1}` : heading}
    </option>
  ));
  /** A select for one role. Called as a function so React keeps its identity. */
  const columnSelect = (role: ColumnRole, label: string, optional = true) => (
    <SelectField
      key={role}
      label={label}
      value={layout.columns[role] ?? ''}
      onChange={(event) => changeColumn(role, event.target.value)}
    >
      <option value="">{optional ? 'Not in this file' : 'Choose a column'}</option>
      {columnOptions}
    </SelectField>
  );

  const lastOrder = saved.find(({ key }) => key === layoutKey(headings))?.layout.dateOrder ?? null;

  return (
    <Card className="mt-5 p-4 sm:p-6">
      <section aria-labelledby="matcher-title">
        <h3 id="matcher-title" ref={headingRef} tabIndex={-1} className="text-base font-semibold">
          Check the columns in {fileName}
        </h3>
        <p className="mt-1 text-sm text-ink-muted">
          For “{title}”. Nothing is loaded until you press Load.
          {recalled !== null && ' Filled in from the last file with these columns.'}
        </p>

        {lastOrder !== null && dates.order === layout.dateOrder && layout.dateOrder !== lastOrder && (
          <Notice className="mt-4">
            The dates in this file have the {layout.dateOrder === 'month-first' ? 'month' : 'day'} first,
            unlike last time.
          </Notice>
        )}

        {sheets.length > 1 && (
          <SelectField
            className="mt-5 max-w-sm"
            label="Sheet"
            value={sheetIndex}
            onChange={(event) => {
              setSheetIndex(Number(event.target.value));
              setEdited(null);
            }}
          >
            {sheets.map((sheet, index) => (
              <option key={sheet.name} value={index}>
                {sheet.name}
              </option>
            ))}
          </SelectField>
        )}

        {problem !== null ? (
          <Notice tone="error" className="mt-5">
            This file could not be read: {problem}.
          </Notice>
        ) : (
          <>
            <div className="mt-5 grid gap-x-4 gap-y-4 sm:grid-cols-2 lg:grid-cols-3">
              <SelectField
                label="Headings are on"
                value={layout.headerLine}
                onChange={(event) =>
                  setEdited(suggestLayout(grid, domain, side, Number(event.target.value)))
                }
              >
                {grid.slice(0, HEADING_CHOICES).map((row) => (
                  <option key={row.lineNumber} value={row.lineNumber}>
                    Line {row.lineNumber}: {row.values.filter(Boolean).join(', ').slice(0, 50)}
                  </option>
                ))}
              </SelectField>
              {columnSelect('date', 'Date', false)}

              {Array.from({
                length: Math.min(layout.references.length + 1, MAX_REFERENCE_COLUMNS),
              }).map((_, position) => (
                <SelectField
                  key={`reference-${position}`}
                  label={position === 0 ? 'Reference' : 'If that is blank, use'}
                  value={layout.references[position] ?? ''}
                  onChange={(event) => changeReference(position, event.target.value)}
                >
                  <option value="">{position === 0 ? 'Not in this file' : 'Nothing'}</option>
                  {headings.map((heading, index) => (
                    <option key={index} value={index}>
                      {heading === '' ? `Column ${index + 1}` : heading} ({filled[index]} of{' '}
                      {rows.length} filled)
                    </option>
                  ))}
                </SelectField>
              ))}

              <SelectField
                label="Amounts are in"
                value={layout.amountStyle}
                onChange={(event) =>
                  change({ amountStyle: event.target.value === 'split' ? 'split' : 'single' })
                }
              >
                <option value="split">Two columns, in and out</option>
                <option value="single">One column</option>
              </SelectField>
              {layout.amountStyle === 'split' ? (
                <>
                  {columnSelect('moneyIn', 'Money in', false)}
                  {columnSelect('moneyOut', 'Money out', false)}
                </>
              ) : (
                <>
                  {columnSelect('amount', domain === 'settlement' ? 'Amount paid' : 'Amount', false)}
                  {columnSelect('marker', 'Cr or Dr column')}
                  <SelectField
                    label="If amounts say Cr or Dr, money in is"
                    value={layout.moneyInWord}
                    onChange={(event) =>
                      change({ moneyInWord: event.target.value === 'dr' ? 'dr' : 'cr' })
                    }
                  >
                    <option value="cr">Cr</option>
                    <option value="dr">Dr</option>
                  </SelectField>
                </>
              )}

              {domain === 'settlement' && (
                <>
                  {columnSelect('gross', 'Sale amount, before fees')}
                  {columnSelect('fee', 'Fees')}
                  {columnSelect('feeTax', 'GST or other fee, if not already included')}
                  {columnSelect('refunds', 'Refunds deducted')}
                  {columnSelect('chargebacks', 'Chargebacks deducted')}
                </>
              )}
              {columnSelect('narration', 'Description')}
              {domain === 'bank' && columnSelect('balance', 'Balance')}
            </div>

            {dates.order === 'unproven' && (
              <fieldset className="mt-6">
                <legend className="text-sm font-medium">
                  How should {dates.examples[0] ?? 'these dates'} be read?
                </legend>
                <p className="mt-1 text-xs text-ink-muted">
                  No date in this file has a day above 12, so the file cannot show which is right.
                </p>
                <div className="mt-2 flex flex-wrap gap-x-6 gap-y-2">
                  {(['day-first', 'month-first'] as const).map((order) => (
                    <label key={order} className="flex cursor-pointer items-center gap-2 text-sm">
                      <input
                        type="radio"
                        name="date-order"
                        checked={layout.dateOrder === order}
                        onChange={() => change({ dateOrder: order })}
                        className="accent-accent"
                      />
                      {order === 'day-first' ? 'Day first' : 'Month first'}
                      <span className="font-mono text-xs text-ink-muted">
                        {parseDate(dates.examples[0] ?? '', order)}
                      </span>
                    </label>
                  ))}
                </div>
              </fieldset>
            )}

            {dates.swap === 'swapped' && (
              <Notice tone="warning" className="mt-6">
                <p>
                  Excel swapped the day and month in some of these dates: it changed every date it
                  could read month-first and left the rest as text.
                </p>
                <p className="mt-1 font-mono text-xs">
                  {dates.examples
                    .map((date) => `${date} → ${date.slice(0, 4)}-${date.slice(8, 10)}-${date.slice(5, 7)}`)
                    .join(', ')}
                </p>
                <label className="mt-2 flex cursor-pointer items-center gap-2">
                  <input
                    type="checkbox"
                    checked={layout.unswapDates}
                    onChange={(event) => change({ unswapDates: event.target.checked })}
                    className="accent-accent"
                  />
                  Put them back
                </label>
              </Notice>
            )}

            {domain === 'settlement' && layout.columns.gross !== undefined && result !== null && (
              <CompareChoice layout={layout} records={result.records} onChange={change} />
            )}

            {result !== null && <Preview result={result} other={other} period={period} />}
          </>
        )}

        <div className="mt-6 flex flex-wrap items-center gap-3">
          <Button
            variant="primary"
            disabled={
              busy || result === null || result.errors.length > 0 || result.records.length === 0
            }
            onClick={() => onLoad(text, layout)}
          >
            {busy
              ? 'Loading…'
              : result === null || result.records.length === 0
                ? 'Load'
                : `Load ${result.records.length.toLocaleString()} row${result.records.length === 1 ? '' : 's'}`}
          </Button>
          <Button onClick={onCancel} disabled={busy}>
            Cancel
          </Button>
          {problem === null && missing.length > 0 && (
            // A disabled button always says why.
            <p className="text-sm text-ink-muted">{missing.join(' ')}</p>
          )}
          {result !== null && result.errors.length > 0 && (
            <p className="text-sm text-ink-muted">Every row has to be readable before any is loaded.</p>
          )}
        </div>
      </section>
    </Card>
  );
}

/**
 * Which figure to reconcile on, with the total of each.
 *
 * The totals are there because the answer depends on the client: some book the
 * full sale and others what arrived. Beside the books' total, it is usually
 * plain which one this client does.
 */
function CompareChoice({
  layout,
  records,
  onChange,
}: {
  readonly layout: FileLayout;
  readonly records: readonly NormalizedRecord[];
  readonly onChange: (next: Partial<FileLayout>) => void;
}) {
  const details = records.flatMap((record) =>
    record.detail.kind === 'settlement' ? [record.detail] : [],
  );
  const totals = {
    net: sumMinor(details.map((detail) => detail.netMinor)),
    gross: sumMinor(details.flatMap((detail) => detail.grossMinor ?? [])),
  };
  return (
    <fieldset className="mt-6">
      <legend className="text-sm font-medium">Which figure do the books record?</legend>
      <div className="mt-2 flex flex-wrap gap-x-6 gap-y-2">
        {(['net', 'gross'] as const).map((compare) => (
          <label key={compare} className="flex cursor-pointer items-center gap-2 text-sm">
            <input
              type="radio"
              name="compare"
              checked={layout.compare === compare}
              onChange={() => onChange({ compare })}
              className="accent-accent"
            />
            {compare === 'net' ? 'Amount paid, after fees' : 'Sale amount, before fees'}
            <span className="font-mono text-xs text-ink-muted">{formatMinor(totals[compare])}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

/** What the file becomes: totals, first rows, and the lines that are not loaded. */
function Preview({
  result,
  other,
  period,
}: {
  readonly result: ReturnType<typeof readGridWithLayout>;
  readonly other: OtherSide | null;
  readonly period: IsoDate | null;
}) {
  const totals = previewTotals(result);
  const days = result.records.map((record) => record.date).sort();
  const outside = outsidePeriodMessage(days, period);

  return (
    <div className="mt-6 space-y-4">
      {result.errors.length > 0 && (
        <Notice tone="error">
          <p>
            {result.errors.length} row{result.errors.length === 1 ? '' : 's'} cannot be read.
          </p>
          <ul className="mt-2 max-h-48 space-y-0.5 overflow-y-auto font-mono text-[11px]">
            {result.errors.slice(0, LISTED_LINES).map((row, index) => (
              <li key={index}>
                line {row.lineNumber}
                {row.column === undefined ? '' : ` · ${row.column}`}: {row.reason}
              </li>
            ))}
            {result.errors.length > LISTED_LINES && (
              <li>…and {result.errors.length - LISTED_LINES} more</li>
            )}
          </ul>
        </Notice>
      )}

      {result.records.length > 0 && (
        <>
          <TableScroller label="Totals">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs text-ink-muted">
                  <th scope="col" className="py-1 pr-4 font-medium">Totals</th>
                  <th scope="col" className="py-1 pr-4 text-right font-medium">Money in</th>
                  <th scope="col" className="py-1 text-right font-medium">Money out</th>
                </tr>
              </thead>
              <tbody className="font-mono text-xs">
                <tr className="border-t border-rule">
                  <th scope="row" className="py-1.5 pr-4 text-left font-sans font-normal">This file</th>
                  <td className="py-1.5 pr-4 text-right">{formatMinor(totals.inMinor)}</td>
                  <td className="py-1.5 text-right">{formatMinor(totals.outMinor)}</td>
                </tr>
                {other !== null && (
                  <tr className="border-t border-rule">
                    <th scope="row" className="py-1.5 pr-4 text-left font-sans font-normal">
                      {other.name}, already loaded
                    </th>
                    <td className="py-1.5 pr-4 text-right">{formatMinor(other.inMinor)}</td>
                    <td className="py-1.5 text-right">{formatMinor(other.outMinor)}</td>
                  </tr>
                )}
              </tbody>
            </table>
          </TableScroller>

          <p className="text-sm text-ink-muted">
            Dates run from {days[0]} to {days.at(-1)}.
            {totals.withoutReference > 0 &&
              ` ${totals.withoutReference.toLocaleString()} row${totals.withoutReference === 1 ? ' has' : 's have'} no reference, so ${totals.withoutReference === 1 ? 'it' : 'they'} can be suggested but never matched automatically.`}
          </p>

          {outside !== null && <Notice tone="warning">{outside}</Notice>}

          <TableScroller label="First rows as they will be stored">
            <table className="w-full min-w-[32rem] text-sm">
              <caption className="pb-1 text-left text-xs font-medium text-ink-muted">
                First rows, as they will be stored
              </caption>
              <thead>
                <tr className="border-b border-rule text-left text-xs text-ink-muted">
                  <th scope="col" className="py-1 pr-4 font-medium">Reference</th>
                  <th scope="col" className="py-1 pr-4 font-medium">Date</th>
                  <th scope="col" className="py-1 pr-4 text-right font-medium">Amount</th>
                  <th scope="col" className="py-1 font-medium">Description</th>
                </tr>
              </thead>
              <tbody>
                {result.records.slice(0, PREVIEW_ROWS).map((record) => (
                  <tr key={record.id} className="border-b border-rule last:border-0">
                    <td className="py-1.5 pr-4 font-mono text-xs">{record.externalRef || 'none'}</td>
                    <td className="whitespace-nowrap py-1.5 pr-4 font-mono text-xs">{record.date}</td>
                    <td className="whitespace-nowrap py-1.5 pr-4 text-right font-mono text-xs">
                      {formatMinor(record.amountMinor)}
                    </td>
                    <td className="max-w-64 truncate py-1.5 text-ink-muted">{record.description}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableScroller>
        </>
      )}

      {result.records.length === 0 && result.errors.length === 0 && (
        <Notice tone="warning">No transactions were found with these columns.</Notice>
      )}

      {result.skipped.length > 0 && (
        <details className="text-sm">
          <summary className="cursor-pointer">
            {result.skipped.length.toLocaleString()} line{result.skipped.length === 1 ? ' is' : 's are'}{' '}
            left out
          </summary>
          <ul className="mt-2 max-h-48 space-y-0.5 overflow-y-auto font-mono text-[11px] text-ink-muted">
            {result.skipped.slice(0, LISTED_LINES).map((line) => (
              <li key={line.lineNumber}>
                line {line.lineNumber}: {line.reason} ({line.text})
              </li>
            ))}
            {result.skipped.length > LISTED_LINES && (
              <li>…and {result.skipped.length - LISTED_LINES} more</li>
            )}
          </ul>
        </details>
      )}
    </div>
  );
}
