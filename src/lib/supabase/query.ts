/**
 * Complete reads from Supabase.
 *
 * Supabase answers an unpaged `select` with at most 1,000 rows and **no error
 * and no marker** that anything was left out. For this tool that is the worst
 * available failure: reproduced on 17 December 2026, a 1,500-row dataset
 * reconciled its first 1,000 rows and reported a perfect run.
 *
 * Both helpers throw on a failed read rather than returning what they have. A
 * partial answer about money is indistinguishable from a complete one.
 *
 * @see docs/DATA_MODEL.md §1
 * @module
 */

/** The part of a PostgREST response these helpers read. */
interface QueryResponse {
  readonly data: readonly unknown[] | null;
  readonly error: { readonly message: string } | null;
}

/** Rows requested per page. Matches Supabase's default response ceiling. */
const PAGE_SIZE = 1000;

/**
 * Ids sent per request. They travel in the URL, and 1,000 uuids is refused
 * outright with "URI too long"; 100 is about 4 KB.
 */
const IDS_PER_REQUEST = 100;

/**
 * Reads every row a query matches, page by page.
 *
 * Stops on an *empty* page rather than a short one. A project whose response
 * ceiling is set below {@link PAGE_SIZE} returns short pages all the way
 * through, so stopping on the first would reintroduce the silent truncation.
 * The cost is one extra request per read.
 *
 * @param page - Builds the query for an inclusive row range. It must carry an
 *   `order` ending in a unique column, or pages can overlap and skip rows.
 * @returns Every matching row, in query order.
 * @throws {Error} If any page fails.
 *
 * @example
 * await fetchAll<Row>((from, to) =>
 *   client.from('matches').select('tier').eq('recon_run_id', id).order('id').range(from, to));
 */
export async function fetchAll<T>(
  page: (from: number, to: number) => PromiseLike<QueryResponse>,
): Promise<T[]> {
  const rows: T[] = [];
  for (;;) {
    const { data, error } = await page(rows.length, rows.length + PAGE_SIZE - 1);
    if (error !== null) throw new Error(`Could not read from the database: ${error.message}`);
    if (data === null || data.length === 0) return rows;
    rows.push(...(data as readonly T[]));
  }
}

/**
 * Reads the rows with the given ids, in batches small enough to send.
 *
 * ponytail: batches run all at once, so 10,000 ids is 100 parallel requests.
 * Cap the concurrency, or move the lookup into SQL, if runs get that large.
 *
 * @param ids - Ids to look up. Duplicates are sent once.
 * @param query - Builds the query for one batch of ids.
 * @returns The rows found. Ids that match nothing are simply absent.
 * @throws {Error} If any batch fails.
 */
export async function fetchByIds<T>(
  ids: readonly string[],
  query: (batch: readonly string[]) => PromiseLike<QueryResponse>,
): Promise<T[]> {
  const unique = [...new Set(ids)];
  const batches: string[][] = [];
  for (let start = 0; start < unique.length; start += IDS_PER_REQUEST) {
    batches.push(unique.slice(start, start + IDS_PER_REQUEST));
  }
  const results = await Promise.all(batches.map(query));
  return results.flatMap(({ data, error }) => {
    if (error !== null) throw new Error(`Could not read from the database: ${error.message}`);
    return (data ?? []) as readonly T[];
  });
}
