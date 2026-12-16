/**
 * Tests for complete reads, against a stand-in server that caps its responses.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';
import { fetchAll, fetchByIds } from './query';

/** Answers a range query over `total` rows, never returning more than `cap`. */
const server = (total: number, cap: number) => async (from: number, to: number) => ({
  data: Array.from({ length: total }, (_, index) => index).slice(from, Math.min(to + 1, from + cap)),
  error: null,
});

describe('fetchAll', () => {
  it.each([0, 1, 999, 1000, 1001, 2500])('returns all %i rows, in order', async (total) => {
    const rows = await fetchAll<number>(server(total, 1000));
    expect(rows).toEqual(Array.from({ length: total }, (_, index) => index));
  });

  it('is not fooled by a server that caps below the page size', async () => {
    expect(await fetchAll<number>(server(1200, 500))).toHaveLength(1200);
  });

  it('throws when a later page fails, rather than returning what it has', async () => {
    const flaky = async (from: number) =>
      from === 0 ? { data: [1, 2], error: null } : { data: null, error: { message: 'timed out' } };
    await expect(fetchAll(flaky)).rejects.toThrow('timed out');
  });
});

describe('fetchByIds', () => {
  it('batches ids, sends each once, and returns every row', async () => {
    const ids = Array.from({ length: 250 }, (_, index) => `id-${index}`);
    const batches: number[] = [];
    const rows = await fetchByIds<string>([...ids, 'id-0'], async (batch) => {
      batches.push(batch.length);
      return { data: batch, error: null };
    });
    expect(rows).toEqual(ids);
    expect(batches).toEqual([100, 100, 50]);
  });

  it('makes no request for an empty list', async () => {
    const rows = await fetchByIds([], async () => {
      throw new Error('should not be called');
    });
    expect(rows).toEqual([]);
  });

  it('throws when a batch fails', async () => {
    await expect(
      fetchByIds(['a'], async () => ({ data: null, error: { message: 'URI too long' } })),
    ).rejects.toThrow('URI too long');
  });
});
