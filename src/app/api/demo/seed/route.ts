/**
 * Seeds a fully-populated demo dataset for the signed-in user.
 *
 * Exists because a demonstration must not depend on a live upload — or a live
 * model call — succeeding at the moment someone is watching. One request
 * creates a dataset, loads both sides, and reconciles, so the walkthrough can
 * begin from results rather than from an upload dialog.
 *
 * Records are generated **in process**, not read from `fixtures/`: that
 * directory is gitignored and does not exist in a deployment. The generators
 * are seeded and pure, so the demo data is identical to what the test suite and
 * the evaluation page score against.
 *
 * There is deliberately no service-role key in this project, so seeding runs as
 * the signed-in user and their RLS policies apply exactly as they would to any
 * other data.
 *
 * @see docs/REQUIREMENTS.md NFR-4.3
 * @module
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { NextResponse } from 'next/server';
import { generateBankDataset } from '@/core/generate/bank';
import { generateSettlementDataset } from '@/core/generate/settlement';
import type { GeneratedDataset } from '@/core/generate/manifest';
import { isDomain } from '@/core/taxonomy';
import type { Domain } from '@/core/types';
import { replaceCsvSide, runReconciliation } from '@/lib/pipeline';
import { createClient, getCurrentUser } from '@/lib/supabase/server';

/** The made-up client that demo data belongs to. */
const DEMO_CLIENT = 'Demo client';

/** The month the generated records start in. Some run into the next. */
const DEMO_PERIOD = '2026-07-01';

/** Account names, as an accountant would write them. */
const DATASET_NAMES: Readonly<Record<Domain, string>> = {
  settlement: 'Processor settlements',
  bank: 'Bank statement',
};

/**
 * Finds a row or adds it.
 *
 * Loading the demo twice reuses the first one: the same account cannot exist
 * twice in a month, and replacing its files gives the same result.
 */
async function findOrAdd(
  client: SupabaseClient,
  table: 'clients' | 'datasets',
  row: Readonly<Record<string, string>>,
): Promise<string> {
  const found = await client.from(table).select('id').match(row).maybeSingle();
  if (found.error !== null) throw new Error(found.error.message);
  if (found.data !== null) return (found.data as { id: string }).id;
  const added = await client.from(table).insert(row).select('id').single();
  if (added.error !== null) throw new Error(added.error.message);
  return (added.data as { id: string }).id;
}

export async function POST(request: Request): Promise<NextResponse> {
  const user = await getCurrentUser();
  if (user === null) return NextResponse.json({ error: 'Not signed in.' }, { status: 401 });

  let domain: Domain = 'settlement';
  try {
    const body = (await request.json()) as { domain?: unknown };
    if (isDomain(body.domain)) domain = body.domain;
  } catch {
    // No body is fine; settlement is the default demo path.
  }

  const dataset: GeneratedDataset =
    domain === 'settlement' ? generateSettlementDataset() : generateBankDataset();

  const client = await createClient();

  let datasetId: string;
  try {
    const clientId = await findOrAdd(client, 'clients', { user_id: user.id, name: DEMO_CLIENT });
    datasetId = await findOrAdd(client, 'datasets', {
      user_id: user.id,
      client_id: clientId,
      name: DATASET_NAMES[domain],
      domain,
      period: DEMO_PERIOD,
    });
  } catch (cause) {
    return NextResponse.json(
      { error: `Could not create the demo: ${cause instanceof Error ? cause.message : String(cause)}` },
      { status: 500 },
    );
  }

  try {
    await replaceCsvSide(client, { datasetId, side: 'source', records: dataset.source });
    await replaceCsvSide(client, { datasetId, side: 'ledger', records: dataset.ledger });
  } catch (cause) {
    return NextResponse.json(
      { error: cause instanceof Error ? cause.message : 'Could not seed records.' },
      { status: 500 },
    );
  }

  try {
    const { runId } = await runReconciliation(client, { datasetId, domain });
    return NextResponse.json({
      datasetId,
      runId,
      sourceRecords: dataset.source.length,
      ledgerRecords: dataset.ledger.length,
      plantedDiscrepancies: dataset.manifest.planted.length,
    });
  } catch (cause) {
    // The dataset and its records exist; only the run failed. Say so precisely
    // rather than implying nothing happened.
    return NextResponse.json(
      {
        error: `Records were seeded but reconciliation failed: ${
          cause instanceof Error ? cause.message : String(cause)
        }`,
        datasetId,
      },
      { status: 500 },
    );
  }
}
