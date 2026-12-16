-- ============================================================================
-- Atomic writes — uploads and runs are saved whole or not at all
--
-- Both writes used to be a series of separate API requests, each its own
-- transaction. Reproduced on 17 December 2026:
--
--   * An upload that failed partway had already deleted the previous rows, and
--     left 500 rows of the new file behind as though it had succeeded.
--   * Re-uploading a CSV also deleted records confirmed from documents.
--   * Confirming one document twice put it in the ledger twice.
--
-- Both functions are `security invoker`: they run as the signed-in user, so the
-- policies in the initial schema still decide what can be read and written. A
-- `security definer` function would bypass them.
--
-- @see docs/DATA_MODEL.md §4.8
-- ============================================================================

-- ---------------------------------------------------------------------------
-- One record per extraction
--
-- A constraint rather than a check in application code, because two requests
-- arriving together would both pass the check. CSV rows have a null
-- extraction_id and are unaffected: nulls are distinct in a unique index.
-- ---------------------------------------------------------------------------
create unique index source_records_extraction_key on public.source_records (extraction_id);
create unique index ledger_entries_extraction_key on public.ledger_entries (extraction_id);

-- ---------------------------------------------------------------------------
-- replace_csv_side — swap one side's CSV rows for the contents of a new file
-- ---------------------------------------------------------------------------
create function public.replace_csv_side(
  p_dataset_id uuid,
  p_side       public.record_side,
  p_rows       jsonb
) returns integer
language plpgsql
security invoker
set search_path = ''
-- The API role's default is 8 seconds, sized for one batch of 500 rows. This
-- writes a whole file in one statement.
set statement_timeout = '60s'
as $$
declare
  v_table    text := case p_side when 'source' then 'source_records' else 'ledger_entries' end;
  v_inserted integer;
begin
  -- RLS hides other users' datasets, so "not found" also means "not yours".
  -- The row lock makes two uploads to one dataset take turns; without it both
  -- could delete first and then both insert, leaving the rows doubled.
  perform 1 from public.datasets where id = p_dataset_id for update;
  if not found then
    raise exception 'Dataset not found.' using errcode = 'P0002';
  end if;

  -- Records confirmed from documents are kept: a person checked those, and the
  -- CSV being replaced is not where they came from.
  execute format('delete from public.%I where dataset_id = $1 and origin = ''csv''', v_table)
    using p_dataset_id;

  execute format(
    'insert into public.%I
       (user_id, dataset_id, external_ref, normalized_ref, txn_date, amount_minor, description, detail, origin)
     select (select auth.uid()), $1, r.external_ref, r.normalized_ref, r.txn_date, r.amount_minor,
            r.description, r.detail, ''csv''
     from jsonb_to_recordset($2) as r(
       external_ref text, normalized_ref text, txn_date date, amount_minor bigint,
       description text, detail jsonb)', v_table)
    using p_dataset_id, p_rows;

  get diagnostics v_inserted = row_count;
  return v_inserted;
end;
$$;

-- ---------------------------------------------------------------------------
-- save_recon_run — a run together with everything it found
--
-- A run saved without its exceptions reads as "nothing wrong", which is the
-- one thing this tool must never say by accident.
-- ---------------------------------------------------------------------------
create function public.save_recon_run(
  p_dataset_id uuid,
  p_run        jsonb,
  p_matches    jsonb,
  p_exceptions jsonb
) returns uuid
language plpgsql
security invoker
set search_path = ''
set statement_timeout = '60s'
as $$
declare
  v_user uuid := auth.uid();
  v_run  uuid;
begin
  perform 1 from public.datasets where id = p_dataset_id;
  if not found then
    raise exception 'Dataset not found.' using errcode = 'P0002';
  end if;

  insert into public.recon_runs
    (user_id, dataset_id, params, source_count, ledger_count, matched_count,
     exception_count, match_rate, duration_ms)
  select v_user, p_dataset_id, r.params, r.source_count, r.ledger_count, r.matched_count,
         r.exception_count, r.match_rate, r.duration_ms
  from jsonb_to_record(p_run) as r(
    params jsonb, source_count integer, ledger_count integer, matched_count integer,
    exception_count integer, match_rate real, duration_ms integer)
  returning id into v_run;

  insert into public.matches
    (user_id, recon_run_id, source_record_ids, ledger_entry_ids, tier,
     amount_delta_minor, day_delta, rationale)
  select v_user, v_run, r.source_record_ids, r.ledger_entry_ids, r.tier,
         r.amount_delta_minor, r.day_delta, r.rationale
  from jsonb_to_recordset(p_matches) as r(
    source_record_ids uuid[], ledger_entry_ids uuid[], tier public.match_tier,
    amount_delta_minor bigint, day_delta integer, rationale text);

  insert into public.exceptions
    (user_id, recon_run_id, type, severity, source_record_ids, ledger_entry_ids,
     stated_reason, evidence, suggested_action)
  select v_user, v_run, r.type, r.severity, r.source_record_ids, r.ledger_entry_ids,
         r.stated_reason, r.evidence, r.suggested_action
  from jsonb_to_recordset(p_exceptions) as r(
    type public.exception_type, severity public.exception_severity,
    source_record_ids uuid[], ledger_entry_ids uuid[], stated_reason text,
    evidence jsonb, suggested_action text);

  return v_run;
end;
$$;

-- Postgres lets every role execute a new function by default. Signed-out
-- callers have no business with either of these.
revoke execute on function public.replace_csv_side(uuid, public.record_side, jsonb) from public, anon;
revoke execute on function public.save_recon_run(uuid, jsonb, jsonb, jsonb) from public, anon;
grant execute on function public.replace_csv_side(uuid, public.record_side, jsonb) to authenticated;
grant execute on function public.save_recon_run(uuid, jsonb, jsonb, jsonb) to authenticated;
