/**
 * Every reconciliation run, across every dataset (docs/DESIGN.md §S-9).
 *
 * Until now a run could only be reached by opening its dataset first, which
 * meant "what did I last run, and how did it go" required remembering which
 * dataset it was in. Runs are the unit of work this tool produces, so they get
 * a list of their own.
 *
 * Read-only and append-only, like the runs themselves.
 */

import Link from 'next/link';
import { redirect } from 'next/navigation';
import { AppShell } from '@/components/app-sidebar';
import { DatasetFilterBar } from '@/components/dataset-filters';
import { Card, EmptyState, PageShell, SectionHeading, TableScroller } from '@/components/ui';
import { datasetLabel, loadDatasetFilters, type NamedDataset } from '@/lib/clients';
import { createClient, getCurrentUser } from '@/lib/supabase/server';

/** One run, joined to the dataset it belongs to. */
interface RunRow {
  readonly id: string;
  readonly dataset_id: string;
  readonly source_count: number;
  readonly matched_count: number;
  readonly suggested_count: number;
  readonly exception_count: number;
  readonly match_rate: number;
  readonly duration_ms: number;
  readonly created_at: string;
  readonly datasets: NamedDataset & { readonly domain: string };
}

/** Runs listed. Narrowing by client or month reaches the older ones. */
const MAX_LISTED = 100;

export default async function ReconciliationsPage({
  searchParams,
}: {
  readonly searchParams: Promise<Record<string, string | readonly string[] | undefined>>;
}) {
  const user = await getCurrentUser();
  if (user === null) redirect('/signin?next=%2Freconciliations');

  const client = await createClient();
  const filters = await loadDatasetFilters(client, await searchParams);
  // The embedded dataset read is one round trip rather than a second query per
  // run; RLS scopes both sides to the signed-in user.
  const { data, error } = await client
    .from('recon_runs')
    .select(
      'id, dataset_id, source_count, matched_count, suggested_count, exception_count, match_rate, duration_ms, created_at, datasets!inner(name, domain, period, clients(name))',
    )
    .match(filters.match)
    .order('created_at', { ascending: false })
    .limit(MAX_LISTED);
  if (error !== null) throw new Error(`Could not read the runs: ${error.message}`);

  const runs = (data ?? []) as unknown as RunRow[];

  return (
    <AppShell email={user.email}>
      <PageShell width="wide">
        <h1 className="text-2xl font-semibold sm:text-3xl">Reconciliations</h1>
        <p className="prose-measure mt-2 text-sm leading-relaxed text-ink-muted">
          Every run, newest first. Each keeps the records and thresholds it used. Its totals
          change only when you answer a suggested match.
        </p>

        <DatasetFilterBar filters={filters} />

        {runs.length === 0 && (filters.clientId !== null || filters.period !== null) ? (
          <section className="mt-8">
            <EmptyState title="No reconciliations match.">
              Nothing has been run for this client and month. Choose another above.
            </EmptyState>
          </section>
        ) : runs.length === 0 ? (
          <section className="mt-8">
            <EmptyState title="No reconciliations yet.">
              Upload a processor or bank file alongside your ledger on a dataset, then run it. The
              results will collect here.
            </EmptyState>
          </section>
        ) : (
          <section className="mt-8">
            <SectionHeading
              trailing={
                <span className="font-mono text-xs text-ink-muted">
                  {runs.length === MAX_LISTED ? `latest ${MAX_LISTED}` : runs.length}
                </span>
              }
            >
              Runs
            </SectionHeading>
            <Card className="mt-3 overflow-hidden">
              <TableScroller label="All reconciliation runs">
                <table className="w-full min-w-[46rem] text-sm">
                  <thead>
                    <tr className="border-b border-rule bg-paper-sunk/60 text-[11px] uppercase tracking-wider text-ink-muted">
                      <th scope="col" className="px-4 py-2 text-left font-medium">Run</th>
                      <th scope="col" className="px-4 py-2 text-left font-medium">Account</th>
                      <th scope="col" className="px-4 py-2 text-right font-medium">Records</th>
                      <th scope="col" className="px-4 py-2 text-right font-medium">Match rate</th>
                      <th scope="col" className="px-4 py-2 text-right font-medium">Waiting</th>
                      <th scope="col" className="px-4 py-2 text-right font-medium">Exceptions</th>
                      <th scope="col" className="px-4 py-2 text-right font-medium">Took</th>
                    </tr>
                  </thead>
                  <tbody>
                    {runs.map((run) => (
                      <tr
                        key={run.id}
                        className="border-b border-rule transition-colors duration-150 ease-ui last:border-0 hover:bg-paper-sunk/50"
                      >
                        <td className="whitespace-nowrap px-4 py-2">
                          <Link
                            href={`/datasets/${run.dataset_id}/runs/${run.id}`}
                            className="font-mono text-xs underline underline-offset-2"
                          >
                            {run.created_at.slice(0, 16).replace('T', ' ')}
                          </Link>
                        </td>
                        <td className="px-4 py-2">
                          <span className="block max-w-[24rem] truncate">
                            {datasetLabel(run.datasets)}
                          </span>
                          <span className="text-xs text-ink-muted">{run.datasets.domain}</span>
                        </td>
                        <td className="whitespace-nowrap px-4 py-2 text-right font-mono">
                          {run.source_count.toLocaleString('en-IN')}
                        </td>
                        <td className="whitespace-nowrap px-4 py-2 text-right font-mono">
                          {(run.match_rate * 100).toFixed(1)}%
                        </td>
                        <td className="whitespace-nowrap px-4 py-2 text-right font-mono">
                          {run.suggested_count}
                        </td>
                        <td className="whitespace-nowrap px-4 py-2 text-right font-mono">
                          {run.exception_count}
                        </td>
                        <td className="whitespace-nowrap px-4 py-2 text-right font-mono text-xs text-ink-muted">
                          {run.duration_ms} ms
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </TableScroller>
            </Card>
          </section>
        )}
      </PageShell>
    </AppShell>
  );
}
