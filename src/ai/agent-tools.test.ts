/**
 * Tests for how a search term is read.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';
import { readSearchTerm } from './agent-tools';

describe('readSearchTerm', () => {
  it('reads a date', () => {
    expect(readSearchTerm(' 2026-08-14 ')).toEqual({ text: '2026-08-14', date: '2026-08-14' });
  });

  it.each(['₹1,212.50', '1212.50', '-1212.50', '(₹1,212.50)'])('reads %s as one amount', (query) => {
    expect(readSearchTerm(query).amountMinor).toBe(121250n);
  });

  it('keeps a bare number searchable as a reference too', () => {
    expect(readSearchTerm('4471')).toEqual({ text: '4471', amountMinor: 447100n });
  });

  it('reads anything else as a reference only', () => {
    expect(readSearchTerm('ORD-4471')).toEqual({ text: 'ORD-4471' });
  });
});
