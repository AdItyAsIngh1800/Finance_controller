/**
 * Tests for what happens to a model's reading once it comes back.
 *
 * No model is called: these feed `interpret` the JSON one would return.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';
import { interpret } from './extract';

/** A clean, confident reading, with any values or confidences replaced. */
const reading = (values: Record<string, string> = {}, confidence = 0.99): string =>
  JSON.stringify(
    Object.fromEntries(
      Object.entries({
        reference: 'ORD-4471',
        date: '2026-08-14',
        gross: '1250.00',
        fees: '37.50',
        refunds: '412.00',
        chargebacks: '0.00',
        net: '800.50',
        ...values,
      }).map(([name, value]) => [name, { value, confidence }]),
    ),
  );

describe('interpret', () => {
  it('confirms a confident reading whose figures add up', () => {
    const outcome = interpret('test', reading());
    expect(outcome.status).toBe('confirmed');
    expect(outcome.error).toBeUndefined();
  });

  it('sends a confident reading to review when one digit breaks the sum', () => {
    const outcome = interpret('test', reading({ net: '860.50' }));
    expect(outcome.status).toBe('needs_review');
    expect(outcome.lowConfidenceFields).toEqual([]);
    expect(outcome.error).toContain('₹800.50');
    expect(outcome.error).toContain('₹860.50');
  });

  it('still gates on confidence when the figures add up', () => {
    expect(interpret('test', reading({}, 0.84)).status).toBe('needs_review');
  });

  it('leaves an unparseable amount to be refused at promotion', () => {
    expect(interpret('test', reading({ net: 'N/A' })).error).toBeUndefined();
  });
});
