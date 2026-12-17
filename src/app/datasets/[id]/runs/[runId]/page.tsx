/**
 * Reconciliation results — the dashboard and exception queue.
 *
 * The match rate is the headline a controller looks for first, but it is
 * deliberately not presented alone: the tier breakdown shows *how* records were
 * paired, and the parameters panel shows what thresholds produced the number. A
 * figure a user cannot interrogate is a figure they cannot sign off.
 *
 * @see docs/DESIGN.md §S-5, §S-6
 */

import { notFound, redirect } from 'next/navigation';
import { Breadcrumb } from '@/components/app-header';
import { AppShell } from '@/components/app-sidebar';
import type { ExceptionStatus, ExceptionView } from '@/components/exception-list';
import { PrintButton } from '@/components/print-button';
import { RunCharts, type ConfidenceDatum } from '@/components/run-charts';
import { RunReport } from '@/components/run-report';
import { RunWorkspace } from '@/components/run-workspace';
import type { RecordView, SuggestionView } from '@/components/suggestion-list';
import { ReconciliationBar } from '@/components/reconciliation-bar';
import { formatMinor, sumMinor, toMinor } from '@/core/money';
import { displayRef } from '@/core/refs';
import { EXCEPTION_SEVERITY, MATCH_TIERS, SEVERITY_RANK, type ExceptionType, type MatchStatus, type MatchTier, type Severity } from '@/core/taxonomy';
import { Card, PageShell, SectionHeading } from '@/components/ui';
import { decodeFromJsonb, readMinorColumn } from '@/lib/serialize';
import { fetchAll, fetchByIds } from '@/lib/supabase/query';
import { datasetLabel, type NamedDataset } from '@/lib/clients';
import { createClient, getCurrentUser } from '@/lib/supabase/server';

/** Human-readable name for each tier. */
const TIER_LABELS: Readonly<Record<MatchTier, string>> = {
  EXACT_REF: 'Exact reference',
  EXACT_AMOUNT_DATE: 'Amount and date',
  FUZZY_REF: 'Similar reference',
  PARTIAL_SET: 'Combined payments',
  MANUAL: 'Paired by hand',
};

/**
 * Records of a contested group offered for pairing at once, per side.
 *
 * ponytail: payments times entries options are drawn, so both are capped.
 * Replace the dropdowns with a search box if groups this large turn up.
 */
const MAX_GROUP_PAYMENTS = 50;
const MAX_GROUP_ENTRIES = 200;

/** A match row as stored. */
interface MatchRow {
  readonly id: string;
  readonly tier: MatchTier;
  readonly status: MatchStatus;
  readonly source_record_ids: readonly string[];
  readonly ledger_entry_ids: readonly string[];
  readonly amount_delta_minor: number | string;
  readonly rationale: string;
}

/** An exception row as stored. */
interface ExceptionRow {
  readonly id: string;
  readonly type: string;
  readonly severity: Severity;
  readonly status: ExceptionStatus;
  readonly source_record_ids: readonly string[];
  readonly ledger_entry_ids: readonly string[];
  readonly stated_reason: string;
  readonly evidence: unknown;
  readonly suggested_action: string | null;
}

/** Evidence as decoded from JSONB, before formatting. */
interface EvidenceLine {
  readonly label: string;
  readonly sourceMinor?: bigint;
  readonly ledgerMinor?: bigint;
  readonly note?: string;
}

export default async function RunPage({
  params,
  searchParams,
}: {
  readonly params: Promise<{ id: string; runId: string }>;
  /**
   * `?exception=<id>` opens that finding on arrival.
   *
   * Resolved here rather than in the client component so the row is expanded in
   * the first paint. Reading it on the client instead would mean either a
   * hydration mismatch (the server rendered it closed) or a visible jump as the
   * row opens after hydration, and this parameter exists precisely so a link
   * lands someone *on* the finding.
   */
  readonly searchParams: Promise<Record<string, string | readonly string[] | undefined>>;
}) {
  const { id, runId } = await params;
  const expandedParam = (await searchParams).exception;
  const initialExpanded = typeof expandedParam === 'string' ? expandedParam : null;
  const [client, user] = await Promise.all([createClient(), getCurrentUser()]);
  // Defence in depth. The proxy already keeps signed-out visitors off this
  // route, but Next's own documentation is explicit that proxy is an optimistic
  // check rather than an authorization boundary — and the proxy silently did
  // not run in development until 3 September 2026, which is exactly the class
  // of failure this guard exists for. RLS is the layer beneath both.
  if (user === null) redirect('/signin?next=%2Fdatasets');


  const { data: run } = await client
    .from('recon_runs')
    .select('id, dataset_id, params, source_count, ledger_count, matched_count, suggested_count, exception_count, match_rate, duration_ms, created_at')
    .eq('id', runId)
    .maybeSingle();

  if (run === null) notFound();
  const summary = run as {
    source_count: number;
    ledger_count: number;
    matched_count: number;
    suggested_count: number;
    exception_count: number;
    match_rate: number;
    duration_ms: number;
    created_at: string;
    params: Record<string, unknown>;
  };

  const [{ data: dataset }, matches, rows, { data: runHistory }] = await Promise.all([
    client.from('datasets').select('name, domain, period, clients(name)').eq('id', id).maybeSingle(),
    // `source_record_ids` comes back too: the reconciled *value* is the sum of
    // the amounts behind the matches, and there is no stored total to read.
    fetchAll<MatchRow>((from, to) =>
      client
        .from('matches')
        .select('id, tier, status, source_record_ids, ledger_entry_ids, amount_delta_minor, rationale')
        .eq('recon_run_id', runId)
        .order('id')
        .range(from, to),
    ),
    fetchAll<ExceptionRow>((from, to) =>
      client
        .from('exceptions')
        .select('id, type, severity, status, source_record_ids, ledger_entry_ids, stated_reason, evidence, suggested_action')
        .eq('recon_run_id', runId)
        // Findings held back until a suggestion is rejected are not findings yet.
        .eq('active', true)
        .order('id')
        .range(from, to),
    ),
    // Every run of this dataset, oldest first — the trend chart's x-axis is
    // these runs in order, not a calendar.
    client
      .from('recon_runs')
      .select('id, match_rate, created_at')
      .eq('dataset_id', id)
      .order('created_at', { ascending: true }),
  ]);

  // Resolve record identifiers back to their references, so the queue shows
  // "ORD-4471" rather than a uuid a human cannot act on.

  /** One resolved record, as the queue's Date and Amount columns need it. */
  interface ResolvedRecord {
    readonly ref: string;
    readonly date: string;
    readonly amountMinor: bigint;
    readonly minConfidence: number | null;
  }

  /** A referenced record as read back, with its extraction joined. */
  interface ReferencedRow {
    readonly id: string;
    readonly external_ref: string;
    readonly txn_date: string;
    readonly amount_minor: number | string;
    readonly extractions: { readonly min_confidence: number | null } | null;
  }

  /** Matches that count: the references agree, or a person said so. */
  const reconciled = matches.filter((match) => match.status === 'auto' || match.status === 'accepted');
  /** Matches a person has a say in. A hand-made pair taken apart is simply gone. */
  const reviewable = matches.filter(
    (match) => match.status !== 'auto' && !(match.tier === 'MANUAL' && match.status === 'rejected'),
  );

  const recordById = new Map<string, ResolvedRecord>();
  // `extractions(min_confidence)` is an embedded read across the FK, so the
  // confidence column costs no extra round trip. It is null for CSV-loaded
  // records, which is the honest value: nothing was inferred.
  const columns = 'id, external_ref, txn_date, amount_minor, extractions(min_confidence)';
  const [sources, ledgers] = await Promise.all([
    fetchByIds<ReferencedRow>([...rows, ...reviewable].flatMap((row) => row.source_record_ids), (batch) =>
      client.from('source_records').select(columns).in('id', batch),
    ),
    fetchByIds<ReferencedRow>([...rows, ...reviewable].flatMap((row) => row.ledger_entry_ids), (batch) =>
      client.from('ledger_entries').select(columns).in('id', batch),
    ),
  ]);
  for (const row of [...sources, ...ledgers]) {
    recordById.set(row.id, {
      ref: displayRef(row.external_ref),
      date: row.txn_date,
      amountMinor: BigInt(row.amount_minor),
      minConfidence: row.extractions?.min_confidence ?? null,
    });
  }

  const tierCounts = MATCH_TIERS.map((tier) => ({
    tier,
    count: reconciled.filter((match) => match.tier === tier).length,
  }));

  const typeCounts = [...rows.reduce((counts, row) => {
    counts.set(row.type, (counts.get(row.type) ?? 0) + 1);
    return counts;
  }, new Map<string, number>())].sort((a, b) => b[1] - a[1]);

  // Money is formatted here, on the server: `Minor` is a bigint and cannot
  // cross into a Client Component, and converting it to `number` would
  // reintroduce floats into the money path.
  /*
   * Severity first, then largest amount — the order §S-6 specifies.
   *
   * This was never actually applied. The query has no ORDER BY, and the queue
   * looked correctly sorted only because the engine happened to insert in that
   * order and Postgres happened to return it. Changing a row's status broke the
   * illusion: an updated row is rewritten and comes back in a different place,
   * so a reviewer marking a finding watched it jump down the table.
   *
   * Sorted here rather than in SQL because severity's *rank* is defined in the
   * taxonomy — Postgres would order the enum alphabetically, putting `high`
   * after `flagged`-style values by accident of spelling rather than by
   * meaning. Amount descends so the costliest unexplained gap is first.
   */
  /*
   * Resolves the record a finding is *about*, source side first.
   *
   * Shared by the sort and the row rendering, and it has to be: an
   * UNMATCHED_LEDGER exception has no source record, so a sort that looked only
   * at `source_record_ids` scored it zero while the row displayed the ledger
   * amount — putting a ₹1,935 finding below an ₹800 one and making the column
   * look unsorted. One lookup, used twice, cannot disagree with itself.
   */
  const recordFor = (row: ExceptionRow): ResolvedRecord | undefined =>
    recordById.get(row.source_record_ids[0] ?? '') ??
    recordById.get(row.ledger_entry_ids[0] ?? '');

  const sortedRows = [...rows].sort((a, b) => {
    const bySeverity = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
    if (bySeverity !== 0) return bySeverity;
    const amountA = recordFor(a)?.amountMinor ?? 0n;
    const amountB = recordFor(b)?.amountMinor ?? 0n;
    // Compared rather than subtracted: bigint subtraction coerced to a number
    // overflows for large amounts and loses the sign for sub-rupee differences.
    if (amountA === amountB) return 0;
    return amountB > amountA ? 1 : -1;
  });

  /** Resolves ids to what a person needs to recognise each record by. */
  const viewOf = (ids: readonly string[]): RecordView[] =>
    ids.map((recordId) => {
      const record = recordById.get(recordId);
      return {
        id: recordId,
        reference: record?.ref ?? '—',
        date: record?.date ?? '—',
        amount: record === undefined ? '—' : formatMinor(toMinor(record.amountMinor)),
      };
    });

  const suggestions: SuggestionView[] = reviewable
    .map((match) => ({ match, amount: recordById.get(match.source_record_ids[0] ?? '')?.amountMinor ?? 0n }))
    // Largest first, so the answers that move the most money come first. Ties
    // fall back to the id order they were read in, which does not change when
    // one is answered.
    .sort((a, b) => (a.amount === b.amount ? 0 : b.amount > a.amount ? 1 : -1))
    .map(({ match }) => {
      const delta = readMinorColumn(match.amount_delta_minor);
      return {
        id: match.id,
        // `auto` is filtered out above; the type cannot see that.
        status: match.status as SuggestionView['status'],
        byHand: match.tier === 'MANUAL',
        source: viewOf(match.source_record_ids),
        ledger: viewOf(match.ledger_entry_ids),
        difference: delta === 0n ? null : formatMinor(delta, { accounting: true }),
        reason: match.rationale,
      };
    });

  const pairedIds = new Set(
    matches
      .filter((match) => match.status !== 'rejected')
      .flatMap((match) => [...match.source_record_ids, ...match.ledger_entry_ids]),
  );
  /** The records of a contested group that are still free, oldest first. */
  const groupOf = (row: ExceptionRow) => {
    const free = (ids: readonly string[]): RecordView[] =>
      viewOf(ids.filter((recordId) => !pairedIds.has(recordId))).sort(
        (a, b) => a.date.localeCompare(b.date) || a.reference.localeCompare(b.reference),
      );
    const payments = free(row.source_record_ids);
    const entries = free(row.ledger_entry_ids);
    return {
      payments: payments.slice(0, MAX_GROUP_PAYMENTS),
      entries: entries.slice(0, MAX_GROUP_ENTRIES),
      omitted:
        Math.max(0, payments.length - MAX_GROUP_PAYMENTS) +
        Math.max(0, entries.length - MAX_GROUP_ENTRIES),
    };
  };

  const exceptions: ExceptionView[] = sortedRows.map((row) => {
    const evidence = (decodeFromJsonb(row.evidence) ?? []) as EvidenceLine[];
    const record = recordFor(row);

    return {
      id: row.id,
      type: row.type,
      severity: row.severity,
      status: row.status,
      reference: record?.ref ?? '—',
      date: record?.date ?? '—',
      amount: record === undefined ? '—' : formatMinor(toMinor(record.amountMinor)),
      // Only present when the record came from an extraction. A CSV row has no
      // confidence, and printing 1.00 would assert a certainty the pipeline
      // never produced.
      ...(record?.minConfidence == null
        ? {}
        : { confidence: record.minConfidence.toFixed(2) }),
      // The first sentence of the reason doubles as the collapsed summary,
      // so a reader can triage the queue without expanding every row.
      summary: `${row.stated_reason.split('. ')[0] ?? row.stated_reason}`,
      statedReason: row.stated_reason,
      ...(row.suggested_action === null ? {} : { suggestedAction: row.suggested_action }),
      evidence: evidence.map((line) => ({
        label: line.label,
        ...(line.sourceMinor === undefined
          ? {}
          : { source: formatMinor(toMinor(line.sourceMinor), { accounting: true }) }),
        ...(line.ledgerMinor === undefined
          ? {}
          : { ledger: formatMinor(toMinor(line.ledgerMinor), { accounting: true }) }),
        ...(line.note === undefined ? {} : { note: line.note }),
      })),
      ...(row.type === 'DUPLICATE_SUSPECTED' ? { group: groupOf(row) } : {}),
    };
  });

  /*
   * Value reconciled: the sum of the amounts behind every match that counts.
   * Suggestions nobody has accepted are left out.
   *
   * Summed over the *source* records named by the matches, deduplicated (by
   * `fetchByIds`), because a PARTIAL_SET match names several of them and adding the match's
   * records twice would overstate the figure. `sumMinor` keeps this in bigint
   * from end to end — this is the one place on the page that adds money, and
   * doing it in `number` is exactly the float drift the money type exists to
   * prevent.
   */
  /*
   * Fetched separately rather than read out of `recordById`.
   *
   * That map is built from the ids the *exceptions* reference, so looking the
   * matched records up in it silently returned only the handful that happen to
   * appear in both — the total came out at roughly a thirtieth of the real
   * figure, which is small enough to look plausible and is therefore the worst
   * kind of wrong. Found on 4 September by reading the number on a seeded run
   * and comparing it against the per-record amounts in the queue beneath it.
   *
   * Only two columns, and no `extractions` join: this query exists to add up
   * money, not to render anything.
   */
  const matchedAmounts = await fetchByIds<{ amount_minor: number | string }>(
    reconciled.flatMap((match) => match.source_record_ids),
    (batch) => client.from('source_records').select('amount_minor').in('id', batch),
  );

  const reconciledMinor = sumMinor(matchedAmounts.map((row) => readMinorColumn(row.amount_minor)));

  /** Suggested matches nobody has answered. */
  const waitingCount = suggestions.filter((row) => row.status === 'suggested').length;

  /** Exceptions still awaiting a reviewer — the actionable count. */
  const openCount = rows.filter((row) => row.status !== 'resolved').length;

  /** Bars for the breakdown chart, largest first, coloured by severity. */
  const chartByType = typeCounts.map(([type, count]) => ({
    type,
    count,
    severity: EXCEPTION_SEVERITY[type as ExceptionType] ?? 'low',
  }));

  /** One point per run of this dataset, in the order they happened. */
  const chartTrend = ((runHistory ?? []) as { id: string; match_rate: number; created_at: string }[])
    .map((entry, index) => ({
      label: `Run ${index + 1}`,
      matchRate: Number((entry.match_rate * 100).toFixed(1)),
    }));

  /*
   * Confidence histogram.
   *
   * Bucketed over the records this run actually referenced rather than over
   * every extraction in the dataset, so the chart describes the same population
   * as the rest of the page. Empty when nothing was extracted, which the chart
   * renders as an explanation rather than as an empty axis.
   */
  const BUCKETS = ['0.5–0.6', '0.6–0.7', '0.7–0.8', '0.8–0.9', '0.9–1.0'] as const;
  const confidences = [...recordById.values()]
    .map((record) => record.minConfidence)
    .filter((value): value is number => value !== null);
  const chartConfidence: ConfidenceDatum[] =
    confidences.length === 0
      ? []
      : BUCKETS.map((bucket, index) => {
          const low = 0.5 + index * 0.1;
          const high = low + 0.1;
          return {
            bucket,
            count: confidences.filter(
              (value) => value >= low && (index === BUCKETS.length - 1 ? value <= high : value < high),
            ).length,
            // 0.85 sits inside the 0.8–0.9 bucket, so that bucket straddles the
            // gate. Marked as below it: a bucket containing *any* held-back
            // record should not read as fully passed.
            belowThreshold: low < 0.85,
          };
        });

  const params_ = summary.params;
  const datasetName =
    dataset === null ? 'Dataset' : datasetLabel(dataset as unknown as NamedDataset);
  const datasetDomain = (dataset as { domain?: string } | null)?.domain ?? 'settlement';

  /*
   * The run's thresholds, formatted once.
   *
   * Read from `recon_runs.params` rather than from the current defaults: the
   * point of snapshotting them is that an old report stays explicable after a
   * default is retuned, and formatting them twice would let the screen and the
   * printed page drift apart.
   */
  const thresholdRows = [
    { label: 'Date window', value: `±${String(params_.dateWindowDays ?? '—')} days` },
    {
      label: 'Amount tolerance',
      value: `±${(Number(params_.amountToleranceBps ?? 0) / 100).toFixed(2)}%`,
    },
    { label: 'Reference match', value: `≥ ${String(params_.refSimilarityThreshold ?? '—')}` },
    {
      label: 'Combined payments',
      value: `≤ ${String(params_.maxPartialSetSize ?? '—')} records`,
    },
  ];

  return (
    <AppShell email={user?.email}>
      <PageShell width="wide">
        <Breadcrumb
          items={[
            { label: 'Overview', href: '/datasets' },
            { label: datasetName, href: `/datasets/${id}` },
            { label: summary.created_at.slice(0, 16).replace('T', ' ') },
          ]}
        />

        <div className="mt-3 flex justify-end">
          <PrintButton />
        </div>

        {/*
          The read-outs that qualify the headline.

          The match rate is deliberately *not* restated here any more. It used
          to appear twice in one viewport — once at `text-3xl` in a row of four
          equal cards, once at `text-6xl` under the double rule — with a comment
          excusing the repetition as "scanning versus interrogating". Two
          identical numbers a screen apart teach a reader to look for a
          difference that does not exist. It is now stated once, as the inset
          closing figure of the summary panels above.
        */}
        <div className="print:hidden">
        <RunWorkspace
          runId={runId}
          suggestions={suggestions}
          exceptions={exceptions}
          initialExpanded={initialExpanded}
          panels={[
            // Order is load-bearing: `SummaryPanels` assigns plane, size and
            // offset by index, and slot 0 is the inset closing figure.
            {
              label: 'Match rate',
              value: `${(summary.match_rate * 100).toFixed(1)}%`,
              detail:
                `${summary.matched_count.toLocaleString('en-IN')} of ${summary.source_count.toLocaleString('en-IN')} payments, ` +
                `against ${summary.ledger_count.toLocaleString('en-IN')} ledger entries`,
              tone: 'settled',
            },
            {
              label: 'Exceptions to review',
              value: openCount.toLocaleString('en-IN'),
              detail:
                openCount === summary.exception_count
                  ? 'None resolved yet'
                  : `${summary.exception_count - openCount} resolved`,
              // The one figure that names a subset of the queue, so the one
              // panel that can be picked up without promising something the
              // table cannot show.
              filter: 'open',
            },
            {
              label: 'Value reconciled',
              value: formatMinor(reconciledMinor),
              detail: 'Sum of the matched source records',
            },
            {
              label: 'Waiting for you',
              value: waitingCount.toLocaleString('en-IN'),
              detail:
                waitingCount === 0
                  ? 'No suggested matches left to answer'
                  : `Suggested matches, covering ${summary.suggested_count.toLocaleString('en-IN')} ${summary.suggested_count === 1 ? 'payment' : 'payments'}`,
            },
          ]}
        >
        <Card className="mt-6 grid gap-6 p-5 sm:p-7 lg:grid-cols-[minmax(0,20rem)_1fr] lg:gap-10">
          <div>
            <p className="eyebrow">Reconciled</p>
            <div className="mt-3">
              <ReconciliationBar
                matched={summary.matched_count}
                waiting={summary.suggested_count}
                total={summary.source_count}
              />
            </div>
            <p className="mt-3 text-xs text-ink-muted">
              Reconciled in {summary.duration_ms} ms, with no model involved.
            </p>
          </div>

          {/* The three read-outs that qualify the headline. Side by side with it
              from `lg`, stacked beneath it below that — a controller should not
              have to scroll away from the rate to see what produced it. */}
          <div className="grid gap-x-8 gap-y-7 sm:grid-cols-2 lg:grid-cols-3">
            <section>
              <SectionHeading>Matched by</SectionHeading>
              <dl className="mt-1">
                {tierCounts.map(({ tier, count }) => (
                  <Row key={tier} label={TIER_LABELS[tier]} value={count} />
                ))}
                {/*
                  No total row here, deliberately. These are counts of *matches*,
                  while `matched_count` behind the headline counts matched source
                  *records* — a PARTIAL_SET pairing contributes one match and
                  several records, so the two disagree exactly when combined
                  payments occur. Printing either figure under this column would
                  read as its sum and be wrong in the one case the tier exists
                  for. @see src/core/reconcile/engine.ts — matchedSourceIds
                */}
              </dl>
            </section>

            <section>
              <SectionHeading>Exceptions by type</SectionHeading>
              <dl className="mt-1">
                {typeCounts.length === 0 && (
                  <p className="py-1.5 text-sm text-ink-muted">None.</p>
                )}
                {typeCounts.map(([type, count]) => (
                  <Row key={type} label={type} value={count} mono />
                ))}
              </dl>
            </section>

            {/* Always visible, never behind a settings panel: a threshold a user
                cannot see is a magic number they cannot trust. */}
            <section className="sm:col-span-2 lg:col-span-1">
              <SectionHeading>Thresholds applied</SectionHeading>
              {/* Same array the printed report reads, so a threshold cannot
                  show one value on screen and another on paper. */}
              <dl className="mt-1">
                {thresholdRows.map((threshold) => (
                  <Row key={threshold.label} label={threshold.label} value={threshold.value} />
                ))}
              </dl>
            </section>
          </div>
        </Card>

        {/*
          The charts close the children passed to `RunWorkspace`. Everything in
          this block is screen instrument and none of it belongs on paper: it
          restates what `RunReport` already says, and the charts bake their
          colours into SVG attributes at mount, so the print palette cannot
          reach them and they arrive as muddy mid-tones on a monochrome printer.
          Hence the single `print:hidden` on the wrapper above.
        */}
          <RunCharts byType={chartByType} trend={chartTrend} confidence={chartConfidence} />
        </RunWorkspace>
        </div>

        {/* Hidden on screen, and the only thing that prints. */}
        <RunReport
          datasetName={datasetName}
          domain={datasetDomain}
          runAt={summary.created_at.slice(0, 16).replace('T', ' ')}
          sourceCount={summary.source_count}
          ledgerCount={summary.ledger_count}
          matchedCount={summary.matched_count}
          matchRate={summary.match_rate}
          reconciledValue={formatMinor(reconciledMinor)}
          suggestions={suggestions.filter((row) => row.status === 'suggested')}
          exceptions={exceptions}
          tiers={tierCounts.map(({ tier, count }) => ({ label: TIER_LABELS[tier], count }))}
          thresholds={thresholdRows}
        />
      </PageShell>
    </AppShell>
  );
}

/**
 * One label-and-figure row.
 *
 * The three summary lists — tiers, exception types, thresholds — were three
 * near-identical row markups before this; they are one shape, so they are one
 * component.
 *
 * @param props.mono - Whether the label itself is a code rather than prose,
 *   which the taxonomy names are.
 */
function Row({
  label,
  value,
  mono = false,
}: {
  readonly label: string;
  readonly value: string | number;
  readonly mono?: boolean;
}) {
  return (
    <div className="flex items-baseline justify-between gap-3 border-b border-rule py-1.5 text-sm last:border-0">
      <dt className={`min-w-0 truncate text-ink-muted ${mono ? 'font-mono text-xs' : ''}`}>
        {label}
      </dt>
      <dd className="shrink-0 font-mono text-sm">{value}</dd>
    </div>
  );
}
