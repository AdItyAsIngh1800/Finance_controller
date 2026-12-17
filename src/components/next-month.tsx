'use client';

/**
 * Carries an account into the following month (docs/DESIGN.md §S-2).
 *
 * A button until that month exists, then a link to it, so pressing it twice
 * cannot be attempted.
 */

import Link from 'next/link';
import { useState, useTransition } from 'react';
import { startNextMonth } from '@/app/actions/datasets';
import { periodLabel, shiftPeriod } from '@/lib/period';

const CLASSES =
  'rounded-sm text-xs underline underline-offset-2 transition-colors duration-150 ease-ui';

/**
 * @param props.period - The month the account is in now.
 * @param props.nextId - The same account next month, if it has been started.
 */
export function NextMonth({
  datasetId,
  period,
  nextId,
}: {
  readonly datasetId: string;
  readonly period: string;
  readonly nextId: string | null;
}) {
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const month = periodLabel(shiftPeriod(period, 1));

  if (nextId !== null) {
    return (
      <Link href={`/datasets/${nextId}`} className={`${CLASSES} text-ink-muted hover:text-ink`}>
        Open {month}
      </Link>
    );
  }
  return (
    <span>
      <button
        type="button"
        disabled={pending}
        className={`${CLASSES} disabled:opacity-60`}
        onClick={() =>
          startTransition(async () => {
            const result = await startNextMonth(datasetId);
            setError(result.ok ? null : result.error);
          })
        }
      >
        {pending ? 'Starting…' : `Start ${month}`}
      </button>
      {error !== null && (
        <span role="alert" className="mt-1 block text-xs text-unaccounted">
          {error}
        </span>
      )}
    </span>
  );
}
