# Large test datasets

Built to find faults, not to demonstrate the app. Each dataset is a set of real
events (a cheque bounced, a clerk swapped two digits) written out as the two
files a client would send. What truly happened is recorded separately, so the
app's answer is checked against the truth and not against itself.

## Commands

```bash
npm run testdata                          # write the files to fixtures/testdata/
npm run testdata:check                    # run every check except the database
npm run testdata:check -- bank-year scale # run some of them
npm run testdata:database                 # needs a local Supabase, see below
```

`testdata:check` takes about two minutes, most of it in `scale`. Output is the
same on every run apart from the times.

## Datasets

| Name | Rows | What it attacks |
|---|---|---|
| `razorpay-month` | 22,550 | Settlement Recon report against an order export: refunds, disputes, coupons, short payments |
| `razorpay-excel` | 9,920 | Combined report saved from Excel: swapped dates, order numbers stored as numbers, payout totals between rows |
| `bank-year` | 18,096 | Statement against a Tally-style ledger: cheques, charges, bounces, TDS, salaries, typing mistakes |
| `same-price` | 17,170 | Thousands of payments of ₹499 |
| `instalments` | 5,698 | Two to twelve parts; missing, repeated and unlabelled ones |
| `lookalike-references` | 4,863 | References that look the same and are not; `NA`, `CASH`, `0`; Hindi; numbering that restarts |
| `amounts-and-reasons` | 4,580 | Differences of a paisa, very large sums, and whether each stated reason is true |

Each folder also has `answers.csv`: for every line, what happened and what the
app should do. Upload the other two files in the browser to see it for yourself.

## Trials

| Name | What it does |
|---|---|
| `format-grid` | Writes the same 200 transactions 1,600 ways; all must read the same or be refused |
| `damaged-files` | Breaks a good file 4,000 ways; none may crash, or load a wrong figure silently |
| `month-after-month` | Twelve monthly uploads with answers given each time; answers must hold and not spread |
| `scale` | 1,000 to 40,000 rows a side, with times |

## Reading the result

- `ok`: passed.
- `known`: a fault already listed in `known-issues.ts`, with its cause.
- `FAIL`: something new. The command exits with an error.

When a fault is fixed, the check says it "no longer happens" and fails until its
line is removed from `known-issues.ts`.

Expectations say what an accountant needs, so never change one to make a check
pass. The wrong automatic match is the worst outcome and is always reported as
`matched unrelated money`.

## The database checks

These save, answer, re-upload and try to break in, using throwaway users. They
refuse any address that is not this machine. Docker must be running.

```bash
mkdir -p /tmp/testdb && cd /tmp/testdb && supabase init
cp -r <this repo>/supabase/migrations supabase/
supabase start            # prints the Publishable key
cd <this repo>
TESTDATA_SUPABASE_KEY=<publishable key> npm run testdata:database
```

To check the pages too, build and start the app against the same database, then
add `TESTDATA_APP_URL=http://localhost:3111`:

```bash
export NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:54321
export NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=<publishable key>
npm run build && npx next start -p 3111
```

Afterwards run `supabase stop --no-backup` in `/tmp/testdb`, and build again
without those two variables.

## What this does not cover

- **Reading PDFs and photos, and the wording of Gemini's answers.** Both cost
  money per run; use `npm run extraction:report` and `npm run grounding:report`.
- **Real exports.** Razorpay headings come from its published samples. Bank and
  Tally layouts are modelled on common ones and not confirmed against a download.
- **Clicking through the screens.** Pages are opened and measured, not operated.
- **Vercel.** Times are from a laptop.
