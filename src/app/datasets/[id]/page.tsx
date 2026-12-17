/**
 * Dataset detail — upload both sides and reconcile (docs/DESIGN.md §S-3).
 */

import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { Breadcrumb, PageHeading } from '@/components/app-header';
import { AppShell } from '@/components/app-sidebar';
import { DatasetWorkbench, type SideTotals } from '@/components/dataset-workbench';
import { NextMonth } from '@/components/next-month';
import { Card, PageShell, SectionHeading } from '@/components/ui';
import { readLayout, type SavedLayout } from '@/core/adapters/columns';
import type { RecordSide } from '@/core/types';
import { type NamedDataset } from '@/lib/clients';
import { periodLabel, periodParam, shiftPeriod } from '@/lib/period';
import { createClient, getCurrentUser } from '@/lib/supabase/server';

/** A previous run, as listed. */
interface RunRow {
  readonly id: string;
  readonly created_at: string;
  readonly match_rate: number;
  readonly suggested_count: number;
  readonly exception_count: number;
}

export default async function DatasetPage({
  params,
}: {
  readonly params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const [client, user] = await Promise.all([createClient(), getCurrentUser()]);
  // Defence in depth. The proxy already keeps signed-out visitors off this
  // route, but Next's own documentation is explicit that proxy is an optimistic
  // check rather than an authorization boundary — and the proxy silently did
  // not run in development until 3 September 2026, which is exactly the class
  // of failure this guard exists for. RLS is the layer beneath both.
  if (user === null) redirect('/signin?next=%2Fdatasets');


  // RLS scopes this to the signed-in user, so a dataset belonging to someone
  // else is indistinguishable from one that does not exist — which is exactly
  // what it should be.
  const { data: dataset } = await client
    .from('datasets')
    .select('id, name, domain, currency, client_id, period, clients(name)')
    .eq('id', id)
    .maybeSingle();

  if (dataset === null) notFound();
  const record = dataset as unknown as NamedDataset & {
    readonly id: string;
    readonly domain: string;
    readonly currency: string;
    readonly client_id: string | null;
  };

  const [
    { count: sourceCount },
    { count: ledgerCount },
    { data: runs },
    { data: sideTotals },
    { data: layouts },
    { data: next },
  ] = await Promise.all([
    client.from('source_records').select('id', { count: 'exact', head: true }).eq('dataset_id', id).is('superseded_at', null),
    client.from('ledger_entries').select('id', { count: 'exact', head: true }).eq('dataset_id', id).is('superseded_at', null),
    client
      .from('recon_runs')
      .select('id, created_at, match_rate, suggested_count, exception_count')
      .eq('dataset_id', id)
      .order('created_at', { ascending: false })
      .limit(5),
    client.rpc('dataset_side_totals', { p_dataset_id: id }),
    client
      .from('column_layouts')
      .select('side, header_key, layout')
      .eq('domain', record.domain)
      .order('updated_at', { ascending: false })
      // ponytail: the latest 200 are plenty for one practice's banks. Look up by
      // heading instead if anyone collects more.
      .limit(200),
    // The same account next month, if it has been started. `ilike` would treat
    // % and _ in a name as wildcards, so names are compared below instead.
    record.client_id === null || record.period === null
      ? { data: null }
      : client
          .from('datasets')
          .select('id, name')
          .eq('client_id', record.client_id)
          .eq('domain', record.domain)
          .eq('period', shiftPeriod(record.period, 1)),
  ]);
  const nextId =
    ((next ?? []) as { id: string; name: string }[]).find(
      (other) => other.name.toLowerCase() === record.name.toLowerCase(),
    )?.id ?? null;

  const totals: Partial<Record<RecordSide, SideTotals>> = {};
  for (const row of (sideTotals ?? []) as { side: RecordSide; in_minor: string; out_minor: string }[]) {
    totals[row.side] = { inMinor: row.in_minor, outMinor: row.out_minor };
  }
  const savedLayouts: Record<RecordSide, SavedLayout[]> = { source: [], ledger: [] };
  for (const row of (layouts ?? []) as { side: RecordSide; header_key: string; layout: unknown }[]) {
    // Checked on the way out too: an older version of the app may have saved it.
    const layout = readLayout(row.layout);
    if (layout !== null) savedLayouts[row.side].push({ key: row.header_key, layout });
  }

  const history = (runs ?? []) as RunRow[];

  return (
    <AppShell email={user?.email}>
      <PageShell width="wide">
        <Breadcrumb
          items={[
            {
              label: record.period === null ? 'Overview' : periodLabel(record.period),
              href:
                record.period === null ? '/datasets' : `/datasets?month=${periodParam(record.period)}`,
            },
            ...(record.clients === null ? [] : [{ label: record.clients.name }]),
            { label: record.name },
          ]}
        />

        <div className="mt-3">
          <PageHeading
            title={record.name}
            description={
              <span className="inline-flex flex-wrap items-center gap-2">
                {record.clients !== null && record.period !== null && (
                  <span className="mr-1">
                    {record.clients.name}, {periodLabel(record.period)}
                  </span>
                )}
                <span className="rounded-control border border-rule bg-paper-sunk px-2 py-0.5 font-mono text-[11px] uppercase tracking-wider text-ink-muted">
                  {record.domain}
                </span>
                <span className="rounded-control border border-rule bg-paper-sunk px-2 py-0.5 font-mono text-[11px] uppercase tracking-wider text-ink-muted">
                  {record.currency}
                </span>
              </span>
            }
            {...(record.period === null
              ? {}
              : {
                  actions: (
                    <NextMonth datasetId={record.id} period={record.period} nextId={nextId} />
                  ),
                })}
          />
        </div>

        <div className="mt-8">
          <DatasetWorkbench
            datasetId={record.id}
            domain={record.domain === 'bank' ? 'bank' : 'settlement'}
            sourceCount={sourceCount ?? 0}
            ledgerCount={ledgerCount ?? 0}
            totals={totals}
            savedLayouts={savedLayouts}
            period={record.period}
          />
        </div>

        {history.length > 0 && (
          <section className="mt-12">
            <SectionHeading>Previous runs</SectionHeading>
            <Card className="mt-3 overflow-hidden">
              <ul>
                {history.map((run) => (
                  <li key={run.id} className="border-b border-rule last:border-0">
                    <Link
                      href={`/datasets/${record.id}/runs/${run.id}`}
                      className="flex flex-wrap items-baseline gap-x-6 gap-y-1 px-4 py-3 text-sm transition-colors duration-150 ease-ui hover:bg-paper-sunk/60"
                    >
                      <span className="font-mono text-xs text-ink-muted">
                        {run.created_at.slice(0, 16).replace('T', ' ')}
                      </span>
                      <span className="font-mono font-medium">
                        {(run.match_rate * 100).toFixed(1)}%
                      </span>
                      <span className="text-ink-muted">
                        {run.exception_count} exception{run.exception_count === 1 ? '' : 's'}
                        {run.suggested_count > 0 && ` · ${run.suggested_count} waiting for you`}
                      </span>
                      <span
                        aria-hidden="true"
                        className="ml-auto text-ink-faint transition-transform duration-150 ease-ui"
                      >
                        →
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            </Card>
          </section>
        )}
      </PageShell>
    </AppShell>
  );
}
