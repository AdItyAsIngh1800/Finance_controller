/**
 * The shape of a check that is not one pair of files.
 *
 * @module
 */

/** One thing checked. No problems means it passed. */
export interface TrialCheck {
  readonly name: string;
  readonly title: string;
  readonly problems: readonly string[];
}

/** A named group of checks. */
export interface Trial {
  readonly name: string;
  readonly about: string;
  readonly run: () => readonly TrialCheck[] | Promise<readonly TrialCheck[]>;
}
