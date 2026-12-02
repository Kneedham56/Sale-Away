-- Photo inbox: her iPhone Shortcut uploads photos here. Server only: RLS on, no policies.
create table public.inbox_keys (
  workspace_id uuid primary key references public.workspaces (id) on delete cascade,
  key_hash text not null unique,        -- SHA-256 of the key; the key itself is shown once and never stored
  created_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  last_used_at timestamptz
);
alter table public.inbox_keys enable row level security;

create table public.inbox_photos (
  id uuid primary key default gen_random_uuid(),
  seq bigint generated always as identity,   -- the order they arrived = the order she took them
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  sha256 text not null,
  storage_path text not null,
  thumb_path text not null,
  status text not null default 'waiting' check (status in ('waiting', 'used', 'removed')),
  item_id uuid references public.items (id) on delete set null,
  changed_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  unique (workspace_id, sha256)              -- the same photo sent twice (a retry) is kept once
);
create index inbox_photos_waiting_idx on public.inbox_photos (workspace_id, status, seq);
alter table public.inbox_photos enable row level security;

-- Item, photo rows and "used" marks in one transaction: all of it or none of it.
-- Refuses if any photo isn't waiting any more, so a double tap or second device can't make duplicates.
create or replace function public.inbox_save_item(ws uuid, item jsonb, photos jsonb, note_ids uuid[])
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  iid uuid := (item ->> 'id')::uuid;
  n int;
begin
  if jsonb_array_length(photos) = 0 then raise exception 'No photos for this item.'; end if;
  insert into public.items (id, workspace_id, title, kind, status, source_id, date_sourced, storage_location, cost,
                            condition, condition_grade, weight_oz, length_in, width_in, height_in)
  values (iid, ws, item ->> 'title', 'general', 'intake', (item ->> 'source_id')::uuid, (item ->> 'date_sourced')::date,
          item ->> 'storage_location', (item ->> 'cost')::numeric, item ->> 'condition', item ->> 'condition_grade',
          (item ->> 'weight_oz')::numeric, (item ->> 'length_in')::numeric, (item ->> 'width_in')::numeric, (item ->> 'height_in')::numeric);

  insert into public.item_photos (workspace_id, item_id, storage_path, jpeg_path, thumb_path, sort_order)
  select ws, iid, p ->> 'storage_path', p ->> 'storage_path', p ->> 'thumb_path', (ord - 1)::int
  from jsonb_array_elements(photos) with ordinality as t(p, ord);

  update public.inbox_photos set status = 'used', item_id = iid, changed_at = now()
  where workspace_id = ws and status = 'waiting'
    and id in (select (p ->> 'inbox_id')::uuid from jsonb_array_elements(photos) as t(p));
  get diagnostics n = row_count;
  if n <> jsonb_array_length(photos) then raise exception 'Some of these photos were already used.'; end if;

  update public.inbox_photos set status = 'used', item_id = iid, changed_at = now()
  where workspace_id = ws and status = 'waiting' and id = any (note_ids);

  insert into public.item_events (workspace_id, item_id, action, note)
  values (ws, iid, 'Added from phone photos', jsonb_array_length(photos) || ' photos');
end;
$$;
revoke all on function public.inbox_save_item(uuid, jsonb, jsonb, uuid[]) from public, anon, authenticated;
grant execute on function public.inbox_save_item(uuid, jsonb, jsonb, uuid[]) to service_role;
