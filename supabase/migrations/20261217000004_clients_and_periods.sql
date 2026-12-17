-- ============================================================================
-- Clients and periods
--
-- A dataset used to be a typed name in one flat list. It is now one client's
-- account for one calendar month, so a month can be read across every client.
--
-- `datasets.name` is the account name, such as "HDFC current".
--
-- The new columns may be empty: the site that was live before this migration
-- creates datasets without them, and has to keep working until it is replaced.
--
-- @see docs/DATA_MODEL.md §4.1, §4.10
-- ============================================================================

create table public.clients (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null default auth.uid() references auth.users (id) on delete cascade,
  name       text not null check (name = trim(name) and length(name) between 1 and 120),
  created_at timestamptz not null default now(),
  -- What datasets point at, so that a link carries the owner with it.
  unique (id, user_id)
);

-- "Acme" and "acme" are one client typed twice.
create unique index clients_name_key on public.clients (user_id, lower(name));

alter table public.clients enable row level security;

create policy clients_owner_all on public.clients
  for all using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);

revoke all on public.clients from anon;
grant select, insert, update, delete on public.clients to authenticated;

-- ---------------------------------------------------------------------------
-- datasets — whose, and which month
-- ---------------------------------------------------------------------------
alter table public.datasets
  add column client_id uuid,
  -- The first day of the month.
  add column period    date check (extract(day from period) = 1),
  add constraint datasets_client_and_period check ((client_id is null) = (period is null)),
  -- Checks the owner as well as the client. A foreign key on client_id alone
  -- would accept another user's client, because Postgres does not apply RLS
  -- when it checks one.
  --
  -- No cascade: a client that still has datasets cannot be deleted, so one
  -- click cannot remove a year of work.
  add constraint datasets_client_fkey
    foreign key (client_id, user_id) references public.clients (id, user_id);

-- The same account cannot be started twice for one month. The owner is included
-- so that an attempt to use another user's client is always refused by the link
-- above; "already exists" would tell them what that client has.
create unique index datasets_account_period_key
  on public.datasets (client_id, user_id, lower(name), domain, period);

-- ---------------------------------------------------------------------------
-- month_overview — what every account still needs in one month
--
-- One row per dataset, plus any dataset that has no client and month, so none
-- can go missing from the overview. It returns facts; `datasetStatus` in
-- src/lib/dataset-status.ts turns them into words.
-- ---------------------------------------------------------------------------

-- "The newest current row of one side" without reading the whole side.
create index source_records_newest_idx on public.source_records (dataset_id, created_at desc)
  where superseded_at is null;
create index ledger_entries_newest_idx on public.ledger_entries (dataset_id, created_at desc)
  where superseded_at is null;

create function public.month_overview(p_period date)
returns table (
  dataset_id        uuid,
  client_id         uuid,
  client_name       text,
  account           text,
  domain            public.dataset_domain,
  period            date,
  source_loaded_at  timestamptz,
  ledger_loaded_at  timestamptz,
  documents_waiting bigint,
  run_id            uuid,
  run_at            timestamptz,
  match_rate        real,
  open_suggestions  bigint,
  open_exceptions   bigint,
  next_dataset_id   uuid
)
language sql
stable
security invoker
set search_path = ''
as $$
  select d.id, d.client_id, c.name, d.name, d.domain, d.period,
         source.created_at, ledger.created_at,
         (select count(*)
            from public.extractions x
            join public.documents f on f.id = x.document_id
           where f.dataset_id = d.id and x.status in ('pending', 'needs_review', 'failed')),
         run.id, run.created_at, run.match_rate,
         (select count(*) from public.matches m
           where m.recon_run_id = run.id and m.status = 'suggested'),
         (select count(*) from public.exceptions e
           where e.recon_run_id = run.id and e.active and e.status <> 'resolved'),
         -- At most one: the unique index above allows no second.
         (select n.id from public.datasets n
           where n.client_id = d.client_id and lower(n.name) = lower(d.name)
             and n.domain = d.domain
             and n.period = (d.period + interval '1 month')::date)
  from public.datasets d
  left join public.clients c on c.id = d.client_id
  left join lateral (
    select r.created_at from public.source_records r
     where r.dataset_id = d.id and r.superseded_at is null
     order by r.created_at desc limit 1
  ) source on true
  left join lateral (
    select r.created_at from public.ledger_entries r
     where r.dataset_id = d.id and r.superseded_at is null
     order by r.created_at desc limit 1
  ) ledger on true
  left join lateral (
    select r.id, r.created_at, r.match_rate from public.recon_runs r
     where r.dataset_id = d.id
     order by r.created_at desc limit 1
  ) run on true
  where d.period = p_period or d.period is null;
$$;

revoke execute on function public.month_overview(date) from public, anon;
grant execute on function public.month_overview(date) to authenticated;
