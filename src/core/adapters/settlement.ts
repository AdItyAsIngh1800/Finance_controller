/**
 * Settlement CSV adapter.
 *
 * Converts a payment-processor settlement export into normalized records,
 * carrying the fee breakdown through in the `detail` payload so the engine can
 * verify the settlement identity and the Q&A agent can quote the individual
 * lines.
 *
 * @see docs/DATA_MODEL.md §5 — the settlement detail payload
 * @module
 */

import { isIsoDate } from '../dates';
import { MoneyParseError, ZERO_MINOR, parseMinor, sumMinor, type Minor } from '../money';
import { normalizeRef } from '../refs';
import type { FeeLine, NormalizedRecord, RecordSide, SettlementDetail } from '../types';
import { columnReader, missingColumns, parseCsv, type CsvRow, type CsvTable } from './csv';
import type { AdapterResult, RowError, TableOptions } from './types';

/** Columns without which the file cannot be interpreted at all. */
export const SETTLEMENT_REQUIRED_COLUMNS = ['order_ref', 'txn_date', 'net'] as const;

/**
 * Reads an optional monetary column.
 *
 * Absent and blank come back as `undefined`, not zero: the file has not stated a
 * figure, and the engine must not claim it has. A *present but unparseable*
 * value is an error: silently reading `"N/A"` as nothing would hide a
 * discrepancy.
 */
function optionalAmount(
  read: (row: CsvRow, column: string) => string | undefined,
  row: CsvRow,
  column: string,
  errors: RowError[],
): Minor | undefined {
  const raw = read(row, column);
  if (raw === undefined || raw.trim().length === 0) return undefined;
  try {
    return parseMinor(raw);
  } catch (error) {
    errors.push({
      lineNumber: row.lineNumber,
      column,
      reason: error instanceof MoneyParseError ? error.message : String(error),
    });
    return undefined;
  }
}

/**
 * Parses a settlement CSV into normalized records.
 *
 * @param text - Raw file contents.
 * @param side - Which side of the reconciliation this file represents.
 * @returns Records successfully converted, plus a row-level error for each that
 *   could not be.
 */
export function parseSettlementCsv(text: string, side: RecordSide): AdapterResult {
  let table: CsvTable;
  try {
    table = parseCsv(text);
  } catch (error) {
    return {
      records: [],
      errors: [{ lineNumber: 1, reason: error instanceof Error ? error.message : String(error) }],
    };
  }

  return readSettlementTable(table, side);
}

/**
 * Converts a table in the app's own settlement layout into records.
 *
 * Split from {@link parseSettlementCsv} so a file in some other layout can be
 * rearranged into this one first and then go through exactly the same checks.
 *
 * @param table - Rows under the app's own column names. `compared_amount`, set
 *   only by `columns.ts`, overrides `net` as the figure to reconcile on.
 * @param side - Which side of the reconciliation this file represents.
 * @param options - Differences for a rearranged file.
 * @returns Records converted, plus an error for each row that could not be.
 */
export function readSettlementTable(
  table: CsvTable,
  side: RecordSide,
  options: TableOptions = {},
): AdapterResult {
  const absent = missingColumns(table, SETTLEMENT_REQUIRED_COLUMNS);
  if (absent.length > 0) {
    // Reported once against the header rather than repeated per row: the file
    // has the wrong shape, which is a single problem.
    return {
      records: [],
      errors: [
        {
          lineNumber: 1,
          reason: `missing required column(s): ${absent.join(', ')}. Expected at least ${SETTLEMENT_REQUIRED_COLUMNS.join(', ')}.`,
        },
      ],
    };
  }

  const read = columnReader(table);
  const records: NormalizedRecord[] = [];
  const errors: RowError[] = [];

  for (const row of table.rows) {
    const rowErrorCount = errors.length;

    const externalRef = (read(row, 'order_ref') ?? '').trim();
    if (externalRef.length === 0 && options.allowBlankReference !== true) {
      errors.push({ lineNumber: row.lineNumber, column: 'order_ref', reason: 'reference is empty' });
    }

    const date = (read(row, 'txn_date') ?? '').trim();
    if (!isIsoDate(date)) {
      errors.push({
        lineNumber: row.lineNumber,
        column: 'txn_date',
        reason: `"${date}" is not a valid YYYY-MM-DD date`,
      });
    }

    let netMinor: Minor = ZERO_MINOR;
    const rawNet = (read(row, 'net') ?? '').trim();
    try {
      netMinor = parseMinor(rawNet);
    } catch (error) {
      errors.push({
        lineNumber: row.lineNumber,
        column: 'net',
        reason: error instanceof MoneyParseError ? error.message : String(error),
      });
    }

    const grossMinor = optionalAmount(read, row, 'gross', errors);
    const commission = optionalAmount(read, row, 'commission', errors);
    const gateway = optionalAmount(read, row, 'gateway_fee', errors);
    const refundsMinor = optionalAmount(read, row, 'refunds', errors);
    const chargebacksMinor = optionalAmount(read, row, 'chargebacks', errors);

    // `fees_total` is read as stated rather than derived from the itemised
    // columns. A total that does not equal its parts is exactly the FEE_VARIANCE
    // anomaly the engine exists to catch — recomputing it here would erase the
    // finding before the engine ever saw the file.
    const rawFeesTotal = (read(row, 'fees_total') ?? '').trim();
    const feesMinor =
      rawFeesTotal.length > 0
        ? optionalAmount(read, row, 'fees_total', errors)
        : commission === undefined && gateway === undefined
          ? undefined
          : sumMinor([commission ?? ZERO_MINOR, gateway ?? ZERO_MINOR]);
    const comparedMinor = optionalAmount(read, row, 'compared_amount', errors);

    // Skip constructing a record if this row produced any error.
    if (errors.length > rowErrorCount) continue;

    const [commissionLabel, gatewayLabel] = options.feeLabels ?? [
      'Platform commission',
      'Payment gateway',
    ];
    const feeLines: FeeLine[] = [];
    if (commission) feeLines.push({ label: commissionLabel, amountMinor: commission });
    if (gateway) feeLines.push({ label: gatewayLabel, amountMinor: gateway });

    const detail: SettlementDetail = {
      kind: 'settlement',
      // Left out, not set to undefined, so a stored record reads back the same.
      ...(grossMinor === undefined ? {} : { grossMinor }),
      ...(feesMinor === undefined ? {} : { feesMinor }),
      ...(refundsMinor === undefined ? {} : { refundsMinor }),
      ...(chargebacksMinor === undefined ? {} : { chargebacksMinor }),
      netMinor,
      feeLines,
    };

    records.push({
      // Transient: rows are assigned database identifiers on insert. Retaining
      // the file's own id where present keeps errors traceable back to source.
      id: (read(row, 'record_id') ?? `line-${row.lineNumber}`).trim(),
      side,
      externalRef,
      normalizedRef: normalizeRef(externalRef),
      date,
      amountMinor: comparedMinor ?? netMinor,
      description: (read(row, 'description') ?? '').trim(),
      detail,
    });
  }

  return { records, errors };
}
