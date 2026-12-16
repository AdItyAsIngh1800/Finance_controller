'use server';

/**
 * Server Actions behind the suggestion list and the pair-by-hand panel.
 *
 * As with {@link setExceptionStatus}, ownership is not re-checked here: every
 * query runs as the signed-in user, so Row-Level Security decides.
 *
 * Arguments cross the network, so their shape is checked before use even though
 * the only callers are this app's own components.
 *
 * @see docs/DATA_MODEL.md §6 — RLS is the control, not the caller
 * @module
 */

import { revalidatePath } from 'next/cache';
import { ANSWERS, decideMatches, pairByHand, type Answer, type HandMadePair } from '@/lib/review';
import { createClient, getCurrentUser } from '@/lib/supabase/server';

/** Success, or a sentence to show the user. */
export type ReviewResult = { readonly ok: true } | { readonly ok: false; readonly error: string };

const isTextList = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string');

/** Runs a change as the signed-in user, then refreshes every page showing totals. */
async function change(
  apply: (client: Awaited<ReturnType<typeof createClient>>) => Promise<void>,
): Promise<ReviewResult> {
  // `getUser()` revalidates with the auth server; a cookie alone is not proof.
  if ((await getCurrentUser()) === null) {
    return { ok: false, error: 'Your session has expired. Sign in again to save this change.' };
  }
  try {
    await apply(await createClient());
  } catch (cause) {
    return { ok: false, error: cause instanceof Error ? cause.message : 'Could not save that.' };
  }
  // The same totals appear on the run, dataset, run list and exception pages.
  revalidatePath('/', 'layout');
  return { ok: true };
}

/**
 * Accepts, rejects or reopens suggestions.
 *
 * @param matchIds - One suggestion, or every ticked one.
 * @param answer - What the person decided.
 */
export async function answerSuggestions(
  matchIds: readonly string[],
  answer: Answer,
): Promise<ReviewResult> {
  if (!isTextList(matchIds) || matchIds.length === 0 || !ANSWERS.includes(answer)) {
    return { ok: false, error: 'That is not a valid answer.' };
  }
  return change((client) => decideMatches(client, matchIds, answer));
}

/**
 * Saves pairs chosen by hand within a contested group.
 *
 * @param exceptionId - The group.
 * @param pairs - Which payments settle which ledger entry.
 */
export async function savePairs(
  exceptionId: string,
  pairs: readonly HandMadePair[],
): Promise<ReviewResult> {
  const isValid =
    typeof exceptionId === 'string' &&
    Array.isArray(pairs) &&
    pairs.every((pair) => typeof pair?.ledgerId === 'string' && isTextList(pair.sourceIds));
  if (!isValid) return { ok: false, error: 'Those pairs could not be read.' };
  return change((client) => pairByHand(client, exceptionId, pairs));
}
