/**
 * Runs the large test datasets through the app and reports what went wrong.
 *
 * Usage:
 *   npm run testdata:check                 every dataset
 *   npm run testdata:check -- bank-year    one or more, by name
 *
 * Exits with an error when something fails that is not in `known-issues.ts`, or
 * when a listed issue no longer happens and should be taken off the list.
 *
 * @see scripts/testdata/README.md
 * @module
 */

import { DATASETS } from './datasets';
import { judge } from './judge';
import { KNOWN_ISSUES } from './known-issues';
import { bankRecordsAsWritten, readAsUser } from './reader';
import { TRIALS } from './trials';

/** Prints a line. */
const say = (text = ''): void => void process.stdout.write(`${text}\n`);

/** Shortens an example to a readable length. */
const short = (text: string): string => (text.length > 260 ? `${text.slice(0, 260)}…` : text);

/** Tallies across every dataset. */
const totals = { checks: 0, failed: 0, known: 0 };
const stillHappening = new Set<string>();

/** Prints one result line, and the problems under it. */
function report(key: string, title: string, problems: readonly string[]): void {
  totals.checks += 1;
  const known = KNOWN_ISSUES[key];
  if (problems.length === 0) {
    say(`  ok     ${title}`);
    return;
  }
  if (known === undefined) totals.failed += 1;
  else {
    totals.known += 1;
    stillHappening.add(key);
  }
  say(`  ${known === undefined ? 'FAIL ' : 'known'}  ${title}`);
  for (const problem of problems) say(`           ${short(problem)}`);
  if (known !== undefined) say(`           known issue: ${known}`);
}

/** Checks the chosen datasets. */
async function main(): Promise<void> {
  const wanted = process.argv.slice(2);
  const names = [...DATASETS, ...TRIALS].map(({ name }) => name);
  const unknown = wanted.filter((name) => !names.includes(name));
  if (unknown.length > 0) {
    say(`No dataset called ${unknown.join(', ')}.`);
    say(`There are: ${names.join(', ')}.`);
    process.exitCode = 1;
    return;
  }
  const chosen = DATASETS.filter((dataset) => wanted.length === 0 || wanted.includes(dataset.name));

  for (const { name, build } of chosen) {
    const dataset = build();
    say(`\n${name}  (${dataset.domain})`);
    say(`  ${dataset.about}`);

    const source = await readAsUser(dataset.source, dataset.domain, 'source');
    const ledger = await readAsUser(dataset.ledger, dataset.domain, 'ledger');
    for (const [side, file, reading] of [
      ['source', dataset.source, source],
      ['ledger', dataset.ledger, ledger],
    ] as const) {
      // Grouped, so ten thousand rows misread the same way are one problem.
      const groups = new Map<string, { count: number; detail: string }>();
      for (const { kind, detail } of reading.problems) {
        const group = groups.get(kind);
        if (group === undefined) groups.set(kind, { count: 1, detail });
        else group.count += 1;
      }
      const size = `${reading.records.length} rows, ${(file.bytes.length / 1_048_576).toFixed(1)} MB`;
      report(
        `${name}/reading-${side}`,
        `reads ${file.name} (${size})`,
        [...groups].map(([kind, { count, detail }]) => `${kind} ×${count}: ${detail}`),
      );
    }
    const isUnread = source.records.length === 0 || ledger.records.length === 0;
    if (isUnread && dataset.domain === 'settlement') {
      say('  matching not checked: a file was refused');
      continue;
    }
    if (isUnread) say('  a file was refused, so matching is checked on the rows as written');
    const left = isUnread ? bankRecordsAsWritten(dataset.source, 'source') : source;
    const right = isUnread ? bankRecordsAsWritten(dataset.ledger, 'ledger') : ledger;

    const { scenarios, result, milliseconds, rightSuggestions, wrongSuggestions } = judge(
      {
        domain: dataset.domain,
        source: left.records,
        ledger: right.records,
        lineOf: new Map([...left.lineOf, ...right.lineOf]),
      },
      dataset.scenarios,
    );
    say(
      `  ${(result.stats.matchRate * 100).toFixed(1)}% matched, ${result.exceptions.length} findings, ` +
        `suggestions ${rightSuggestions} right and ${wrongSuggestions} wrong, ${milliseconds} ms`,
    );
    for (const scenario of scenarios) {
      report(
        `${name}/${scenario.name}`,
        `${scenario.name}  ${scenario.passed}/${scenario.total}  (${scenario.expected})`,
        scenario.problems.map(({ failure, count, example }) => `${failure} ×${count}: ${example}`),
      );
    }
  }

  for (const { name, about, run } of TRIALS) {
    if (wanted.length > 0 && !wanted.includes(name)) continue;
    say(`\n${name}`);
    say(`  ${about}`);
    for (const check of await run()) report(`${name}/${check.name}`, check.title, check.problems);
  }

  const gone = Object.keys(KNOWN_ISSUES).filter(
    (key) => (wanted.length === 0 ? names : wanted).some((name) => key.startsWith(`${name}/`)) && !stillHappening.has(key),
  );
  say(
    `\n${totals.checks} checks: ${totals.checks - totals.failed - totals.known} ok, ` +
      `${totals.known} known issues, ${totals.failed} failed`,
  );
  for (const key of gone) say(`No longer happens, remove it from known-issues.ts: ${key}`);
  if (totals.failed > 0 || gone.length > 0) process.exitCode = 1;
}

void main();
