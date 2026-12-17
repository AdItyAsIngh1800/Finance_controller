/**
 * The month overview: every client's accounts, and what each still needs
 * (docs/DESIGN.md §S-2).
 *
 * Every query on this page runs as the signed-in user, so Row-Level Security —
 * not this component — is what determines which rows come back. The list is
 * unfiltered by `user_id` on purpose: if the policy were wrong, this page would
 * show it rather than hiding it behind a redundant application-level filter.
 */

import Link from 'next/link';
import { revalidatePath } from 'next/cache';
import { PageHeading } from '@/components/app-header';
import { AppShell } from '@/components/app-sidebar';
import { DeleteDataset } from '@/components/delete-dataset';
import { NewDatasetForm } from '@/components/new-dataset-form';
import { NextMonth } from '@/components/next-month';
import { SeedDemo } from '@/components/seed-demo';
import { Card, EmptyState, PageShell, SectionHeading } from '@/components/ui';
import { UrlSelect } from '@/components/url-select';
import type { Domain, IsoDate } from '@/core/types';
import { loadClients, loadPeriods } from '@/lib/clients';
import { datasetStatus, type OverviewRow, type StatusTone } from '@/lib/dataset-status';
import { deleteDatasetFiles } from '@/lib/pipeline';
import {
  parsePeriod,
  periodChoices,
  periodLabel,
  periodParam,
  shiftPeriod,
  todayInIndia,
} from '@/lib/period';
import { fetchAll } from '@/lib/supabase/query';
import { createClient, getCurrentUser } from '@/lib/supabase/server';

/**
 * Deletes a dataset and everything belonging to it.
 *
 * Records, runs, matches and exceptions are removed by the schema's cascading
 * foreign keys. Storage objects are **not** — no cascade reaches the bucket —
 * so uploaded documents are removed explicitly first, and a failure there stops
 * the delete. Carrying on would leave files nobody can see and nobody can delete.
 *
 * RLS scopes the delete to the signed-in user, so a dataset belonging to
 * someone else matches no row rather than raising.
 *
 * @see docs/REQUIREMENTS.md FR-2.4
 */
async function deleteDataset(formData: FormData): Promise<void> {
  'use server';

  const user = await getCurrentUser();
  if (user === null) throw new Error('Not signed in.');

  const datasetId = String(formData.get('datasetId') ?? '');
  if (datasetId.length === 0) throw new Error('A dataset is required.');

  const supabase = await createClient();

  await deleteDatasetFiles(supabase, { userId: user.id, datasetId });

  const { error } = await supabase.from('datasets').delete().eq('id', datasetId);
  if (error !== null) throw new Error(`Could not delete the dataset: ${error.message}`);

  revalidatePath('/datasets');
}

/** What each kind of dataset is called here. */
const TYPE_LABELS: Readonly<Record<Domain, string>> = {
  bank: 'Bank',
  settlement: 'Settlement',
};

const TONE_CLASSES: Readonly<Record<StatusTone, string>> = {
  waiting: 'bg-paper-sunk text-ink-muted',
  action: 'bg-undecided-wash text-undecided',
  done: 'bg-settled-wash text-settled',
};

/** An account's status, linking to the screen where it is dealt with. */
function Status({ row }: { readonly row: OverviewRow }) {
  const status = datasetStatus(row);
  return (
    <Link
      href={status.href}
      className={`inline-block rounded-control px-2 py-1 text-xs font-medium underline-offset-2 hover:underline ${TONE_CLASSES[status.tone]}`}
    >
      {status.label}
    </Link>
  );
}

/** The latest run's match rate, linking to the run. */
function Matched({ row }: { readonly row: OverviewRow }) {
  if (row.run_id === null || row.match_rate === null) {
    return <span className="text-xs text-ink-muted">Not run yet</span>;
  }
  return (
    <Link
      href={`/datasets/${row.dataset_id}/runs/${row.run_id}`}
      className="font-mono text-sm text-accent-strong underline-offset-2 hover:underline"
    >
      {(row.match_rate * 100).toFixed(1)}%
    </Link>
  );
}

/** What can be done to an account from the list. */
function Actions({ row }: { readonly row: OverviewRow }) {
  return (
    <div className="flex flex-wrap items-center justify-end gap-x-4 gap-y-1">
      {row.period !== null && (
        <NextMonth datasetId={row.dataset_id} period={row.period} nextId={row.next_dataset_id} />
      )}
      <DeleteDataset datasetId={row.dataset_id} name={row.account} action={deleteDataset} />
    </div>
  );
}

/**
 * The accounts, one row each.
 *
 * Two renderings of the same rows. A table cannot usefully compress to a phone,
 * so below `md` each row is restated as a card rather than scrolled sideways.
 */
function AccountList({ rows }: { readonly rows: readonly OverviewRow[] }) {
  return (
    <>
      <ul className="mt-3 grid gap-3 md:hidden">
        {rows.map((row) => (
          <li key={row.dataset_id}>
            <Card className="p-4">
              <p className="text-xs text-ink-muted">{row.client_name ?? 'No client'}</p>
              <Link
                href={`/datasets/${row.dataset_id}`}
                className="text-sm font-medium underline-offset-2 hover:underline"
              >
                {row.account}
              </Link>
              <div className="mt-3 flex flex-wrap items-center gap-3">
                <Status row={row} />
                <Matched row={row} />
                <span className="text-xs text-ink-muted">{TYPE_LABELS[row.domain]}</span>
              </div>
              <div className="mt-3 border-t border-rule pt-3">
                <Actions row={row} />
              </div>
            </Card>
          </li>
        ))}
      </ul>

      <Card className="mt-3 hidden overflow-hidden md:block">
        <table className="w-full border-collapse text-sm">
          <thead>
            <tr className="border-b border-rule bg-paper-sunk/60 text-left text-ink-muted">
              <th scope="col" className="px-4 py-2.5 font-medium">Client</th>
              <th scope="col" className="px-4 py-2.5 font-medium">Account</th>
              <th scope="col" className="px-4 py-2.5 font-medium">Type</th>
              <th scope="col" className="px-4 py-2.5 font-medium">Status</th>
              <th scope="col" className="px-4 py-2.5 font-medium">Matched</th>
              <th scope="col" className="px-4 py-2.5 font-medium">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr
                key={row.dataset_id}
                className="border-b border-rule transition-colors duration-150 ease-ui last:border-0 hover:bg-paper-sunk/50"
              >
                <td className="px-4 py-2.5 text-ink-muted">{row.client_name ?? 'No client'}</td>
                <td className="px-4 py-2.5">
                  <Link
                    href={`/datasets/${row.dataset_id}`}
                    className="font-medium underline-offset-2 hover:underline"
                  >
                    {row.account}
                  </Link>
                </td>
                <td className="px-4 py-2.5 text-ink-muted">{TYPE_LABELS[row.domain]}</td>
                <td className="px-4 py-2.5"><Status row={row} /></td>
                <td className="px-4 py-2.5"><Matched row={row} /></td>
                <td className="px-4 py-2.5"><Actions row={row} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
    </>
  );
}

/**
 * The month to open on: last month, since that is the one being closed.
 *
 * If nothing was filed for it, the latest month that has something, so old work
 * is not mistaken for missing work.
 */
function openingPeriod(today: IsoDate, inUse: readonly IsoDate[]): IsoDate {
  const lastMonth = shiftPeriod(today, -1);
  return inUse.includes(lastMonth) ? lastMonth : (inUse[0] ?? lastMonth);
}

export default async function DatasetsPage({
  searchParams,
}: {
  readonly searchParams: Promise<Record<string, string | readonly string[] | undefined>>;
}) {
  const [user, supabase, params] = await Promise.all([getCurrentUser(), createClient(), searchParams]);
  const [clients, inUse] = await Promise.all([loadClients(supabase), loadPeriods(supabase)]);

  const today = todayInIndia();
  const period = parsePeriod(params.month) ?? openingPeriod(today, inUse);
  const periods = periodChoices(today, [...inUse, period]);

  const rows = await fetchAll<OverviewRow>((from, to) =>
    supabase
      .rpc('month_overview', { p_period: period })
      .order('client_name')
      .order('account')
      .order('dataset_id')
      .range(from, to),
  );
  const accounts = rows.filter((row) => row.period !== null);
  /** Made before clients existed. Shown in every month, so they are never lost. */
  const unfiled = rows.filter((row) => row.period === null);
  const done = accounts.filter((row) => datasetStatus(row).tone === 'done').length;
  const month = periodLabel(period);

  const stepClasses =
    'rounded-control border border-rule bg-paper-raised px-2.5 py-1.5 text-xs shadow-lift-sm transition-colors duration-150 ease-ui hover:border-rule-strong';

  return (
    <AppShell email={user?.email}>
      <PageShell width="wide">
        <PageHeading
          title={month}
          description="Every client account for the month, and what each one still needs."
          actions={
            <nav aria-label="Month" className="flex items-center gap-2">
              <Link
                href={`/datasets?month=${periodParam(shiftPeriod(period, -1))}`}
                aria-label="Previous month"
                className={stepClasses}
              >
                ←
              </Link>
              <UrlSelect param="month" label="Month" value={periodParam(period)}>
                {periods.map((choice) => (
                  <option key={choice} value={periodParam(choice)}>
                    {periodLabel(choice)}
                  </option>
                ))}
              </UrlSelect>
              <Link
                href={`/datasets?month=${periodParam(shiftPeriod(period, 1))}`}
                aria-label="Next month"
                className={stepClasses}
              >
                →
              </Link>
            </nav>
          }
        />

        {accounts.length > 0 ? (
          <section className="mt-8">
            <SectionHeading
              trailing={
                <span className="font-mono text-xs text-ink-muted">
                  {done} of {accounts.length} with nothing left to answer
                </span>
              }
            >
              Accounts
            </SectionHeading>
            <AccountList rows={accounts} />
          </section>
        ) : (
          <div className="mt-8">
            <EmptyState
              title={`No accounts for ${month}`}
              {...(inUse.length === 0 ? { action: <SeedDemo /> } : {})}
            >
              {inUse.length === 0
                ? 'Add a client’s account below, then load its statement and books. Or start from prepared data with known discrepancies already planted.'
                : 'Add one below, or open an earlier month and start the next from there.'}
            </EmptyState>
          </div>
        )}

        {/* Open when there is nothing above it, because adding is then the only thing to do. */}
        <details open={accounts.length === 0} className="mt-8">
          <summary className="cursor-pointer text-sm font-medium">Add an account</summary>
          <Card className="mt-3 p-4 sm:p-5">
            <NewDatasetForm clients={clients} periods={periods} period={period} />
          </Card>
        </details>

        {unfiled.length > 0 && (
          <section className="mt-10">
            <SectionHeading>Without a client or month</SectionHeading>
            <p className="mt-1.5 text-sm text-ink-muted">
              Made before accounts had clients. They still open and reconcile as before.
            </p>
            <AccountList rows={unfiled} />
          </section>
        )}
      </PageShell>
    </AppShell>
  );
}
