'use client';

/**
 * Pairing by hand, inside a contested group.
 *
 * When several records could belong together the engine pairs none of them, and
 * a person has to. Each payment gets a choice of ledger entry; several payments
 * may share one, which is how instalments are recorded.
 *
 * @see docs/DESIGN.md §S-6
 * @module
 */

import { useState, useTransition } from 'react';
import { savePairs } from '@/app/actions/match-review';
import type { RecordView } from './suggestion-list';
import { Button, Notice } from './ui';

/** The records of a contested group that nobody has paired yet. */
export interface GroupView {
  readonly payments: readonly RecordView[];
  readonly entries: readonly RecordView[];
  /** Unpaired records left out because the group is too large to list. */
  readonly omitted: number;
}

/**
 * @param props.exceptionId - The group.
 * @param props.group - Its records still free to pair.
 */
export function PairGroup({
  exceptionId,
  group,
}: {
  readonly exceptionId: string;
  readonly group: GroupView;
}) {
  /** Chosen ledger entry id, by payment id. An empty string is "not chosen". */
  const [choices, setChoices] = useState<Readonly<Record<string, string>>>({});
  const [error, setError] = useState<string | null>(null);
  const [isSaving, startTransition] = useTransition();

  if (group.payments.length === 0 || group.entries.length === 0) return null;

  const paymentsByEntry = new Map<string, string[]>();
  for (const payment of group.payments) {
    const entry = choices[payment.id] ?? '';
    if (entry === '') continue;
    paymentsByEntry.set(entry, [...(paymentsByEntry.get(entry) ?? []), payment.id]);
  }

  const save = (): void => {
    setError(null);
    startTransition(async () => {
      const result = await savePairs(
        exceptionId,
        [...paymentsByEntry].map(([ledgerId, sourceIds]) => ({ ledgerId, sourceIds })),
      );
      if (result.ok) setChoices({});
      else setError(result.error);
    });
  };

  return (
    <fieldset className="mt-5 max-w-2xl" disabled={isSaving}>
      <legend className="text-sm font-medium">Pair by hand</legend>
      <p className="mt-1 text-xs leading-relaxed text-ink-muted">
        Choose the ledger entry each payment settles. Payments can share one if together they add up
        to it. Leave out any you are unsure of.
        {group.omitted > 0 && ` ${group.omitted} more appear once these are paired.`}
      </p>
      <ul className="mt-3 space-y-2">
        {group.payments.map((payment) => (
          <li key={payment.id}>
            <label className="flex flex-wrap items-center gap-x-4 gap-y-1">
              <span className="min-w-[15rem] font-mono text-xs">
                <span className="text-sm font-medium">{payment.reference}</span>
                <span className="block text-ink-muted">
                  {payment.date} · {payment.amount}
                </span>
              </span>
              <select
                value={choices[payment.id] ?? ''}
                onChange={(event) =>
                  setChoices((current) => ({ ...current, [payment.id]: event.target.value }))
                }
                className="select-chevron min-w-0 max-w-full cursor-pointer appearance-none rounded-control border border-rule bg-paper-raised py-1.5 pl-2.5 pr-8 text-xs text-ink shadow-lift-sm"
              >
                <option value="">Not paired</option>
                {group.entries.map((entry) => (
                  <option key={entry.id} value={entry.id}>
                    {entry.reference} · {entry.date} · {entry.amount}
                  </option>
                ))}
              </select>
            </label>
          </li>
        ))}
      </ul>
      {error !== null && (
        <Notice tone="error" className="mt-3">
          {error}
        </Notice>
      )}
      <Button
        variant="primary"
        size="sm"
        className="mt-3"
        disabled={isSaving || paymentsByEntry.size === 0}
        onClick={save}
      >
        Save {paymentsByEntry.size} {paymentsByEntry.size === 1 ? 'pair' : 'pairs'}
      </Button>
    </fieldset>
  );
}
