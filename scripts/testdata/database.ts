/**
 * Runs the large datasets through a real database.
 *
 * Covers what `check.ts` cannot: saving, counting, remembering answers, two
 * requests at once, and keeping one user's data from another.
 *
 * Only ever talks to a Supabase on this machine. It creates throwaway users and
 * thousands of rows, so it refuses any other address.
 *
 * Usage: see "The database checks" in scripts/testdata/README.md.
 *
 * @module
 */

import { createServerClient } from '@supabase/ssr';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { addDays } from '../../src/core/dates';
import type { Match } from '../../src/core/types';
import {
  ingestCsv,
  RECORD_COLUMNS,
  replaceCsvSide,
  runReconciliation,
  type RecordRow,
  type RunSummary,
} from '../../src/lib/pipeline';
import { decideMatches, pairByHand } from '../../src/lib/review';
import { createSupabaseDataSource } from '../../src/lib/recon-source';
import { fetchAll, fetchByIds } from '../../src/lib/supabase/query';
import { bankYear } from './datasets/bank';
import { instalments, samePrice } from './datasets/matching';
import { razorpayMonth } from './datasets/razorpay';
import { money, toCsv } from './files';
import { judge } from './judge';
import { KNOWN_ISSUES } from './known-issues';
import { render, type Happening, type Line, type TestDataset, type TestFile } from './model';
import { bankRecordsAsWritten, readAsUser, type Reading } from './reader';

/** Prints a line. */
const say = (text = ''): void => void process.stdout.write(`${text}\n`);

const url = process.env.TESTDATA_SUPABASE_URL ?? 'http://127.0.0.1:54321';
const key = process.env.TESTDATA_SUPABASE_KEY ?? '';
/** The app running against the same local database. Pages are skipped without it. */
const appUrl = process.env.TESTDATA_APP_URL;

/** Is this address on this machine? */
const isLocal = (address: string): boolean => ['127.0.0.1', 'localhost'].includes(new URL(address).hostname);

const totals = { ok: 0, known: 0, failed: 0 };
const stillHappening = new Set<string>();

/** Runs one check and prints how it went. A thrown error is a failure. */
async function check(name: string, title: string, body: () => Promise<string | void>): Promise<void> {
  const started = performance.now();
  let problem: string | null = null;
  let note = '';
  try {
    note = (await body()) ?? '';
  } catch (error) {
    problem = error instanceof Error ? error.message : String(error);
  }
  const seconds = ((performance.now() - started) / 1_000).toFixed(1);
  const known = KNOWN_ISSUES[`database/${name}`];
  if (problem === null) {
    totals.ok += 1;
    say(`  ok     ${title}${note === '' ? '' : `: ${note}`}  (${seconds} s)`);
    return;
  }
  if (known === undefined) totals.failed += 1;
  else {
    totals.known += 1;
    stillHappening.add(`database/${name}`);
  }
  say(`  ${known === undefined ? 'FAIL ' : 'known'}  ${title}  (${seconds} s)`);
  say(`           ${problem.slice(0, 260)}`);
  if (known !== undefined) say(`           known issue: ${known}`);
}

/** Fails unless two values print the same. */
function same(what: string, got: unknown, wanted: unknown): void {
  if (JSON.stringify(got) !== JSON.stringify(wanted)) {
    throw new Error(`${what}: got ${JSON.stringify(got)}, expected ${JSON.stringify(wanted)}`);
  }
}

/** Signs up a throwaway user and returns a client acting as them. */
async function newUser(): Promise<{ client: SupabaseClient; id: string }> {
  const client = createClient(url, key, { auth: { persistSession: false } });
  const { data, error } = await client.auth.signUp({
    email: `testdata-${crypto.randomUUID()}@example.com`,
    password: crypto.randomUUID(),
  });
  if (error !== null || data.user === null || data.session === null) {
    throw new Error(`Could not sign up a test user: ${error?.message ?? 'email confirmation is on'}`);
  }
  return { client, id: data.user.id };
}

/** A run's stored totals. */
interface Totals {
  readonly source_count: number;
  readonly matched_count: number;
  readonly suggested_count: number;
  readonly exception_count: number;
}

/** Reads a run's stored totals. */
async function totalsOf(client: SupabaseClient, runId: string): Promise<Totals> {
  const { data, error } = await client
    .from('recon_runs')
    .select('source_count, matched_count, suggested_count, exception_count')
    .eq('id', runId)
    .single();
  if (error !== null) throw new Error(error.message);
  return data as Totals;
}

/** A stored match. */
interface StoredMatch {
  readonly id: string;
  readonly status: Match['status'];
  readonly source_record_ids: string[];
  readonly ledger_entry_ids: string[];
}

/** Reads every match of a run. */
const matchesOf = (client: SupabaseClient, runId: string): Promise<StoredMatch[]> =>
  fetchAll<StoredMatch>((from, to) =>
    client
      .from('matches')
      .select('id, status, source_record_ids, ledger_entry_ids')
      .eq('recon_run_id', runId)
      .order('id')
      .range(from, to),
  );

/** Recounts a run from its rows, to compare with the totals stored on it. */
async function recount(client: SupabaseClient, runId: string): Promise<Omit<Totals, 'source_count'>> {
  const matches = await matchesOf(client, runId);
  const exceptions = await fetchAll<{ id: string }>((from, to) =>
    client
      .from('exceptions').select('id').eq('recon_run_id', runId).eq('active', true)
      .order('id').range(from, to),
  );
  const rows = (statuses: readonly string[]): number =>
    matches
      .filter((match) => statuses.includes(match.status))
      .reduce((total, match) => total + match.source_record_ids.length, 0);
  return {
    matched_count: rows(['auto', 'accepted']),
    suggested_count: rows(['suggested']),
    exception_count: exceptions.length,
  };
}

/** Fails if the totals on a run are not what its rows add up to. */
async function checkTotals(client: SupabaseClient, runId: string): Promise<Totals> {
  const stored = await totalsOf(client, runId);
  const counted = await recount(client, runId);
  same(
    'run totals',
    [stored.matched_count, stored.suggested_count, stored.exception_count],
    [counted.matched_count, counted.suggested_count, counted.exception_count],
  );
  return stored;
}

/** Loads one side, going around the reader if it refuses the file (a known issue). */
async function load(
  client: SupabaseClient,
  datasetId: string,
  dataset: TestDataset,
  side: 'source' | 'ledger',
  reading: Reading,
): Promise<number> {
  if (reading.text === null) {
    const { records } = bankRecordsAsWritten(dataset[side], side);
    return replaceCsvSide(client, { datasetId, side, records });
  }
  const { inserted, errors } = await ingestCsv(client, {
    datasetId,
    domain: dataset.domain,
    side,
    text: reading.text,
    ...(reading.layout === null ? {} : { layout: reading.layout }),
  });
  if (errors.length > 0) throw new Error(`line ${errors[0]?.lineNumber}: ${errors[0]?.reason}`);
  return inserted;
}

/** Creates an empty dataset. */
async function createDataset(
  user: { client: SupabaseClient; id: string },
  name: string,
  domain: string,
): Promise<string> {
  const { data, error } = await user.client
    .from('datasets')
    .insert({ user_id: user.id, name, domain })
    .select('id')
    .single();
  if (error !== null) throw new Error(error.message);
  return (data as { id: string }).id;
}

/** Takes one dataset through loading, answering, running again and replacing. */
async function wholeCycle(
  user: { client: SupabaseClient; id: string },
  dataset: TestDataset,
): Promise<{ datasetId: string; runId: string }> {
  const { client } = user;
  const named = (step: string): string => `${dataset.name}-${step}`;
  say(`\n${dataset.name}`);
  const datasetId = await createDataset(user, dataset.name, dataset.domain);
  const readings = {
    source: await readAsUser(dataset.source, dataset.domain, 'source'),
    ledger: await readAsUser(dataset.ledger, dataset.domain, 'ledger'),
  };
  const asWritten = {
    source: readings.source.text === null ? bankRecordsAsWritten(dataset.source, 'source') : readings.source,
    ledger: readings.ledger.text === null ? bankRecordsAsWritten(dataset.ledger, 'ledger') : readings.ledger,
  };
  const offline = {
    source: asWritten.source.records,
    ledger: asWritten.ledger.records,
    lineOf: new Map([...asWritten.source.lineOf, ...asWritten.ledger.lineOf]),
  };
  const loadBoth = async (): Promise<string> => {
    const counts: number[] = [];
    for (const side of ['source', 'ledger'] as const) {
      counts.push(await load(client, datasetId, dataset, side, readings[side]));
    }
    same('rows saved', counts, [dataset.source.lineAt.size, dataset.ledger.lineAt.size]);
    return `${counts.join(' and ')} rows`;
  };

  await check(named('load'), 'both files are saved in full', loadBoth);
  await check(named('side-totals'), 'the totals shown beside each file are right', async () => {
    const { data, error } = await client.rpc('dataset_side_totals', { p_dataset_id: datasetId });
    if (error !== null) throw new Error(error.message);
    const sums = JSON.stringify(data);
    for (const side of ['source', 'ledger'] as const) {
      const lines = [...dataset[side].lineAt.values()];
      const moneyIn = lines.reduce((total, { amount }) => (amount > 0n ? total + amount : total), 0n);
      if (!sums.includes(`${moneyIn}`)) throw new Error(`money in for ${side} should be ${moneyIn}; got ${sums}`);
    }
  });

  let first: RunSummary | null = null;
  await check(named('run'), 'a run is saved with totals that match its rows', async () => {
    first = await runReconciliation(client, { datasetId, domain: dataset.domain });
    const stored = await checkTotals(client, first.runId);
    const { stats } = first.result;
    same(
      'stored against computed',
      [stored.source_count, stored.matched_count, stored.suggested_count, stored.exception_count],
      [stats.sourceCount, stats.matchedCount, stats.suggestedCount, stats.exceptionCount],
    );
    return `${stats.matchedCount} matched, ${stats.suggestedCount} suggested, ${stats.exceptionCount} findings`;
  });
  if (first === null) throw new Error('No run to continue with.');
  const { runId } = first as RunSummary;

  // Which lines truly belong together, found by what each stored row says.
  const happeningOf = new Map<string, Happening>();
  const contentOf = ({ ref, date, amount }: Line): string => [ref.trim(), date, amount].join('|');
  for (const { happenings } of dataset.scenarios) {
    for (const happening of happenings) {
      for (const line of [...happening.source, ...happening.ledger]) happeningOf.set(contentOf(line), happening);
    }
  }
  const suggested = (await matchesOf(client, runId)).filter((match) => match.status === 'suggested');
  const rowsOf = async (table: string, ids: readonly string[]) =>
    new Map(
      (await fetchByIds<RecordRow>(ids, (batch) => client.from(table).select(RECORD_COLUMNS).in('id', batch))).map(
        (row) => [row.id, happeningOf.get([row.external_ref, row.txn_date, row.amount_minor].join('|'))],
      ),
    );
  const truth = new Map([
    ...(await rowsOf('source_records', suggested.flatMap((match) => match.source_record_ids))),
    ...(await rowsOf('ledger_entries', suggested.flatMap((match) => match.ledger_entry_ids))),
  ]);
  const isRight = (match: StoredMatch): boolean =>
    new Set([...match.source_record_ids, ...match.ledger_entry_ids].map((id) => truth.get(id))).size === 1;
  const right = suggested.filter(isRight).map(({ id }) => id);
  const wrong = suggested.filter((match) => !isRight(match)).map(({ id }) => id);

  // If this lookup were wrong, every later check would answer wrongly and still pass.
  const expected = judge(
    {
      domain: dataset.domain,
      ...offline,
    },
    dataset.scenarios,
  );
  await check(named('same-as-offline'), 'suggestions are the same as without a database', async () => {
    same('right and wrong', [right.length, wrong.length], [expected.rightSuggestions, expected.wrongSuggestions]);
  });

  let answered: Totals | null = null;
  await check(named('answer'), 'answering every suggestion keeps the totals right', async () => {
    const before = await totalsOf(client, runId);
    if (right.length > 0) await decideMatches(client, right, 'accepted');
    if (wrong.length > 0) await decideMatches(client, wrong, 'rejected');
    answered = await checkTotals(client, runId);
    same('questions left', answered.suggested_count, 0);
    if (right.length > 0 && answered.matched_count <= before.matched_count) throw new Error('nothing was added');
    return `${right.length} accepted, ${wrong.length} rejected`;
  });
  await check(named('undo'), 'taking an answer back and giving it again changes nothing', async () => {
    const [id] = right;
    if (id === undefined) return 'nothing to take back';
    await decideMatches(client, [id], 'suggested');
    same('questions after taking one back', (await checkTotals(client, runId)).suggested_count > 0, true);
    await decideMatches(client, [id], 'accepted');
    same('totals', await totalsOf(client, runId), answered);
  });
  await check(named('run-again'), 'a second run remembers every answer', async () => {
    const { runId: again } = await runReconciliation(client, { datasetId, domain: dataset.domain });
    same('totals', await checkTotals(client, again), answered);
  });
  await check(named('upload-again'), 'uploading the same files again remembers every answer', async () => {
    await loadBoth();
    const { runId: again } = await runReconciliation(client, { datasetId, domain: dataset.domain });
    same('totals', await checkTotals(client, again), answered);
  });
  await check(named('old-run'), 'the first run can still show the rows it used', async () => {
    const ids = (await matchesOf(client, runId)).flatMap((match) => match.source_record_ids);
    const rows = await fetchByIds<{ id: string }>(ids, (batch) =>
      client.from('source_records').select('id').in('id', batch),
    );
    same('rows found', rows.length, new Set(ids).size);
  });
  return { datasetId, runId };
}

/** Most a page may send. Larger than this is slow to open on a phone or a weak line. */
const MAX_PAGE_BYTES = 5 * 1_048_576;

/**
 * Uploads, runs and opens pages through the app itself.
 *
 * Signs up its own throwaway user and keeps that user's cookies in memory, the
 * way a browser would.
 */
async function checkPages(app: string): Promise<void> {
  say('\nthrough the app');
  const jar = new Map<string, string>();
  const client = createServerClient(url, key, {
    cookies: {
      getAll: () => [...jar].map(([name, value]) => ({ name, value })),
      setAll: (cookies) => cookies.forEach(({ name, value }) => jar.set(name, value)),
    },
  });
  const { data } = await client.auth.signUp({
    email: `testdata-${crypto.randomUUID()}@example.com`,
    password: crypto.randomUUID(),
  });
  if (data.user === null) throw new Error('Could not sign up a user for the app.');
  const user = { client, id: data.user.id };
  const request = (path: string, init: RequestInit = {}): Promise<Response> =>
    fetch(new URL(path, app), {
      ...init,
      redirect: 'manual',
      headers: { ...init.headers, cookie: [...jar].map(([name, value]) => `${name}=${value}`).join('; ') },
    });
  // The first request compiles the page in development, which is not the app's speed.
  await request('/datasets');

  /** Opens a page and reports its size. */
  const open = async (path: string): Promise<string> => {
    const started = performance.now();
    const response = await request(path);
    const html = await response.text();
    same('status', response.status, 200);
    const seconds = ((performance.now() - started) / 1_000).toFixed(1);
    const megabytes = (html.length / 1_048_576).toFixed(1);
    if (html.length > MAX_PAGE_BYTES) throw new Error(`the page is ${megabytes} MB and took ${seconds} s`);
    return `${megabytes} MB in ${seconds} s`;
  };
  /** Uploads one side as the Load button does. */
  const upload = async (datasetId: string, side: string, text: string, layout: unknown): Promise<Response> => {
    const form = new FormData();
    form.set('datasetId', datasetId);
    form.set('side', side);
    form.set('file', new File([text], `${side}.csv`, { type: 'text/csv' }));
    if (layout !== null) form.set('layout', JSON.stringify(layout));
    return request('/api/ingest', { method: 'POST', body: form });
  };

  for (const dataset of [razorpayMonth(), samePrice(), instalments(), unmatched(10_000)]) {
    const datasetId = await createDataset(user, dataset.name, dataset.domain);
    let runId = '';
    await check(`page-${dataset.name}-load`, `${dataset.name} uploads and runs`, async () => {
      for (const side of ['source', 'ledger'] as const) {
        const { text, layout } = await readAsUser(dataset[side], dataset.domain, side);
        if (text === null) throw new Error('the file was refused');
        const response = await upload(datasetId, side, text, layout);
        same(`${side} upload`, [response.status, await response.json()], [200, { inserted: dataset[side].lineAt.size }]);
      }
      const response = await request('/api/recon/run', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ datasetId }),
      });
      same('run', response.status, 200);
      runId = ((await response.json()) as { runId: string }).runId;
    });
    await check(`page-${dataset.name}-dataset`, `${dataset.name}: dataset page opens`, () => open(`/datasets/${datasetId}`));
    await check(`page-${dataset.name}-run`, `${dataset.name}: run page opens`, () => open(`/datasets/${datasetId}/runs/${runId}`));
  }
  await check('page-refuse', 'the server refuses a bad layout, a stranger’s dataset and a large file', async () => {
    const mine = await createDataset(user, 'refusals', 'bank');
    same('bad layout', (await upload(mine, 'source', 'a,b\n1,2', { headerLine: -1 })).status, 400);
    same('unknown dataset', (await upload(crypto.randomUUID(), 'source', 'a,b\n1,2', null)).status, 404);
    same('large file', (await upload(mine, 'source', 'x'.repeat(4 * 1_048_576 + 1), null)).status, 413);
  });
}

/** Two files in which nothing matches, so the run is as large as it can be. */
function unmatched(size: number): TestDataset {
  const file = (side: 'source' | 'ledger'): TestFile => {
    const { rows, headerLine, lineAt } = render(
      Array.from({ length: size }, (_, n): Line => ({
        ref: `${side === 'source' ? 'BK' : 'GL'}${(n * 7919) % 1_000_003}`,
        date: addDays('2026-01-01', n % 336),
        // One side is even and the other odd, so no two amounts coincide.
        amount: BigInt(100_000 + n * 700 + ((n * 2 + (side === 'source' ? 0 : 1)) % 100)),
        text: 'UPI payment',
      })),
      {
        headings: ['Date', 'Reference', 'Description', 'Amount'],
        row: ({ ref, date, text, amount }) => [date, ref, text, money(amount)],
      },
    );
    return {
      name: `${side}.csv`, bytes: toCsv(rows), headerLine, lineAt,
      choices: {
        references: ['Reference'],
        columns: { date: 'Date', amount: 'Amount', narration: 'Description' },
        amountStyle: 'single',
      },
    };
  };
  return {
    name: `unmatched-${size}`, domain: 'bank', about: 'Nothing matches.', scenarios: [],
    source: file('source'), ledger: file('ledger'),
  };
}

/** Runs every database check. */
async function main(): Promise<void> {
  const remote = [url, ...(appUrl === undefined ? [] : [appUrl])].find((address) => !isLocal(address));
  if (remote !== undefined) {
    say(`Refusing to run against ${remote}. These checks are for this machine only.`);
    process.exitCode = 1;
    return;
  }
  if (key === '') {
    say('Set TESTDATA_SUPABASE_KEY to the local publishable key. See scripts/testdata/README.md.');
    process.exitCode = 1;
    return;
  }
  const owner = await newUser();
  const stranger = await newUser();
  const { client } = owner;

  const shop = await wholeCycle(owner, razorpayMonth());
  await wholeCycle(owner, bankYear());
  await wholeCycle(owner, instalments());
  const crowd = await wholeCycle(owner, samePrice());

  say('\ncorrecting mistakes');
  await check('undo-automatic', 'a person can undo an automatic match that is wrong', async () => {
    const automatic = (await matchesOf(client, shop.runId)).find((match) => match.status === 'auto');
    if (automatic === undefined) throw new Error('there is no automatic match to undo');
    await decideMatches(client, [automatic.id], 'rejected');
  });
  await check('pair-by-hand', 'pairing one of two copies by hand keeps the totals right', async () => {
    const { data } = await client
      .from('exceptions')
      .select('id, source_record_ids, ledger_entry_ids')
      .eq('recon_run_id', shop.runId).eq('type', 'DUPLICATE_SUSPECTED').eq('active', true)
      .order('id').limit(1).single();
    const group = data as { id: string; source_record_ids: string[]; ledger_entry_ids: string[] } | null;
    const [sourceId, ledgerId] = [group?.source_record_ids[0], group?.ledger_entry_ids[0]];
    if (group === null || sourceId === undefined || ledgerId === undefined) throw new Error('no group to pair');
    const before = await totalsOf(client, shop.runId);
    await pairByHand(client, group.id, [{ sourceIds: [sourceId], ledgerId }]);
    const after = await checkTotals(client, shop.runId);
    same('matched rows added', after.matched_count - before.matched_count, 1);
  });
  await check('pair-twice', 'one record cannot be paired twice', async () => {
    const { data } = await client
      .from('exceptions')
      .select('id, source_record_ids, ledger_entry_ids')
      .eq('recon_run_id', shop.runId).eq('type', 'DUPLICATE_SUSPECTED').eq('active', true)
      .order('id').limit(5);
    const groups = data as { id: string; source_record_ids: string[]; ledger_entry_ids: string[] }[];
    const group = groups.at(-1);
    const [one, two] = group?.source_record_ids ?? [];
    const ledgerId = group?.ledger_entry_ids[0];
    if (group === undefined || one === undefined || two === undefined || ledgerId === undefined) {
      throw new Error('no group to pair');
    }
    const results = await Promise.allSettled([
      pairByHand(client, group.id, [{ sourceIds: [one], ledgerId }]),
      pairByHand(client, group.id, [{ sourceIds: [two], ledgerId }]),
    ]);
    same('pairings that went through', results.filter(({ status }) => status === 'fulfilled').length, 1);
    await checkTotals(client, shop.runId);
  });

  say('\nwhat the question box looks up (Gemini is not called)');
  await check('lookup-summary', 'the summary it reads matches the run', async () => {
    const summary = (await createSupabaseDataSource(client, shop.runId, shop.datasetId).getReconciliationSummary()) as {
      matchedRecords: number; exceptions: number;
    };
    const stored = await totalsOf(client, shop.runId);
    same('figures', [summary.matchedRecords, summary.exceptions], [stored.matched_count, stored.exception_count]);
  });
  await check('lookup-finds', 'it finds a row by reference, by date and by amount', async () => {
    const source = createSupabaseDataSource(client, shop.runId, shop.datasetId);
    const line = [...razorpayMonth().source.lineAt.values()].find(({ text }) => text.startsWith('adjustment'));
    if (line === undefined) throw new Error('no row to look for');
    const rupees = `${line.amount < 0n ? -line.amount / 100n : line.amount / 100n}.${String((line.amount < 0n ? -line.amount : line.amount) % 100n).padStart(2, '0')}`;
    for (const term of [line.ref, rupees]) {
      const found = JSON.stringify(await source.findRecords(term));
      if (!found.includes(line.ref)) throw new Error(`"${term}" did not find ${line.ref}`);
    }
    const onDate = (await source.findRecords(line.date)) as { records: { date: string }[]; moreRecordsExist: boolean };
    same('a busy day is cut short and says so', onDate.moreRecordsExist, true);
    same('every row is from that day', onDate.records.every(({ date }) => date === line.date), true);
  });
  await check('lookup-wildcards', 'signs such as % and _ are searched for as typed', async () => {
    const source = createSupabaseDataSource(client, shop.runId, shop.datasetId);
    for (const term of ['%', '_____', 'BLR%1']) {
      const { records = [] } = (await source.findRecords(term)) as { records?: { reference: string }[] };
      const stray = records.find(({ reference }) => !reference.includes(term));
      if (stray !== undefined) throw new Error(`"${term}" found ${stray.reference}`);
    }
  });
  await check('lookup-size', 'one answer about a huge group stays under 100 KB', async () => {
    const { data } = await client
      .from('exceptions').select('id, source_record_ids').eq('recon_run_id', crowd.runId)
      .eq('type', 'DUPLICATE_SUSPECTED').order('id').limit(200);
    const groups = (data ?? []) as { id: string; source_record_ids: string[] }[];
    const [largest] = groups.sort((a, b) => b.source_record_ids.length - a.source_record_ids.length);
    if (largest === undefined) throw new Error('no group to look up');
    const detail = await createSupabaseDataSource(client, crowd.runId, crowd.datasetId).getExceptionDetail(largest.id);
    const kilobytes = Math.round(JSON.stringify(detail).length / 1_024);
    if (kilobytes > 100) throw new Error(`${largest.source_record_ids.length} payments make ${kilobytes} KB`);
    return `${largest.source_record_ids.length} payments in the group, ${kilobytes} KB`;
  });

  say('\ntwo things at once');
  const small = instalments();
  const reading = await readAsUser(small.source, small.domain, 'source');
  const both = await createDataset(owner, 'two at once', small.domain);
  await check('two-uploads-at-once', 'two uploads to one side leave one file, not two', async () => {
    await Promise.allSettled([
      load(client, both, small, 'source', reading),
      load(client, both, small, 'source', reading),
    ]);
    const rows = await fetchAll<{ id: string }>((from, to) =>
      client.from('source_records').select('id').eq('dataset_id', both).is('superseded_at', null).order('id').range(from, to),
    );
    same('rows', rows.length, small.source.lineAt.size);
  });
  await check('run-during-upload', 'a run started during an upload sees one whole file', async () => {
    const [, run] = await Promise.all([
      load(client, both, small, 'source', reading),
      runReconciliation(client, { datasetId: both, domain: small.domain }),
    ]);
    same('rows in the run', run.result.stats.sourceCount, small.source.lineAt.size);
  });

  say('\nother people');
  const TABLES = ['datasets', 'source_records', 'ledger_entries', 'recon_runs', 'matches', 'exceptions', 'column_layouts'];
  const signedOut = createClient(url, key, { auth: { persistSession: false } });
  for (const [who, other] of [['another user', stranger.client], ['someone signed out', signedOut]] as const) {
    const label = who.replaceAll(' ', '-');
    await check(`${label}-reads`, `${who} sees no rows in any table`, async () => {
      for (const table of TABLES) {
        const { data } = await other.from(table).select('*').limit(1);
        if ((data ?? []).length > 0) throw new Error(`${table} is readable`);
      }
    });
    await check(`${label}-writes`, `${who} cannot add to, change or delete the data`, async () => {
      const [match] = await matchesOf(client, shop.runId);
      const attempts: Record<string, PromiseLike<{ data: unknown; error: unknown }>> = {
        'insert a dataset for the owner': other.from('datasets').insert({ user_id: owner.id, name: 'x', domain: 'bank' }).select(),
        'rename the dataset': other.from('datasets').update({ name: 'x' }).eq('id', shop.datasetId).select(),
        'delete the dataset': other.from('datasets').delete().eq('id', shop.datasetId).select(),
        'replace a file': other.rpc('replace_csv_side', { p_dataset_id: shop.datasetId, p_side: 'source', p_rows: [] }),
        'answer a match': other.rpc('decide_matches', { p_match_ids: [match?.id], p_status: 'rejected' }),
        'recount a run': other.rpc('refresh_run_totals', { p_run_id: shop.runId }),
        'read the totals': other.rpc('dataset_side_totals', { p_dataset_id: shop.datasetId }),
      };
      const before = await totalsOf(client, shop.runId);
      for (const [name, attempt] of Object.entries(attempts)) {
        const { data, error } = await attempt;
        const isEmpty = data === null || data === '' || (Array.isArray(data) && data.length === 0);
        if (error === null && !isEmpty) throw new Error(`could ${name}: ${JSON.stringify(data)}`);
      }
      same('totals afterwards', await totalsOf(client, shop.runId), before);
    });
  }

  say('\nsize');
  // Nothing matches here, so the run being saved is as large as it can be.
  for (const size of [10_000, 20_000, 38_000]) {
    await check(`save-${size}`, `${size.toLocaleString('en-IN')} unmatched rows a side can be loaded and run`, async () => {
      const dataset = unmatched(size);
      const datasetId = await createDataset(owner, dataset.name, dataset.domain);
      for (const side of ['source', 'ledger'] as const) {
        const reading = await readAsUser(dataset[side], dataset.domain, side);
        same('rows saved', await load(client, datasetId, dataset, side, reading), size);
      }
      const started = performance.now();
      const { runId, result } = await runReconciliation(client, { datasetId, domain: 'bank' });
      const seconds = (performance.now() - started) / 1_000;
      await checkTotals(client, runId);
      return `the run took ${seconds.toFixed(1)} s and found ${result.exceptions.length}`;
    });
  }

  if (appUrl === undefined) say('\npages not checked: TESTDATA_APP_URL is not set');
  else await checkPages(appUrl);

  const gone = Object.keys(KNOWN_ISSUES).filter(
    (name) =>
      name.startsWith('database/') &&
      !stillHappening.has(name) &&
      (appUrl !== undefined || !name.startsWith('database/page-')),
  );
  say(`\n${totals.ok + totals.known + totals.failed} checks: ${totals.ok} ok, ${totals.known} known issues, ${totals.failed} failed`);
  for (const name of gone) say(`No longer happens, remove it from known-issues.ts: ${name}`);
  if (totals.failed > 0 || gone.length > 0) process.exitCode = 1;
}

void main();
