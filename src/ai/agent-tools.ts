/**
 * The agent's read-only function surface.
 *
 * Stage 3 is allowed to use a model because of what this file does *not*
 * contain. There are four functions, all of them reads, and none of them
 * computes anything: every figure the agent can utter was produced by the
 * deterministic engine and is merely being fetched.
 *
 * Data arrives through {@link ReconDataSource} rather than a database client, so
 * the grounding behaviour can be exercised against fixtures without a signed-in
 * session — which is what makes risk R-5 ("agent states an ungrounded figure")
 * testable at all.
 *
 * @see docs/ARCHITECTURE.md §1 — how Stage 3 is constrained
 * @see docs/REQUIREMENTS.md FR-7.2, FR-7.3
 * @module
 */

import { Type, type FunctionDeclaration } from '@google/genai';
import { isIsoDate } from '../core/dates';
import { absMinor, parseMinor, type Minor } from '../core/money';
import type { MatchStatus } from '../core/types';

/**
 * What each match status means, sent with the data rather than left to the model.
 *
 * A suggestion reads a lot like a match. Without the sentence beside it, an
 * answer could call a record reconciled that nobody has confirmed.
 */
export const MATCH_STATUS_MEANING: Readonly<Record<MatchStatus, string>> = {
  auto: 'Matched automatically because the references agree. Reconciled.',
  accepted: 'Confirmed by a person. Reconciled.',
  suggested: 'Only a suggestion, waiting for a person. Not reconciled.',
  rejected: 'A person said these do not belong together. Not reconciled.',
};

/**
 * Everything the agent is permitted to know.
 *
 * Every method is a read. There is deliberately no write, no aggregate, and no
 * "compute" — an agent that could derive a figure would be producing evidence
 * rather than reporting it.
 */
export interface ReconDataSource {
  /** Headline figures for a run: match rate, counts, what waits for a person. */
  getReconciliationSummary(): Promise<unknown>;
  /** One exception in full, including its evidence lines. */
  getExceptionDetail(exceptionId: string): Promise<unknown>;
  /** The gross → fees → refunds → chargebacks → net breakdown for a record. */
  getSettlementBreakdown(reference: string): Promise<unknown>;
  /** Records, exceptions and matches for a reference, amount, or date. */
  findRecords(query: string): Promise<unknown>;
}

/** What a search term could mean. More than one can apply at once. */
export interface SearchTerm {
  /** Matched against references, always. */
  readonly text: string;
  /** Set when the term is a calendar date. */
  readonly date?: string;
  /** Set when the term reads as money. Unsigned: "₹500" should find a debit too. */
  readonly amountMinor?: Minor;
}

/**
 * Works out what a search term could be looking for.
 *
 * Shared by both data sources so a search the fixtures prove is the search
 * production runs. "4471" is deliberately read as both a fragment of a
 * reference and ₹4,471.00, since nothing in it says which was meant.
 *
 * @param query - The term as the model supplied it.
 * @returns Every reading that applies.
 */
export function readSearchTerm(query: string): SearchTerm {
  const text = query.trim();
  if (isIsoDate(text)) return { text, date: text };
  try {
    return { text, amountMinor: absMinor(parseMinor(text)) };
  } catch {
    return { text };
  }
}

/** The declarations handed to the model. */
export const AGENT_FUNCTIONS: readonly FunctionDeclaration[] = [
  {
    name: 'getReconciliationSummary',
    description:
      'Overall results of this reconciliation run: match rate, how many records matched, ' +
      'how many suggested matches wait for a person, counts of each exception type, and how ' +
      'many matches each tier produced. ' +
      'Use this for questions about the run as a whole.',
    parameters: { type: Type.OBJECT, properties: {} },
  },
  {
    name: 'getExceptionDetail',
    description:
      'Full detail of one exception, including its stated reason and the evidence lines ' +
      'behind it. Use after findRecords has identified which exception is relevant.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        exceptionId: { type: Type.STRING, description: 'The exception identifier.' },
      },
      required: ['exceptionId'],
    },
  },
  {
    name: 'getSettlementBreakdown',
    description:
      'The settlement arithmetic for one record: gross, each fee line, refunds, chargebacks ' +
      'and net, on both the source and ledger sides. Use this to explain why an amount differs.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        reference: {
          type: Type.STRING,
          description: 'The order or payout reference, for example "ORD-4471".',
        },
      },
      required: ['reference'],
    },
  },
  {
    name: 'findRecords',
    description:
      'Search this run for records, with their exceptions and matches, by reference, amount, ' +
      'or date. ' +
      'Use this first when the question names something specific.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: {
          type: Type.STRING,
          description:
            'One reference, one amount such as "1212.50", or one date as YYYY-MM-DD. ' +
            'Amounts match exactly, whichever direction the money moved.',
        },
      },
      required: ['query'],
    },
  },
];

/**
 * Dispatches one function call against the data source.
 *
 * An unknown function name returns an error payload rather than throwing: the
 * model occasionally invents a call, and the correct response is to tell it the
 * function does not exist so it can recover, not to fail the request.
 *
 * @param source - The data source to read from.
 * @param name - Function name as requested by the model.
 * @param args - Arguments as supplied by the model.
 * @returns The function's result, or an error payload.
 */
export async function callAgentFunction(
  source: ReconDataSource,
  name: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  switch (name) {
    case 'getReconciliationSummary':
      return source.getReconciliationSummary();
    case 'getExceptionDetail':
      return source.getExceptionDetail(String(args.exceptionId ?? ''));
    case 'getSettlementBreakdown':
      return source.getSettlementBreakdown(String(args.reference ?? ''));
    case 'findRecords':
      return source.findRecords(String(args.query ?? ''));
    default:
      return { error: `No function named "${name}" exists.` };
  }
}
