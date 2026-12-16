/**
 * The reconciliation bar.
 *
 * A percentage tells you the match rate; this shows you the residue. The
 * unmatched remainder is drawn at its true proportion of the whole, so nine
 * records out of two hundred and fifty reads as the thin sliver it actually is
 * rather than as an abstract 3.6%.
 *
 * That framing matters for this product specifically: the residue *is* the
 * output, and a controller's job is to work through it rather than to admire
 * the percentage above it.
 */

/**
 * @param props.matched - Source records the engine paired.
 * @param props.waiting - Source records in suggestions nobody has answered.
 * @param props.total - Source records in the dataset.
 */
export function ReconciliationBar({
  matched,
  waiting,
  total,
}: {
  readonly matched: number;
  readonly waiting: number;
  readonly total: number;
}) {
  const percentOf = (count: number): number => (total === 0 ? 0 : (count / total) * 100);
  const outstanding = total - matched - waiting;

  return (
    <div>
      <div
        className="flex h-2 w-full overflow-hidden rounded-full bg-paper-sunk"
        role="img"
        aria-label={`${matched} of ${total} source records matched, ${waiting} waiting for an answer, ${outstanding} outstanding`}
      >
        <div
          className="bg-settled transition-[width] duration-500 ease-ui"
          style={{ width: `${percentOf(matched)}%` }}
        />
        <div
          className="bg-undecided transition-[width] duration-500 ease-ui"
          style={{ width: `${percentOf(waiting)}%` }}
        />
        <div className="flex-1 bg-unaccounted" />
      </div>
      <div className="mt-2 flex justify-between text-[11px] text-ink-muted">
        <span>
          <span className="font-mono text-ink">{matched.toLocaleString()}</span> matched
        </span>
        {waiting > 0 && (
          <span>
            <span className="font-mono text-ink">{waiting.toLocaleString()}</span> waiting
          </span>
        )}
        <span>
          <span className="font-mono text-ink">{outstanding.toLocaleString()}</span> outstanding
        </span>
      </div>
    </div>
  );
}
