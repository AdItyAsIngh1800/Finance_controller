'use server';

/**
 * Server Actions that create datasets and manage clients.
 *
 * Ownership is not re-checked here: every query runs as the signed-in user, and
 * the database refuses a link to another user's client by itself.
 *
 * Arguments cross the network, so their shape is checked before use.
 *
 * @see docs/DATA_MODEL.md §4.1, §4.10
 * @module
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { revalidatePath } from 'next/cache';
import { isDomain } from '@/core/taxonomy';
import type { Domain, IsoDate } from '@/core/types';
import { parsePeriod, periodLabel, periodParam, shiftPeriod } from '@/lib/period';
import { createClient, getCurrentUser } from '@/lib/supabase/server';

/** The new dataset, or a sentence to show the user. */
export type CreateResult =
  | {
      readonly ok: true;
      readonly datasetId: string;
      readonly clientId: string;
      /** As written in a URL: `2026-08`. */
      readonly month: string;
    }
  | { readonly ok: false; readonly error: string };

/** The longest client name the database accepts. */
const MAX_CLIENT_NAME = 120;

/** Postgres: a unique constraint was broken. */
const DUPLICATE = '23505';
/** Postgres: a foreign key was broken. */
const BROKEN_LINK = '23503';

const refuse = (error: string): { readonly ok: false; readonly error: string } => ({ ok: false, error });

const textOf = (form: FormData, field: string): string => {
  const value = form.get(field);
  return typeof value === 'string' ? value.trim() : '';
};

/** Saves one account for one month, and refreshes the pages that list them. */
async function insertDataset(
  supabase: SupabaseClient,
  row: {
    readonly user_id: string;
    readonly client_id: string;
    readonly name: string;
    readonly domain: Domain;
    readonly period: IsoDate;
  },
): Promise<CreateResult> {
  const { data, error } = await supabase.from('datasets').insert(row).select('id').single();
  if (error !== null) {
    if (error.code === DUPLICATE) {
      return refuse(`“${row.name}” already exists for this client in ${periodLabel(row.period)}.`);
    }
    if (error.code === BROKEN_LINK) return refuse('That client could not be found.');
    return refuse(`Could not create it: ${error.message}`);
  }
  revalidatePath('/', 'layout');
  return {
    ok: true,
    datasetId: (data as { id: string }).id,
    clientId: row.client_id,
    month: periodParam(row.period),
  };
}

/**
 * Creates an account for one month, adding its client first if it is new.
 *
 * `clientId` is empty when `newClient` names a client to add.
 */
export async function createDataset(form: FormData): Promise<CreateResult> {
  const user = await getCurrentUser();
  if (user === null) return refuse('Your session has expired. Sign in again to create this.');

  const name = textOf(form, 'name');
  const domain = textOf(form, 'domain');
  const period = parsePeriod(textOf(form, 'month'));
  const newClient = textOf(form, 'newClient');
  let clientId = textOf(form, 'clientId');

  if (name === '') return refuse('Name the account.');
  if (!isDomain(domain)) return refuse('Choose what kind of account it is.');
  if (period === null) return refuse('Choose a month.');
  if (clientId === '' && newClient === '') return refuse('Choose a client, or name a new one.');
  if (newClient.length > MAX_CLIENT_NAME) {
    return refuse(`A client name can have up to ${MAX_CLIENT_NAME} characters.`);
  }

  const supabase = await createClient();
  if (clientId === '') {
    const { data, error } = await supabase
      .from('clients')
      .insert({ name: newClient })
      .select('id')
      .single();
    if (error !== null) {
      return refuse(
        error.code === DUPLICATE
          ? `You already have a client called “${newClient}”. Choose it from the list.`
          : `Could not add that client: ${error.message}`,
      );
    }
    clientId = (data as { id: string }).id;
  }

  const result = await insertDataset(supabase, {
    user_id: user.id,
    client_id: clientId,
    name,
    domain,
    period,
  });
  // The client may have been added even so, and has to appear in the list.
  if (!result.ok) revalidatePath('/', 'layout');
  return result;
}

/**
 * Creates the same account for the month after.
 *
 * Copies the client, the account name and the type. The new month starts empty:
 * last month's files are not this month's.
 */
export async function startNextMonth(datasetId: string): Promise<CreateResult> {
  const user = await getCurrentUser();
  if (user === null) return refuse('Your session has expired. Sign in again to create this.');
  if (typeof datasetId !== 'string') return refuse('That account could not be found.');

  const supabase = await createClient();
  const { data } = await supabase
    .from('datasets')
    .select('client_id, name, domain, period')
    .eq('id', datasetId)
    .maybeSingle();
  const from = data as {
    client_id: string | null;
    name: string;
    domain: Domain;
    period: IsoDate | null;
  } | null;
  if (from === null || from.client_id === null || from.period === null) {
    return refuse('That account could not be found.');
  }

  return insertDataset(supabase, {
    user_id: user.id,
    client_id: from.client_id,
    name: from.name,
    domain: from.domain,
    period: shiftPeriod(from.period, 1),
  });
}

/**
 * Deletes a client that has no datasets left.
 *
 * The database refuses while any remain, so nothing is removed by this that
 * cannot be typed again.
 */
export async function deleteClient(form: FormData): Promise<void> {
  if ((await getCurrentUser()) === null) throw new Error('Not signed in.');
  const supabase = await createClient();
  const { error } = await supabase.from('clients').delete().eq('id', textOf(form, 'clientId'));
  if (error !== null) {
    throw new Error(
      error.code === BROKEN_LINK
        ? 'This client still has datasets. Delete those first.'
        : `Could not delete the client: ${error.message}`,
    );
  }
  revalidatePath('/', 'layout');
}
