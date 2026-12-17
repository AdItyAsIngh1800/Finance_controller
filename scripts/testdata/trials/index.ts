/**
 * Every trial, in the order they run.
 *
 * @module
 */

import { damagedFiles } from './damage';
import { formatGrid } from './formats';
import { monthAfterMonth } from './months';
import { scale } from './scale';
import type { Trial } from './trial';

/** Every trial. */
export const TRIALS: readonly Trial[] = [formatGrid, damagedFiles, monthAfterMonth, scale];
