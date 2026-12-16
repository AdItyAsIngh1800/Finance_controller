/**
 * How matching works (docs/DESIGN.md §S-13).
 *
 * The reconciliation engine is the project's central claim — the one stage with
 * no model in it — and until now the only full explanation of *how* it decides
 * lived in `docs/ARCHITECTURE.md` §4, a file no reviewer opens. The landing
 * page states that Stage 2 has no AI; this page says what it does instead.
 *
 * The taxonomy table is generated from `src/core/taxonomy.ts` rather than
 * retyped. That vocabulary is frozen and shared verbatim by the engine, the
 * Postgres enum, the queue and the agent, so a page that restated it by hand
 * would be a fifth copy free to drift from the other four.
 *
 * @see docs/ARCHITECTURE.md §4, docs/DATA_MODEL.md §3.4
 */

import Link from 'next/link';
import { PublicFooter, PublicHeader } from '@/components/public-chrome';
import { Card, PageShell, SectionHeading, TableScroller, buttonClasses } from '@/components/ui';
import {
  EXCEPTION_DISPOSITION,
  EXCEPTION_SEVERITY,
  EXCEPTION_TYPES,
  SEVERITY_RANK,
} from '@/core/taxonomy';

/** One rung of the matching ladder. */
interface Tier {
  readonly name: string;
  readonly rule: string;
  readonly note: string;
  /** Whether the engine acts on this evidence alone or asks a person first. */
  readonly outcome: string;
}

const TIERS: readonly Tier[] = [
  {
    name: 'Exact reference',
    rule: 'normalised reference equal AND amount equal',
    note: 'The strongest evidence there is. Two records agreeing on identity and figure are the same transaction.',
    outcome: 'Matched automatically',
  },
  {
    name: 'Amount and date',
    rule: 'amount equal, dates within the window',
    note: 'For records whose references disagree. A processor that rewrites them, or a ledger that never captured one. Two unrelated sales can also share a price and a day, so this is a question rather than a match.',
    outcome: 'Suggested to you',
  },
  {
    name: 'Similar reference',
    rule: 'similarity ≥ threshold, amount within tolerance, dates within the window',
    note: 'Absorbs a transposed digit or a dropped prefix. Consecutive order numbers look just as similar, so any difference in amount is shown and you decide.',
    outcome: 'Suggested to you',
  },
  {
    name: 'Combined payments',
    rule: 'instalments of one reference that add up, or up to three nearby payments that do',
    note: 'One sale paid in several parts. When every part carries the reference, like ORD-4500-1 and ORD-4500-2, any number of them can match. Without a shared reference the search stops at three.',
    outcome: 'Automatic if they share a reference, otherwise suggested',
  },
];

/** Severity label and its colour, matching the queue. */
const SEVERITY_STYLE: Readonly<Record<string, string>> = {
  high: 'bg-unaccounted-wash text-unaccounted',
  medium: 'bg-undecided-wash text-undecided',
  low: 'bg-explained-wash text-explained',
};

export default function DocsPage() {
  // Sorted by severity so the table reads worst-first, like the queue does.
  const types = [...EXCEPTION_TYPES].sort(
    (a, b) => SEVERITY_RANK[EXCEPTION_SEVERITY[a]] - SEVERITY_RANK[EXCEPTION_SEVERITY[b]],
  );

  return (
    <>
      <PublicHeader />
      <PageShell>
        <h1 className="text-3xl font-semibold sm:text-4xl">How matching works</h1>
        <p className="prose-measure mt-4 text-sm leading-relaxed text-ink-muted">
          The stage with no model in it. Everything below is ordinary code with exact answers, which
          is the entire reason it is not a model: comparing amounts and dates has a right answer,
          and a model here would trade determinism and auditability for nothing.
        </p>

        <section className="mt-12">
          <SectionHeading>Four tiers, strongest evidence first</SectionHeading>
          <p className="prose-measure mt-3 text-sm leading-relaxed text-ink-muted">
            Each tier sees only what the previous tiers left unmatched, and every match records the
            tier that claimed it. Because the order runs strongest-first, a confident match can
            never be displaced by a speculative one. Only agreeing references are matched for you.
            Anything weaker is a suggestion, and does not count until you accept it.
          </p>

          <ol className="mt-5">
            {TIERS.map((tier, index) => (
              <li key={tier.name} className="border-b border-rule py-4 last:border-0">
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                  <span aria-hidden="true" className="font-mono text-xs text-ink-muted">
                    {index + 1}
                  </span>
                  <h3 className="text-base font-semibold tracking-tight">{tier.name}</h3>
                  <span className="font-mono text-xs text-ink-muted">{tier.rule}</span>
                </div>
                <p className="mt-1 text-xs font-medium">{tier.outcome}</p>
                <p className="prose-measure mt-1.5 text-sm leading-relaxed text-ink-muted">
                  {tier.note}
                </p>
              </li>
            ))}
          </ol>
        </section>

        <section className="mt-12">
          <SectionHeading>A pairing needs to be mutual</SectionHeading>
          <p className="prose-measure mt-3 text-sm leading-relaxed text-ink-muted">
            Two records are paired, or suggested, only when each is the other&rsquo;s <em>sole</em>{' '}
            candidate. If three records could plausibly match one, none of them is chosen. The whole
            group becomes a <span className="font-mono text-xs">DUPLICATE_SUSPECTED</span> exception
            for a person to pair by hand.
          </p>
          <p className="prose-measure mt-3 text-sm leading-relaxed text-ink-muted">
            There is no tie-breaking anywhere in the engine. That is what makes it deterministic, and
            it is half of why wrong automatic matches are zero rather than merely low. The other half
            is that only agreeing references match without you. Guessing between two candidates would be right about half the time, and being right half the time is indistinguishable
            from being wrong when nobody checks.
          </p>
        </section>

        <section className="mt-12">
          <SectionHeading>Same reference, different amount</SectionHeading>
          <p className="prose-measure mt-3 text-sm leading-relaxed text-ink-muted">
            Records whose references agree but whose amounts do not are the same payment with money
            missing. They are set aside before any weaker evidence is tried, so a payment that merely
            costs the same can never take the place of one and hide the gap. Each becomes one{' '}
            <span className="font-mono text-xs">AMOUNT_MISMATCH</span> naming both figures, rather
            than two unrelated orphans.
          </p>
          <p className="prose-measure mt-3 text-sm leading-relaxed text-ink-muted">
            The distinction matters to whoever has to act. &ldquo;These two are the same payout and
            differ by ₹412&rdquo; is a question you can answer. &ldquo;Here are two records we know
            nothing about&rdquo; is not.
          </p>
        </section>

        <section className="mt-12">
          <SectionHeading>A false match is not a false exception</SectionHeading>
          <Card className="mt-3 border-l-2 border-l-unaccounted p-5">
            <p className="prose-measure text-sm leading-relaxed">
              A false <strong>exception</strong> costs a reviewer thirty seconds. A false{' '}
              <strong>match</strong> silently conceals the discrepancy this tool exists to catch,
              and nobody ever looks at it again.
            </p>
            <p className="prose-measure mt-3 text-sm leading-relaxed text-ink-muted">
              The two errors are not symmetric, so the thresholds do not treat them as such. Where a
              bound could reasonably go either way it is set to the stricter option. The engine is
              allowed to miss about 5% of discrepancies; it is allowed zero wrong automatic matches.
            </p>
          </Card>
        </section>

        <section className="mt-12">
          <SectionHeading>The eight things it can report</SectionHeading>
          <p className="prose-measure mt-3 text-sm leading-relaxed text-ink-muted">
            A closed vocabulary, frozen before the engine was written and shared verbatim by the
            engine, the database, the queue and the assistant. <strong>Severity</strong> is whether
            money is unaccounted for. <strong>Disposition</strong> is whether the records still
            paired up. A payout that arrived two days late is reconciled <em>and</em> flagged.
          </p>
          <Card className="mt-4 overflow-hidden">
            <TableScroller label="Exception types, with severity and disposition">
              <table className="w-full min-w-[34rem] text-sm">
                <thead>
                  <tr className="border-b border-rule bg-paper-sunk/60 text-[11px] uppercase tracking-wider text-ink-muted">
                    <th scope="col" className="px-4 py-2 text-left font-medium">Exception</th>
                    <th scope="col" className="px-4 py-2 text-left font-medium">Severity</th>
                    <th scope="col" className="px-4 py-2 text-left font-medium">Disposition</th>
                  </tr>
                </thead>
                <tbody>
                  {types.map((type) => {
                    const severity = EXCEPTION_SEVERITY[type];
                    return (
                      <tr key={type} className="border-b border-rule last:border-0">
                        <td className="whitespace-nowrap px-4 py-2 font-mono text-xs">{type}</td>
                        <td className="px-4 py-2">
                          <span
                            className={`whitespace-nowrap rounded-control px-2 py-0.5 text-[11px] font-medium ${SEVERITY_STYLE[severity] ?? ''}`}
                          >
                            {severity}
                          </span>
                        </td>
                        <td className="px-4 py-2 text-xs text-ink-muted">
                          {EXCEPTION_DISPOSITION[type] === 'blocking'
                            ? 'Blocking. The records stay unmatched'
                            : 'Advisory. Annotates a match that was still made'}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </TableScroller>
          </Card>
        </section>

        <section className="mt-12">
          <SectionHeading>Money is never a floating-point number</SectionHeading>
          <p className="prose-measure mt-3 text-sm leading-relaxed text-ink-muted">
            Every amount is an integer count of paise. Parsing rejects anything with more than two
            decimal places rather than rounding it, because a silent rounding creates a discrepancy
            the engine later reports with no way to trace back.
          </p>
        </section>

        <div className="mt-12 flex flex-wrap items-center gap-3">
          <Link href="/evaluation" className={buttonClasses('primary')}>
            How accurate is it?
          </Link>
          <Link href="/formats" className={buttonClasses('secondary')}>
            What it reads
          </Link>
        </div>
      </PageShell>
      <PublicFooter />
    </>
  );
}
