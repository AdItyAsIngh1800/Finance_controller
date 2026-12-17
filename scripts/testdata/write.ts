/**
 * Writes the large test datasets to disk, with their answers.
 *
 * Each folder under `fixtures/testdata/` gets the two files, ready to upload in
 * the browser, and `answers.csv`, which says for every line what truly happened
 * and what the app should do with it.
 *
 * Usage: `npm run testdata`
 *
 * @see scripts/testdata/README.md
 * @module
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DATASETS } from './datasets';
import { magnitude, money, toCsv } from './files';
import { describe } from './judge';
import type { Line } from './model';

const ROOT = 'fixtures/testdata';

for (const { name, build } of DATASETS) {
  const dataset = build();
  const folder = join(ROOT, name);
  mkdirSync(folder, { recursive: true });
  for (const file of [dataset.source, dataset.ledger]) writeFileSync(join(folder, file.name), file.bytes);

  const placeOf = new Map<Line, readonly [file: string, line: number]>(
    [dataset.source, dataset.ledger].flatMap((file) =>
      [...file.lineAt].map(([number, line]) => [line, [file.name, number]] as const),
    ),
  );
  const answers = [['event', 'file', 'line', 'reference', 'date', 'amount', 'what happened', 'expected result']];
  let event = 0;
  for (const { what, expect, happenings } of dataset.scenarios) {
    for (const { source, ledger } of happenings) {
      event += 1;
      for (const line of [...source, ...ledger]) {
        const [file, number] = placeOf.get(line) ?? ['', 0];
        answers.push([
          String(event), file, String(number), line.ref, line.date,
          `${line.amount < 0n ? '-' : ''}${money(magnitude(line.amount))}`, what, describe(expect),
        ]);
      }
    }
  }
  writeFileSync(join(folder, 'answers.csv'), toCsv(answers));
  process.stdout.write(
    `${folder}: ${dataset.source.lineAt.size} and ${dataset.ledger.lineAt.size} rows, ` +
      `${dataset.scenarios.length} kinds of event\n`,
  );
}
