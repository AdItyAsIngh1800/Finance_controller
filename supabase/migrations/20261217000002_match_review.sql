-- ============================================================================
-- Match review — suggestions, answers, hand-made pairs, and intact old runs
--
-- Until now every match counted as reconciled, however it was found. The engine
-- now only *suggests* a pair whose references do not agree, so the database has
-- to hold a question, the answer to it, and the totals as answers arrive.
--
-- The rule this changes: a run's counts used to be fixed once saved. Its
-- findings still are. Its totals now follow the reviewer's answers, recounted
-- in the same transaction as each answer, so no page can disagree with another.
--
-- Every function is `security invoker`: the caller's own policies decide what
-- can be read and written.
--
-- @see docs/DATA_MODEL.md §4.6, §4.8
-- ============================================================================

alter type public.match_tier add value 'MANUAL';

create type public.match_status as enum ('auto', 'suggested', 'accepted', 'rejected');

-- ---------------------------------------------------------------------------
-- Columns
-- ---------------------------------------------------------------------------
alter table public.matches
  add column status      public.match_status not null default 'auto',
  -- What the records said, not which rows they were. Uploading a file again
  -- gives every row a new id, and the answer has to survive that.
  add column source_keys text[] not null default '{}',
  add column ledger_keys text[] not null default '{}',
  -- Set only where a person answered *here*. A later run that merely carries an
  -- answer forward leaves it null, so the latest answer is always the latest
  -- `decided_at`.
  add column decided_at  timestamptz;

alter table public.exceptions
  add column record_key    text not null default '',
  add column status_set_at timestamptz,
  -- Findings that apply only if a suggestion is turned down are saved with it
  -- and stay inactive until then. Readers must filter on `active`.
  add column match_id      uuid references public.matches (id) on delete cascade,
  add column active        boolean not null default true;

create index exceptions_match_idx on public.exceptions (match_id) where match_id is not null;

alter table public.recon_runs
  add column suggested_count integer not null default 0;

-- Null for rows in the current file. Set when a newer file replaces one that a
-- run has used, so the run can still show what it was talking about.
alter table public.source_records add column superseded_at timestamptz;
alter table public.ledger_entries add column superseded_at timestamptz;

-- ---------------------------------------------------------------------------
-- replace_csv_side — now keeps the rows that earlier runs refer to
-- ---------------------------------------------------------------------------
create or replace function public.replace_csv_side(
  p_dataset_id uuid,
  p_side       public.record_side,
  p_rows       jsonb
) returns integer
language plpgsql
security invoker
set search_path = ''
set statement_timeout = '60s'
as $$
declare
  v_table    text := case p_side when 'source' then 'source_records' else 'ledger_entries' end;
  v_last_run timestamptz;
  v_inserted integer;
begin
  -- RLS hides other users' datasets, so "not found" also means "not yours".
  -- The row lock makes two uploads to one dataset take turns; without it both
  -- could clear the old rows first and then both insert, doubling them.
  perform 1 from public.datasets where id = p_dataset_id for update;
  if not found then
    raise exception 'Dataset not found.' using errcode = 'P0002';
  end if;

  select max(created_at) into v_last_run from public.recon_runs where dataset_id = p_dataset_id;

  -- Records confirmed from documents are untouched by both statements: a person
  -- checked those, and the file being replaced is not where they came from.
  --
  -- Rows no run has seen are simply deleted, so correcting a file several times
  -- before reconciling leaves nothing behind.
  execute format(
    'delete from public.%I
      where dataset_id = $1 and origin = ''csv'' and superseded_at is null
        and ($2 is null or created_at > $2)', v_table)
    using p_dataset_id, v_last_run;
  execute format(
    'update public.%I set superseded_at = now()
      where dataset_id = $1 and origin = ''csv'' and superseded_at is null', v_table)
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
-- save_recon_run — now stores statuses, and each suggestion's fallback findings
-- ---------------------------------------------------------------------------
create or replace function public.save_recon_run(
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
     suggested_count, exception_count, match_rate, duration_ms)
  select v_user, p_dataset_id, r.params, r.source_count, r.ledger_count, r.matched_count,
         coalesce(r.suggested_count, 0), r.exception_count, r.match_rate, r.duration_ms
  from jsonb_to_record(p_run) as r(
    params jsonb, source_count integer, ledger_count integer, matched_count integer,
    suggested_count integer, exception_count integer, match_rate real, duration_ms integer)
  returning id into v_run;

  -- One statement, so each suggestion's id is known when its fallback findings
  -- are written. Foreign keys are checked at the end of the statement.
  with incoming as materialized (
    select gen_random_uuid() as id, r.*
    from jsonb_to_recordset(p_matches) as r(
      source_record_ids uuid[], ledger_entry_ids uuid[], tier public.match_tier,
      status public.match_status, source_keys text[], ledger_keys text[],
      amount_delta_minor bigint, day_delta integer, rationale text, if_rejected jsonb)
  ), saved as (
    insert into public.matches
      (id, user_id, recon_run_id, source_record_ids, ledger_entry_ids, tier, status,
       source_keys, ledger_keys, amount_delta_minor, day_delta, rationale)
    select i.id, v_user, v_run, i.source_record_ids, i.ledger_entry_ids, i.tier,
           coalesce(i.status, 'auto'), coalesce(i.source_keys, '{}'), coalesce(i.ledger_keys, '{}'),
           i.amount_delta_minor, i.day_delta, i.rationale
    from incoming i
  )
  insert into public.exceptions
    (user_id, recon_run_id, match_id, active, type, severity, source_record_ids,
     ledger_entry_ids, stated_reason, evidence, suggested_action, record_key, status)
  select v_user, v_run, i.id, false, e.type, e.severity, e.source_record_ids,
         e.ledger_entry_ids, e.stated_reason, e.evidence, e.suggested_action,
         coalesce(e.record_key, ''), coalesce(e.status, 'flagged')
  from incoming i
  cross join lateral jsonb_to_recordset(coalesce(i.if_rejected, '[]'::jsonb)) as e(
    type public.exception_type, severity public.exception_severity,
    source_record_ids uuid[], ledger_entry_ids uuid[], stated_reason text,
    evidence jsonb, suggested_action text, record_key text, status public.exception_status);

  insert into public.exceptions
    (user_id, recon_run_id, type, severity, source_record_ids, ledger_entry_ids,
     stated_reason, evidence, suggested_action, record_key, status)
  select v_user, v_run, r.type, r.severity, r.source_record_ids, r.ledger_entry_ids,
         r.stated_reason, r.evidence, r.suggested_action,
         coalesce(r.record_key, ''), coalesce(r.status, 'flagged')
  from jsonb_to_recordset(p_exceptions) as r(
    type public.exception_type, severity public.exception_severity,
    source_record_ids uuid[], ledger_entry_ids uuid[], stated_reason text,
    evidence jsonb, suggested_action text, record_key text, status public.exception_status);

  return v_run;
end;
$$;

-- ---------------------------------------------------------------------------
-- refresh_run_totals — recount a run from its rows
--
-- Counted from scratch rather than adjusted, so a total cannot drift. Safe to
-- call at any time: it only ever writes what the rows already say.
-- ---------------------------------------------------------------------------
create function public.refresh_run_totals(p_run_id uuid) returns void
language plpgsql
security invoker
set search_path = ''
as $$
begin
  -- A contested group is settled once a person has paired everything in it.
  update public.exceptions e
     set active = not settled.yes
    from (
      select x.id,
             (x.source_record_ids || x.ledger_entry_ids) <@ coalesce((
               select array_agg(paired.id)
               from public.matches m
               cross join lateral unnest(m.source_record_ids || m.ledger_entry_ids) as paired(id)
               where m.recon_run_id = p_run_id and m.tier = 'MANUAL' and m.status = 'accepted'
             ), '{}'::uuid[]) as yes
      from public.exceptions x
      where x.recon_run_id = p_run_id and x.type = 'DUPLICATE_SUSPECTED'
    ) settled
   where e.id = settled.id and e.active = settled.yes;

  update public.recon_runs r
     set matched_count   = m.matched,
         suggested_count = m.suggested,
         exception_count = (
           select count(*) from public.exceptions e where e.recon_run_id = p_run_id and e.active
         ),
         match_rate = case when r.source_count = 0 then 0 else m.matched::real / r.source_count end
    from (
      select coalesce(sum(cardinality(source_record_ids))
                        filter (where status in ('auto', 'accepted')), 0)::integer as matched,
             coalesce(sum(cardinality(source_record_ids))
                        filter (where status = 'suggested'), 0)::integer as suggested
      from public.matches where recon_run_id = p_run_id
    ) m
   where r.id = p_run_id;
end;
$$;

-- ---------------------------------------------------------------------------
-- decide_matches — accept, reject or reopen one suggestion or many
-- ---------------------------------------------------------------------------
create function public.decide_matches(
  p_match_ids uuid[],
  p_status    public.match_status
) returns integer
language plpgsql
security invoker
set search_path = ''
set statement_timeout = '60s'
as $$
declare
  v_runs    uuid[];
  v_wanted  integer := (select count(distinct id) from unnest(p_match_ids) as id);
  v_updated integer;
begin
  if p_status = 'auto' then
    raise exception 'Only the engine can mark a match automatic.' using errcode = '22023';
  end if;

  select array_agg(distinct recon_run_id order by recon_run_id) into v_runs
  from public.matches where id = any (p_match_ids);

  -- Answers to one run take turns, so each recount sees the one before it.
  perform 1 from public.recon_runs where id = any (v_runs) order by id for update;

  update public.matches
     set status = p_status, decided_at = now()
   where id = any (p_match_ids)
     -- The references agree on these; nobody was asked.
     and status <> 'auto'
     -- A hand-made pair can only be undone. Making it again goes through
     -- pair_records, which checks that its records are still free.
     and (tier <> 'MANUAL' or p_status = 'rejected');
  get diagnostics v_updated = row_count;

  -- All or nothing. Rows hidden by RLS are missing here too.
  if v_updated <> v_wanted then
    raise exception 'Some of those matches could not be changed.' using errcode = 'P0002';
  end if;

  update public.exceptions
     set active = (p_status = 'rejected')
   where match_id = any (p_match_ids);

  perform public.refresh_run_totals(run_id) from unnest(v_runs) as run_id;
  return v_updated;
end;
$$;

-- ---------------------------------------------------------------------------
-- pair_records — match records from a contested group by hand
-- ---------------------------------------------------------------------------
create function public.pair_records(
  p_exception_id uuid,
  p_pairs        jsonb
) returns integer
language plpgsql
security invoker
set search_path = ''
set statement_timeout = '60s'
as $$
declare
  v_group    public.exceptions%rowtype;
  v_ids      uuid[];
  v_inserted integer;
begin
  select * into v_group from public.exceptions where id = p_exception_id;
  if not found or v_group.type <> 'DUPLICATE_SUSPECTED' then
    raise exception 'That group could not be found.' using errcode = 'P0002';
  end if;
  perform 1 from public.recon_runs where id = v_group.recon_run_id for update;

  if exists (
    select 1 from jsonb_to_recordset(p_pairs) as p(source_record_ids uuid[], ledger_entry_ids uuid[])
    where coalesce(cardinality(p.source_record_ids), 0) = 0
       or coalesce(cardinality(p.ledger_entry_ids), 0) <> 1
       or not p.source_record_ids <@ v_group.source_record_ids
       or not p.ledger_entry_ids <@ v_group.ledger_entry_ids
  ) then
    raise exception 'Each pair needs payments and one ledger entry from this group.'
      using errcode = '22023';
  end if;

  select array_agg(id) into v_ids
  from jsonb_to_recordset(p_pairs) as p(source_record_ids uuid[], ledger_entry_ids uuid[])
  cross join lateral unnest(p.source_record_ids || p.ledger_entry_ids) as id;

  -- A record counted in two matches would be reconciled twice.
  if (select count(*) <> count(distinct id) from unnest(v_ids) as id)
     or exists (
       select 1 from public.matches m
       where m.recon_run_id = v_group.recon_run_id and m.status <> 'rejected'
         and (m.source_record_ids || m.ledger_entry_ids) && v_ids
     ) then
    raise exception 'One of those records is already matched.' using errcode = '23505';
  end if;

  insert into public.matches
    (user_id, recon_run_id, source_record_ids, ledger_entry_ids, tier, status, source_keys,
     ledger_keys, decided_at, amount_delta_minor, day_delta, rationale)
  select auth.uid(), v_group.recon_run_id, p.source_record_ids, p.ledger_entry_ids, 'MANUAL',
         'accepted', p.source_keys, p.ledger_keys, now(), p.amount_delta_minor, p.day_delta,
         'Paired by hand.'
  from jsonb_to_recordset(p_pairs) as p(
    source_record_ids uuid[], ledger_entry_ids uuid[], source_keys text[], ledger_keys text[],
    amount_delta_minor bigint, day_delta integer);
  get diagnostics v_inserted = row_count;

  perform public.refresh_run_totals(v_group.recon_run_id);
  return v_inserted;
end;
$$;

-- Postgres lets every role execute a new function by default.
revoke execute on function public.refresh_run_totals(uuid) from public, anon;
revoke execute on function public.decide_matches(uuid[], public.match_status) from public, anon;
revoke execute on function public.pair_records(uuid, jsonb) from public, anon;
grant execute on function public.refresh_run_totals(uuid) to authenticated;
grant execute on function public.decide_matches(uuid[], public.match_status) to authenticated;
grant execute on function public.pair_records(uuid, jsonb) to authenticated;
