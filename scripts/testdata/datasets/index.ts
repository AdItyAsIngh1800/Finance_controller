/**
 * Every test dataset, by name. Built on demand: the largest take a second.
 *
 * @module
 */

import type { TestDataset } from '../model';
import { bankYear } from './bank';
import { amountsAndReasons, instalments, lookalikeReferences, samePrice } from './matching';
import { razorpayExcel, razorpayMonth } from './razorpay';

/** A dataset and how to build it. */
export interface DatasetEntry {
  readonly name: string;
  readonly build: () => TestDataset;
}

/** Every dataset, in the order they are checked. */
export const DATASETS: readonly DatasetEntry[] = [
  { name: 'razorpay-month', build: razorpayMonth },
  { name: 'razorpay-excel', build: razorpayExcel },
  { name: 'bank-year', build: bankYear },
  { name: 'same-price', build: samePrice },
  { name: 'instalments', build: instalments },
  { name: 'lookalike-references', build: lookalikeReferences },
  { name: 'amounts-and-reasons', build: amountsAndReasons },
];
