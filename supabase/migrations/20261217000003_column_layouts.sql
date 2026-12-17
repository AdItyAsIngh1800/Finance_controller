-- ============================================================================
-- Remembered column choices
--
-- A client's bank exports the same columns every month. Once someone has said
-- which column is which, the next file with the same headings starts filled in.
--
-- Keyed on the headings rather than on a dataset, because the same bank serves
-- many clients. See docs/DATA_MODEL.md §4.9.
-- ============================================================================

create table public.column_layouts (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null default auth.uid() references auth.users (id) on delete cascade,
  domain      dataset_domain not null,
  side        record_side not null,
  -- The headings, reduced to letters and digits. Capped because an index entry
  -- cannot exceed about 2,700 bytes; a longer set of headings is not remembered.
  header_key  text not null check (length(header_key) between 1 and 2000),
  -- Shape: FileLayout in src/core/adapters/columns.ts. Checked again when read.
  layout      jsonb not null check (jsonb_typeof(layout) = 'object'),
  updated_at  timestamptz not null default now(),
  unique (user_id, domain, side, header_key)
);

alter table public.column_layouts enable row level security;

create policy column_layouts_owner_all on public.column_layouts
  for all using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);

revoke all on public.column_layouts from anon;
grant select, insert, update, delete on public.column_layouts to authenticated;

-- ---------------------------------------------------------------------------
-- Money in and out on each side of a dataset
--
-- Shown beside a new file before it loads, so a swapped pair of columns is
-- visible as two totals that disagree. Returned as text because a sum of bigint
-- is numeric, and a JSON number would lose digits.
-- ---------------------------------------------------------------------------
create function public.dataset_side_totals(p_dataset_id uuid)
returns table (side public.record_side, in_minor text, out_minor text)
language sql
stable
security invoker
set search_path = ''
as $$
  select r.side,
         coalesce(sum(r.amount_minor) filter (where r.amount_minor > 0), 0)::text,
         coalesce(sum(r.amount_minor) filter (where r.amount_minor < 0), 0)::text
  from (
    select 'source'::public.record_side as side, amount_minor
    from public.source_records where dataset_id = p_dataset_id and superseded_at is null
    union all
    select 'ledger'::public.record_side, amount_minor
    from public.ledger_entries where dataset_id = p_dataset_id and superseded_at is null
  ) r
  group by r.side;
$$;

revoke execute on function public.dataset_side_totals(uuid) from public, anon;
grant execute on function public.dataset_side_totals(uuid) to authenticated;
