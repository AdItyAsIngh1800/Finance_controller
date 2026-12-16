'use client';

/**
 * Suggested matches, waiting for a person.
 *
 * The engine pairs records on its own only when their references agree. Anything
 * weaker is listed here, with both records side by side and the reason it was
 * suggested, and is not counted as reconciled until someone accepts it.
 *
 * Nothing is updated optimistically, unlike the exception statuses below it. An
 * answer moves the run's totals, which the server recounts, so showing the new
 * row before the new totals would put two disagreeing figures on one screen.
 *
 * @see docs/DESIGN.md §S-5
 * @see docs/ARCHITECTURE.md §4
 * @module
 */

import { useState, useTransition } from 'react';
import { answerSuggestions } from '@/app/actions/match-review';
import type { Answer } from '@/lib/review';
import { Button, Card, Notice, SectionHeading, TableScroller } from './ui';

/** One record of a suggestion, already formatted for display. */
export interface RecordView {
  readonly id: string;
  readonly reference: string;
  readonly date: string;
  readonly amount: string;
}

/** A match a person has been asked about, or has answered. */
export interface SuggestionView {
  readonly id: string;
  readonly status: 'suggested' | 'accepted' | 'rejected';
  /** Whether a person made this pair, rather than answering a suggestion. */
  readonly byHand: boolean;
  readonly source: readonly RecordView[];
  readonly ledger: readonly RecordView[];
  /** Ledger amount less source amount, or `null` when they agree. */
  readonly difference: string | null;
  readonly reason: string;
}

/**
 * Suggestions drawn at once.
 *
 * ponytail: answering these brings up the next ones, so no paging controls. Add
 * them if anyone needs to reach the last suggestion before answering the first.
 */
const MAX_SHOWN = 100;

/** What to call each answer once it has been given. */
const ANSWERED_LABEL: Readonly<Record<'accepted' | 'rejected', string>> = {
  accepted: 'Accepted',
  rejected: 'Rejected',
};

/**
 * @param props.suggestions - Every match a person has a say in, largest first.
 */
export function SuggestionList({
  suggestions,
}: {
  readonly suggestions: readonly SuggestionView[];
}) {
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [isSaving, startTransition] = useTransition();

  const waiting = suggestions.filter((row) => row.status === 'suggested');
  const answered = suggestions.filter((row) => row.status !== 'suggested');
  const shown = waiting.slice(0, MAX_SHOWN);
  // Only rows on screen count as chosen, so nothing unseen is ever accepted.
  const chosen = shown.filter((row) => ticked.has(row.id)).map((row) => row.id);

  if (suggestions.length === 0) return null;

  /** Saves one answer about the given matches. The page re-renders with new totals. */
  const answer = (ids: readonly string[], verdict: Answer): void => {
    setError(null);
    startTransition(async () => {
      const result = await answerSuggestions(ids, verdict);
      if (result.ok) setTicked(new Set());
      else setError(result.error);
    });
  };

  const toggle = (id: string): void => {
    setTicked((current) => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  };

  return (
    <section className="mt-10" aria-busy={isSaving}>
      <SectionHeading
        trailing={
          shown.length > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="primary"
                size="sm"
                disabled={isSaving || chosen.length === 0}
                onClick={() => answer(chosen, 'accepted')}
              >
                Accept {chosen.length} selected
              </Button>
              <Button
                size="sm"
                disabled={isSaving || chosen.length === 0}
                onClick={() => answer(chosen, 'rejected')}
              >
                Reject {chosen.length} selected
              </Button>
            </div>
          )
        }
      >
        Suggested matches
        <span className="ml-2 font-mono text-ink">{waiting.length}</span>
      </SectionHeading>
      <p className="prose-measure mt-2 text-sm leading-relaxed text-ink-muted">
        These records look like the same money, but their references do not prove it. They are not
        counted as reconciled until you accept them.
        {waiting.length > shown.length &&
          ` Showing the ${shown.length} largest; answer them to see the rest.`}
      </p>

      {error !== null && (
        <Notice tone="error" className="mt-3">
          {error}
        </Notice>
      )}

      {shown.length > 0 && (
        <Card className="mt-3 overflow-hidden">
          <TableScroller label="Suggested matches">
            <table className="w-full min-w-[56rem] text-sm">
              <thead>
                <tr className="border-b border-rule bg-paper-sunk/60 text-[11px] uppercase tracking-wider text-ink-muted">
                  <th scope="col" className="w-8 py-2 pl-4">
                    <input
                      type="checkbox"
                      aria-label={`Select all ${shown.length} suggestions shown`}
                      checked={chosen.length === shown.length}
                      disabled={isSaving}
                      onChange={() =>
                        setTicked(
                          chosen.length === shown.length
                            ? new Set()
                            : new Set(shown.map((row) => row.id)),
                        )
                      }
                    />
                  </th>
                  <th scope="col" className="px-3 py-2 text-left font-medium">Payment</th>
                  <th scope="col" className="px-3 py-2 text-left font-medium">Ledger</th>
                  <th scope="col" className="px-3 py-2 text-right font-medium">Difference</th>
                  <th scope="col" className="px-3 py-2 text-left font-medium">Why suggested</th>
                  <th scope="col" className="px-3 py-2 text-left font-medium">Your answer</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((row) => (
                  <tr key={row.id} className="border-b border-rule align-top last:border-0">
                    <td className="py-2.5 pl-4">
                      <input
                        type="checkbox"
                        aria-label={`Select ${nameOf(row)}`}
                        checked={ticked.has(row.id)}
                        disabled={isSaving}
                        onChange={() => toggle(row.id)}
                      />
                    </td>
                    <td className="px-3 py-2.5"><Records records={row.source} /></td>
                    <td className="px-3 py-2.5"><Records records={row.ledger} /></td>
                    <td
                      className={`whitespace-nowrap px-3 py-2.5 text-right font-mono ${row.difference === null ? 'text-ink-muted' : 'text-unaccounted'}`}
                    >
                      {row.difference ?? 'None'}
                    </td>
                    <td className="min-w-[14rem] px-3 py-2.5 text-xs leading-relaxed text-ink-muted">
                      {row.reason}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2">
                      <div className="flex gap-2">
                        <Button
                          size="sm"
                          disabled={isSaving}
                          onClick={() => answer([row.id], 'accepted')}
                        >
                          Accept<span className="sr-only"> {nameOf(row)}</span>
                        </Button>
                        <Button
                          variant="quiet"
                          size="sm"
                          disabled={isSaving}
                          onClick={() => answer([row.id], 'rejected')}
                        >
                          Reject<span className="sr-only"> {nameOf(row)}</span>
                        </Button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableScroller>
        </Card>
      )}

      {answered.length > 0 && (
        <details className="mt-3">
          <summary className="cursor-pointer text-sm text-ink-muted">
            {answered.length} already answered
          </summary>
          <Card className="mt-2 overflow-hidden">
            <TableScroller label="Answered matches">
              <table className="w-full min-w-[44rem] text-sm">
                <tbody>
                  {answered.map((row) => (
                    <tr key={row.id} className="border-b border-rule align-top last:border-0">
                      <td className="px-4 py-2.5"><Records records={row.source} /></td>
                      <td className="px-3 py-2.5"><Records records={row.ledger} /></td>
                      <td className="whitespace-nowrap px-3 py-2.5 text-xs text-ink-muted">
                        {row.byHand
                          ? 'Paired by hand'
                          : ANSWERED_LABEL[row.status === 'rejected' ? 'rejected' : 'accepted']}
                      </td>
                      <td className="px-3 py-2 text-right">
                        <Button
                          variant="quiet"
                          size="sm"
                          disabled={isSaving}
                          // A hand-made pair was never a suggestion, so undoing
                          // it takes it apart instead of asking about it again.
                          onClick={() => answer([row.id], row.byHand ? 'rejected' : 'suggested')}
                        >
                          Undo<span className="sr-only"> {nameOf(row)}</span>
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableScroller>
          </Card>
        </details>
      )}
    </section>
  );
}

/** Names a suggestion for a screen reader: the references on each side. */
function nameOf(row: SuggestionView): string {
  const references = (records: readonly RecordView[]): string =>
    records.map((record) => record.reference).join(', ');
  return `${references(row.source)} with ${references(row.ledger)}`;
}

/** One side's records, each with its reference, date and amount. */
function Records({ records }: { readonly records: readonly RecordView[] }) {
  return (
    <ul className="space-y-1">
      {records.map((record) => (
        <li key={record.id} className="whitespace-nowrap font-mono text-xs">
          <span className="text-sm font-medium">{record.reference}</span>
          <span className="block text-ink-muted">
            {record.date} · {record.amount}
          </span>
        </li>
      ))}
    </ul>
  );
}
