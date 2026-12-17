'use client';

/**
 * Upload panels and the reconcile control (docs/DESIGN.md §S-3).
 *
 * The two sides are labelled by what they are to the user — what the processor
 * says, and what your books say — rather than by the schema's `source` and
 * `ledger`.
 *
 * A file already in the app's own layout loads at once. Any other opens the
 * column step below the panels, and loads only when the person confirms it.
 *
 * Row-level rejections are shown in full. A file rejected for three bad rows
 * lists all three, because fixing them one upload at a time is the frustration
 * this screen exists to avoid.
 */

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { isAppLayout, type FileLayout, type SavedLayout } from '@/core/adapters/columns';
import { parseGrid } from '@/core/adapters/csv';
import { toMinor } from '@/core/money';
import type { IsoDate, RecordSide } from '@/core/types';
import { isSpreadsheet, readSpreadsheet, type SheetText } from '@/lib/spreadsheet';
import { MAX_UPLOAD_BYTES, MAX_UPLOAD_LABEL } from '@/lib/upload-limit';
import { ColumnMatcher, type OtherSide } from './column-matcher';
import { Button, Card, Notice } from './ui';

/** A row the adapter could not read. */
interface RowError {
  readonly lineNumber: number;
  readonly column?: string;
  readonly reason: string;
}

/** Per-side upload state. */
interface SideState {
  readonly status: 'idle' | 'uploading' | 'done' | 'error';
  readonly message?: string;
  readonly note?: string;
  readonly rows?: readonly RowError[];
}

const IDLE: SideState = { status: 'idle' };

/** A file waiting for its columns to be confirmed. */
interface PendingFile {
  readonly side: RecordSide;
  readonly fileName: string;
  readonly sheets: readonly SheetText[];
}

/** Money in and out of one side, in paise. Text, because JSON has no bigint. */
export interface SideTotals {
  readonly inMinor: string;
  readonly outMinor: string;
}

/** The fields the endpoints answer with. */
interface Reply {
  readonly inserted?: number;
  /** Something to say about a file that loaded, such as rows from another month. */
  readonly note?: string | null;
  readonly status?: string;
  readonly lowConfidenceFields?: string[];
  readonly runId?: string;
  readonly error?: string;
  readonly rows?: RowError[];
}

/**
 * Sends a request and reads the answer, whatever form it takes.
 *
 * A proxy in front of the app can refuse a request in plain text or HTML, and a
 * lost connection gives no answer at all. Either used to leave the panel saying
 * "Reading…" for ever.
 */
async function send(url: string, init: RequestInit): Promise<{ ok: boolean; payload: Reply }> {
  try {
    const response = await fetch(url, { method: 'POST', ...init });
    const payload = (await response.json().catch(() => null)) as Reply | null;
    if (payload !== null) return { ok: response.ok, payload };
    const error =
      response.status === 413
        ? `That file is too large to upload. The limit is ${MAX_UPLOAD_LABEL}.`
        : `The server did not answer properly (${response.status}). Try again.`;
    return { ok: false, payload: { error } };
  } catch {
    return { ok: false, payload: { error: 'Could not reach the server. Check your connection.' } };
  }
}

export function DatasetWorkbench({
  datasetId,
  domain,
  sourceCount,
  ledgerCount,
  totals,
  savedLayouts,
  period,
}: {
  readonly datasetId: string;
  /** Determines whether documents can be read, or only CSV accepted. */
  readonly domain: 'settlement' | 'bank';
  readonly sourceCount: number;
  readonly ledgerCount: number;
  /** What each side already holds, shown beside a new file's totals. */
  readonly totals: Readonly<Partial<Record<RecordSide, SideTotals>>>;
  /** Column choices confirmed before, per side. */
  readonly savedLayouts: Readonly<Record<RecordSide, readonly SavedLayout[]>>;
  /** The month being reconciled, or `null` for a dataset that has none. */
  readonly period: IsoDate | null;
}) {
  // Only settlement statements can be read as documents. Rather than accept a
  // PDF and reject it after upload, the control does not offer one — a file
  // picker that lists a type the server will refuse is a small lie.
  const acceptsDocuments = domain === 'settlement';
  const hint = acceptsDocuments
    ? 'CSV or Excel export, or a PDF or scan to be read'
    : 'CSV or Excel export';
  const router = useRouter();
  const [source, setSource] = useState<SideState>(IDLE);
  const [ledger, setLedger] = useState<SideState>(IDLE);
  const [running, setRunning] = useState(false);
  const [needsReview, setNeedsReview] = useState(false);
  const [runError, setRunError] = useState<string | null>(null);
  const [pending, setPending] = useState<PendingFile | null>(null);

  const titles: Readonly<Record<RecordSide, string>> = {
    source: domain === 'bank' ? 'What the bank says' : 'What the processor says',
    ledger: 'What your books say',
  };

  const setFor = (side: 'source' | 'ledger', state: SideState): void =>
    (side === 'source' ? setSource : setLedger)(state);

  /**
   * Is this a document to be read, rather than a table to be parsed?
   *
   * Routing on content type rather than asking the user to pick means they can
   * drop whatever they have — a CSV export or a scanned advice — and the right
   * thing happens.
   */
  const isDocument = (file: File): boolean =>
    file.type === 'application/pdf' || file.type.startsWith('image/');

  const fail = (side: RecordSide, message: string): void =>
    setFor(side, { status: 'error', message });

  /** Takes a chosen file: straight up if it needs no questions, else to the column step. */
  const choose = async (side: RecordSide, file: File): Promise<void> => {
    setPending(null);
    setFor(side, { status: 'uploading' });
    if (file.size > MAX_UPLOAD_BYTES) {
      fail(side, `That file is larger than ${MAX_UPLOAD_LABEL}. Split it, or export fewer days.`);
      return;
    }
    if (isDocument(file)) {
      await upload(side, file);
      return;
    }
    try {
      const sheets = isSpreadsheet(file.name)
        ? await readSpreadsheet(file)
        : [{ name: file.name, text: await file.text() }];
      const [first] = sheets;
      if (sheets.length === 1 && first !== undefined && isAppLayout(parseGrid(first.text), domain)) {
        await upload(side, asCsv(first.text));
        return;
      }
      setFor(side, IDLE);
      setPending({ side, fileName: file.name, sheets });
    } catch (error) {
      fail(side, error instanceof Error ? error.message : 'That file could not be read.');
    }
  };

  /** Uploads one side: a CSV replaces it outright, a document goes for reading. */
  const upload = async (side: RecordSide, file: File, layout?: FileLayout): Promise<void> => {
    if (file.size > MAX_UPLOAD_BYTES) {
      fail(side, `That sheet is larger than ${MAX_UPLOAD_LABEL} once read. Export fewer days.`);
      return;
    }
    setFor(side, { status: 'uploading' });
    const body = new FormData();
    body.set('datasetId', datasetId);
    body.set('side', side);
    body.set('file', file);
    if (layout !== undefined) body.set('layout', JSON.stringify(layout));

    const document = isDocument(file);
    const { ok, payload } = await send(document ? '/api/extract' : '/api/ingest', { body });

    if (!ok) {
      setFor(side, {
        status: 'error',
        message: payload.error ?? 'Upload failed.',
        ...(payload.rows === undefined ? {} : { rows: payload.rows }),
      });
      return;
    }

    if (document) {
      // An extraction never lands in the ledger directly. Say so plainly, and
      // point at the screen where it can be released.
      const flagged = payload.lowConfidenceFields ?? [];
      setFor(side, {
        status: 'done',
        message:
          payload.status === 'failed'
            ? 'Could not be read. Your ledger was not modified.'
            : payload.status === 'confirmed'
              ? 'Read cleanly and added to the ledger.'
              : flagged.length > 0
                ? `Read, but ${flagged.length} field${flagged.length === 1 ? ' needs' : 's need'} review before it enters the ledger.`
                : (payload.error ?? 'Read, but it needs review before it enters the ledger.'),
      });
      if (payload.status !== 'confirmed') setNeedsReview(true);
      router.refresh();
      return;
    }

    setPending(null);
    setFor(side, {
      status: 'done',
      message: `${payload.inserted ?? 0} records loaded.`,
      // Files in the app's own layout skip the preview, so this is the only
      // place their out-of-month rows are mentioned.
      ...(payload.note ? { note: payload.note } : {}),
    });
    router.refresh();
  };

  /** Runs reconciliation and navigates to the results. */
  const reconcile = async (): Promise<void> => {
    setRunning(true);
    setRunError(null);
    const { ok, payload } = await send('/api/recon/run', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ datasetId }),
    });

    if (!ok || payload.runId === undefined) {
      setRunError(payload.error ?? 'Reconciliation failed.');
      setRunning(false);
      return;
    }
    router.push(`/datasets/${datasetId}/runs/${payload.runId}`);
  };

  const bothSidesLoaded = sourceCount > 0 && ledgerCount > 0;

  /** The other side's totals, to compare a waiting file against. */
  const otherSide = (side: RecordSide): OtherSide | null => {
    const other = side === 'source' ? 'ledger' : 'source';
    const held = totals[other];
    if (held === undefined) return null;
    return {
      name: titles[other],
      inMinor: toMinor(BigInt(held.inMinor)),
      outMinor: toMinor(BigInt(held.outMinor)),
    };
  };
  const pendingState = pending?.side === 'source' ? source : ledger;

  return (
    <div>
      <div className="grid gap-4 md:grid-cols-2">
        <UploadPanel
          title={titles.source}
          hint={hint}
          acceptsDocuments={acceptsDocuments}
          count={sourceCount}
          state={source}
          onFile={(file) => void choose('source', file)}
        />
        <UploadPanel
          title={titles.ledger}
          hint={hint}
          acceptsDocuments={acceptsDocuments}
          count={ledgerCount}
          state={ledger}
          onFile={(file) => void choose('ledger', file)}
        />
      </div>

      {pending !== null && (
        <ColumnMatcher
          // A new file starts the step afresh, with none of the last one's choices.
          key={`${pending.side}-${pending.fileName}`}
          fileName={pending.fileName}
          title={titles[pending.side]}
          domain={domain}
          side={pending.side}
          sheets={pending.sheets}
          saved={savedLayouts[pending.side]}
          other={otherSide(pending.side)}
          period={period}
          busy={pendingState.status === 'uploading'}
          onLoad={(text, layout) => void upload(pending.side, asCsv(text), layout)}
          onCancel={() => setPending(null)}
        />
      )}

      {needsReview && (
        <Notice tone="warning" className="mt-5">
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
            A document is waiting to be reviewed before it can enter the ledger.
            <Link
              href={`/datasets/${datasetId}/review`}
              className="rounded-sm font-medium underline underline-offset-2 transition-opacity duration-150 ease-ui hover:opacity-70"
            >
              Review it
            </Link>
          </span>
        </Notice>
      )}

      <div className="mt-6 flex flex-wrap items-center gap-x-4 gap-y-2">
        <Button
          variant="primary"
          onClick={() => void reconcile()}
          disabled={!bothSidesLoaded || running}
        >
          {running ? 'Reconciling…' : 'Reconcile'}
        </Button>
        {!bothSidesLoaded && (
          // Disabled controls always say why. A greyed-out button with no
          // explanation is a dead end.
          <p className="text-sm text-ink-muted">Load both sides to reconcile.</p>
        )}
      </div>

      {runError !== null && (
        <Notice tone="error" className="mt-4">
          {runError}
        </Notice>
      )}
    </div>
  );
}

/** Wraps CSV text as the file the endpoint expects. */
function asCsv(text: string): File {
  return new File([text], 'upload.csv', { type: 'text/csv' });
}

/** One side's upload panel. */
function UploadPanel({
  title,
  hint,
  acceptsDocuments,
  count,
  state,
  onFile,
}: {
  readonly title: string;
  readonly hint: string;
  readonly acceptsDocuments: boolean;
  readonly count: number;
  readonly state: SideState;
  readonly onFile: (file: File) => void;
}) {
  const busy = state.status === 'uploading';

  return (
    <Card className="flex flex-col p-4 transition-shadow duration-150 ease-ui hover:shadow-lift-md sm:p-5">
      <h3 className="text-sm font-semibold">{title}</h3>
      <p className="mt-0.5 text-xs text-ink-muted">{hint}</p>

      {/*
        The file input is the drop target, stretched over the dashed well and
        made transparent, so the whole area accepts a drag without any drag
        handlers of its own. The browser's own file semantics — keyboard
        activation, drop, the picker — all still apply.
      */}
      <label
        className={`relative mt-4 flex min-h-24 flex-col items-center justify-center rounded-control border border-dashed px-4 py-5 text-center transition-colors duration-150 ease-ui ${
          busy
            ? 'border-rule bg-paper-sunk'
            : 'border-rule-strong bg-paper-sunk/40 hover:border-ink-faint hover:bg-paper-sunk'
        }`}
      >
        <span className="sr-only">
          Choose a {acceptsDocuments ? 'CSV, Excel, PDF or image' : 'CSV or Excel'} file for {title}
        </span>
        <input
          type="file"
          accept={`.csv,.txt,.tsv,text/csv,.xlsx,.xls${acceptsDocuments ? ',application/pdf,image/*' : ''}`}
          disabled={busy}
          onChange={(event) => {
            const file = event.target.files?.[0];
            if (file !== undefined) onFile(file);
            // Choosing the same file again is otherwise not a change, and does nothing.
            event.target.value = '';
          }}
          className="absolute inset-0 h-full w-full cursor-pointer opacity-0 disabled:cursor-not-allowed"
        />
        <span aria-hidden="true" className="text-base text-ink-faint">
          {busy ? '⋯' : '↑'}
        </span>
        <span className="mt-1 text-xs font-medium text-ink">
          {busy ? 'Reading…' : 'Drop a file, or choose one'}
        </span>
        <span className="mt-0.5 font-mono text-[11px] text-ink-muted">
          {count.toLocaleString()} record{count === 1 ? '' : 's'} loaded
        </span>
      </label>

      {state.status === 'error' && (
        <Notice tone="error" className="mt-3">
          <p className="text-xs">{state.message}</p>
          {state.rows !== undefined && state.rows.length > 0 && (
            <ul className="mt-2 space-y-0.5 font-mono text-[11px]">
              {state.rows.slice(0, 8).map((row) => (
                <li key={`${row.lineNumber}-${row.column ?? ''}`}>
                  line {row.lineNumber}
                  {row.column === undefined ? '' : ` · ${row.column}`}: {row.reason}
                </li>
              ))}
              {state.rows.length > 8 && <li>…and {state.rows.length - 8} more</li>}
            </ul>
          )}
        </Notice>
      )}

      {state.status === 'done' && (
        <p className="mt-3 text-xs leading-relaxed text-settled">{state.message}</p>
      )}
      {state.note !== undefined && (
        <Notice tone="warning" className="mt-2">
          <p className="text-xs">{state.note}</p>
        </Notice>
      )}
    </Card>
  );
}
