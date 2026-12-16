'use client';

/**
 * Extraction review — the human gate (docs/DESIGN.md §S-4).
 *
 * This screen is the product's central claim made visible: the model read a
 * document, it was unsure about some of what it read, and nothing enters the
 * ledger until a person says so.
 *
 * Two commitments shape the layout. The document and the extracted fields sit
 * side by side, because verifying a figure means seeing both without switching
 * context. And every field is editable — the reviewer's job is to *correct* a
 * misreading, not merely to approve or reject it wholesale.
 */

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { Button, Card, Notice } from './ui';

/** One extracted value with the model's confidence in it. */
export interface ReviewField {
  readonly name: string;
  readonly label: string;
  readonly value: string;
  readonly confidence: number;
}

/** An extraction awaiting review. */
export interface ReviewItem {
  readonly extractionId: string;
  readonly documentUrl: string | null;
  readonly mimeType: string;
  readonly status: string;
  readonly error: string | null;
  readonly modelId: string | null;
  readonly threshold: number;
  readonly fields: readonly ReviewField[];
}

export function ExtractionReview({ item }: { readonly item: ReviewItem }) {
  const router = useRouter();
  const [values, setValues] = useState<Record<string, string>>(
    Object.fromEntries(item.fields.map((field) => [field.name, field.value])),
  );
  const [saving, setSaving] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const belowThreshold = item.fields.filter((field) => field.confidence < item.threshold);

  const confirm = async (): Promise<void> => {
    setSaving(true);
    setError(null);
    const response = await fetch('/api/extract/confirm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ extractionId: item.extractionId, confirmed: values }),
    });
    const payload = (await response.json()) as { error?: string };
    if (!response.ok) {
      setError(payload.error ?? 'Could not confirm this extraction.');
      setSaving(false);
      return;
    }
    router.refresh();
  };

  /**
   * Discards this extraction.
   *
   * No record is written. Without this a document the model could not read
   * usefully sits in the queue permanently, blocking reconciliation with no way
   * to clear it.
   */
  const discard = async (): Promise<void> => {
    setDiscarding(true);
    setError(null);
    const response = await fetch('/api/extract/reject', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ extractionId: item.extractionId }),
    });
    if (!response.ok) {
      const payload = (await response.json()) as { error?: string };
      setError(payload.error ?? 'Could not discard this extraction.');
      setDiscarding(false);
      return;
    }
    router.refresh();
  };

  if (item.status === 'failed') {
    return (
      <Card className="p-5">
        <h3 className="text-sm font-semibold text-unaccounted">Could not read this document</h3>
        <p className="mt-1 text-sm text-ink-muted">
          {item.error ?? 'The model returned no result.'}
        </p>
        {/* Stated explicitly: the most useful thing a reader can know after a
            failure is that nothing was silently written. */}
        <p className="mt-3 text-sm font-medium">Your ledger was not modified.</p>
        <Button
          size="sm"
          onClick={() => void discard()}
          disabled={discarding}
          className="mt-4"
        >
          {discarding ? 'Discarding…' : 'Discard this document'}
        </Button>
        {error !== null && (
          <Notice tone="error" className="mt-3">
            {error}
          </Notice>
        )}
      </Card>
    );
  }

  return (
    <Card className="overflow-hidden">
      <div className="grid gap-6 p-5 lg:grid-cols-2 lg:gap-8">
        <div>
          <h3 className="eyebrow">Document</h3>
          <div className="mt-2 overflow-hidden rounded-control border border-rule bg-paper-sunk">
            {item.documentUrl === null ? (
              <p className="p-6 text-sm text-ink-muted">Preview unavailable.</p>
            ) : item.mimeType === 'application/pdf' ? (
              <iframe
                src={item.documentUrl}
                title="Uploaded document"
                className="h-[22rem] w-full sm:h-[30rem]"
              />
            ) : (
              // eslint-disable-next-line @next/next/no-img-element -- signed URL from storage, not a static asset
              <img src={item.documentUrl} alt="Uploaded document" className="w-full" />
            )}
          </div>
        </div>

        <div className="min-w-0">
          <h3 className="eyebrow">Extracted fields</h3>

          {/* Why it was held back, when that is not visible in the fields: every
              one of them can read as confident and the total still be wrong. */}
          {item.error !== null && (
            <Notice tone="warning" className="mt-3">
              {item.error}
            </Notice>
          )}

          <div className="mt-2 divide-y divide-rule">
            {item.fields.map((field) => {
              const flagged = field.confidence < item.threshold;
              const percent = Math.round(field.confidence * 100);
              return (
                <label
                  key={field.name}
                  className="grid grid-cols-[5rem_minmax(0,1fr)] items-center gap-x-3 gap-y-2 py-2.5 sm:grid-cols-[5rem_minmax(0,1fr)_5.5rem]"
                >
                  <span className="text-sm text-ink-muted">{field.label}</span>
                  <input
                    value={values[field.name] ?? ''}
                    onChange={(event) =>
                      setValues((current) => ({ ...current, [field.name]: event.target.value }))
                    }
                    className={`min-w-0 rounded-control border px-2.5 py-1.5 font-mono text-sm transition-[border-color] duration-150 ease-ui ${
                      flagged
                        ? 'border-undecided bg-undecided-wash'
                        : 'border-rule bg-paper-raised hover:border-rule-strong'
                    }`}
                  />
                  {/* Confidence as a bar for scanning and a number for judgement —
                      each does one job. The pair sits under the input on a phone,
                      where a third column would squeeze the value itself. */}
                  <span className="col-start-2 flex items-center gap-2 sm:col-start-3">
                    <span className="h-1 flex-1 overflow-hidden rounded-full bg-paper-sunk">
                      <span
                        className={`block h-full rounded-full ${flagged ? 'bg-undecided' : 'bg-settled'}`}
                        style={{ width: `${percent}%` }}
                      />
                    </span>
                    <span className="w-8 shrink-0 text-right font-mono text-[11px] tabular-nums text-ink-muted">
                      {percent}%
                    </span>
                  </span>
                </label>
              );
            })}
          </div>

          {belowThreshold.length > 0 && (
            <Notice tone="warning" className="mt-4">
              {belowThreshold.length} field{belowThreshold.length === 1 ? '' : 's'} below{' '}
              {Math.round(item.threshold * 100)}% confidence. This record is blocked from the
              ledger until you confirm it.
            </Notice>
          )}

          {error !== null && (
            <Notice tone="error" className="mt-3">
              {error}
            </Notice>
          )}

          <div className="mt-5 flex flex-wrap items-center gap-3">
            <Button
              variant="primary"
              onClick={() => void confirm()}
              disabled={saving || discarding}
            >
              {saving ? 'Saving…' : 'Confirm and add to ledger'}
            </Button>
            <Button onClick={() => void discard()} disabled={saving || discarding}>
              {discarding ? 'Discarding…' : 'Discard'}
            </Button>
            {item.modelId !== null && (
              <span className="font-mono text-[11px] text-ink-muted">read by {item.modelId}</span>
            )}
          </div>
        </div>
      </div>
    </Card>
  );
}
