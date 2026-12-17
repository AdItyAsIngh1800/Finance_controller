/**
 * Reading clients, and filtering lists by client and month.
 *
 * Every read runs as the signed-in user, so Row-Level Security decides which
 * clients come back.
 *
 * @see docs/DATA_MODEL.md §4.10
 * @module
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import type { IsoDate } from '@/core/types';
import { parsePeriod, periodLabel } from './period';
import { fetchAll } from './supabase/query';

/** A client, as lists and menus need it. */
export interface ClientOption {
  readonly id: string;
  readonly name: string;
}

/** A dataset joined to its client. Both are null for one made before clients existed. */
export interface NamedDataset {
  readonly name: string;
  readonly period: IsoDate | null;
  readonly clients: { readonly name: string } | null;
}

/** Every client of the signed-in user, by name. */
export async function loadClients(supabase: SupabaseClient): Promise<ClientOption[]> {
  return fetchAll<ClientOption>((from, to) =>
    supabase.from('clients').select('id, name').order('name').order('id').range(from, to),
  );
}

/**
 * Every month that has a dataset, newest first.
 *
 * ponytail: reads one short row per dataset. Make it a database function if a
 * practice reaches tens of thousands.
 */
export async function loadPeriods(supabase: SupabaseClient): Promise<IsoDate[]> {
  const rows = await fetchAll<{ readonly period: IsoDate }>((from, to) =>
    supabase.from('datasets').select('period').not('period', 'is', null).order('id').range(from, to),
  );
  return [...new Set(rows.map((row) => row.period))].sort().reverse();
}

/**
 * Names a dataset in full: `Acme Traders · HDFC current · August 2026`.
 *
 * The account name alone is not enough anywhere outside its own month, because
 * every client has an "HDFC current".
 */
export function datasetLabel(dataset: NamedDataset): string {
  return [
    dataset.clients?.name,
    dataset.name,
    dataset.period === null ? undefined : periodLabel(dataset.period),
  ]
    .filter((part) => part !== undefined)
    .join(' · ');
}

/** The client and month chosen in the URL, and what could be chosen instead. */
export interface DatasetFilters {
  readonly clients: readonly ClientOption[];
  readonly periods: readonly IsoDate[];
  readonly clientId: string | null;
  readonly period: IsoDate | null;
  /** The same choice as column values, for a query that joins `datasets!inner`. */
  readonly match: Readonly<Record<string, string>>;
}

/**
 * Reads `?client=` and `?month=`.
 *
 * A client that is not in the user's own list is ignored rather than sent to the
 * database, so the menu and the rows beneath it always agree.
 */
export async function loadDatasetFilters(
  supabase: SupabaseClient,
  params: Readonly<Record<string, string | readonly string[] | undefined>>,
): Promise<DatasetFilters> {
  const [clients, periods] = await Promise.all([loadClients(supabase), loadPeriods(supabase)]);
  const clientId = clients.find((client) => client.id === params.client)?.id ?? null;
  const period = periods.find((known) => known === parsePeriod(params.month)) ?? null;
  return {
    clients,
    periods,
    clientId,
    period,
    match: {
      ...(clientId === null ? {} : { 'datasets.client_id': clientId }),
      ...(period === null ? {} : { 'datasets.period': period }),
    },
  };
}
