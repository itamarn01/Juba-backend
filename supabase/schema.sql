-- JUBA admin schema. Run once in Supabase: SQL Editor -> New query -> paste -> Run.
-- Safe to re-run: every statement is idempotent.

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------

-- One row per app install. The app creates the id (a random UUID) on first
-- launch, so no sign-up is needed.
create table if not exists public.devices (
  id uuid primary key,
  platform text,
  app_version text,
  language text,
  region text,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  launches integer not null default 1,
  ads_disabled boolean not null default false,
  note text
);

-- Country the device last connected from (ISO code such as "IL"), taken from
-- the IP address on the server. Added after launch, hence the alter.
alter table public.devices add column if not exists country text;

-- JUBA Pro set by hand in the admin panel: 'grant' gives Pro without paying
-- (gifts, testing), 'revoke' shows the free version even to a buyer
-- (testing). Null follows the device's Google Play purchase.
alter table public.devices add column if not exists pro_override text;
do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'devices_pro_override_check'
  ) then
    alter table public.devices add constraint devices_pro_override_check
      check (pro_override in ('grant', 'revoke'));
  end if;
end;
$$;

create index if not exists devices_last_seen_idx on public.devices (last_seen_at desc);

-- Tips bought through Google Play Billing.
create table if not exists public.tips (
  id bigint generated always as identity primary key,
  device_id uuid references public.devices (id) on delete set null,
  product_id text not null,
  order_id text unique,
  price numeric,
  currency text,
  display_price text,
  created_at timestamptz not null default now()
);

create index if not exists tips_device_idx on public.tips (device_id);
create index if not exists tips_created_idx on public.tips (created_at desc);

-- What people do in the app (anonymous usage events), for the funnel in the
-- admin panel. Deleted with their device.
create table if not exists public.events (
  id bigint generated always as identity primary key,
  device_id uuid references public.devices (id) on delete cascade,
  name text not null,
  props jsonb,
  app_version text,
  created_at timestamptz not null default now()
);

create index if not exists events_created_idx on public.events (created_at desc);
create index if not exists events_name_created_idx on public.events (name, created_at desc);
create index if not exists events_device_idx on public.events (device_id);

-- Supabase Auth users allowed into the admin panel.
create table if not exists public.admins (
  user_id uuid primary key references auth.users (id) on delete cascade
);

-- ---------------------------------------------------------------------------
-- Row level security: the anon key (shipped inside the app) cannot read or
-- write any table directly. The app only calls the two functions below.
-- ---------------------------------------------------------------------------

alter table public.devices enable row level security;
alter table public.tips enable row level security;
alter table public.admins enable row level security;
alter table public.events enable row level security;

create or replace function public.is_admin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (select 1 from public.admins where user_id = auth.uid());
$$;

drop policy if exists "admins read devices" on public.devices;
create policy "admins read devices" on public.devices
  for select to authenticated using (public.is_admin());

drop policy if exists "admins update devices" on public.devices;
create policy "admins update devices" on public.devices
  for update to authenticated using (public.is_admin()) with check (public.is_admin());

-- Data deletion requests. The device's tips stay for accounting, unlinked
-- (tips.device_id is set to null by the foreign key).
drop policy if exists "admins delete devices" on public.devices;
create policy "admins delete devices" on public.devices
  for delete to authenticated using (public.is_admin());

drop policy if exists "admins read tips" on public.tips;
create policy "admins read tips" on public.tips
  for select to authenticated using (public.is_admin());

drop policy if exists "admins delete tips" on public.tips;
create policy "admins delete tips" on public.tips
  for delete to authenticated using (public.is_admin());

drop policy if exists "admins read events" on public.events;
create policy "admins read events" on public.events
  for select to authenticated using (public.is_admin());

drop policy if exists "admins read self" on public.admins;
create policy "admins read self" on public.admins
  for select to authenticated using (user_id = auth.uid());

-- Devices with their tip totals, for the admin panel. security_invoker makes
-- the view respect the RLS policies above. Dropped first because d.* changes
-- whenever devices gets a new column, which create or replace cannot handle.
drop view if exists public.device_overview;
create view public.device_overview
with (security_invoker = true) as
select
  d.*,
  d.id::text as id_text,
  count(t.id) filter (where t.product_id <> 'juba_pro')::int as tips_count,
  coalesce(bool_or(t.product_id = 'juba_pro'), false) as has_pro,
  max(t.created_at) as last_tip_at
from public.devices d
left join public.tips t on t.device_id = d.id
group by d.id;

-- ---------------------------------------------------------------------------
-- Functions the app calls with the anon key
-- ---------------------------------------------------------------------------

-- Called on launch, when the app returns to the foreground, and every few
-- minutes while it is open. Returns whether ads are disabled for the device.
create or replace function public.register_device(
  p_device_id uuid,
  p_platform text default null,
  p_app_version text default null,
  p_language text default null,
  p_region text default null,
  p_launch boolean default false
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_ads_disabled boolean;
  v_country text;
begin
  -- Supabase's API sits behind Cloudflare, which adds the caller's country
  -- (by IP) as the cf-ipcountry header. XX means unknown, T1 means Tor.
  v_country := upper(left(
    current_setting('request.headers', true)::json ->> 'cf-ipcountry', 2
  ));
  if v_country !~ '^[A-Z]{2}$' or v_country in ('XX', 'T1') then
    v_country := null;
  end if;

  insert into public.devices (id, platform, app_version, language, region, country)
  values (
    p_device_id,
    left(p_platform, 20),
    left(p_app_version, 20),
    left(p_language, 10),
    left(p_region, 10),
    v_country
  )
  on conflict (id) do update set
    platform = coalesce(excluded.platform, devices.platform),
    app_version = coalesce(excluded.app_version, devices.app_version),
    language = coalesce(excluded.language, devices.language),
    region = coalesce(excluded.region, devices.region),
    country = coalesce(excluded.country, devices.country),
    last_seen_at = now(),
    launches = devices.launches + case when p_launch then 1 else 0 end
  returning ads_disabled into v_ads_disabled;
  return v_ads_disabled;
end;
$$;

-- register_device for app 1.3.0 and later: also returns the device's Pro
-- override. register_device stays for older versions, which expect a boolean.
create or replace function public.register_device_v2(
  p_device_id uuid,
  p_platform text default null,
  p_app_version text default null,
  p_language text default null,
  p_region text default null,
  p_launch boolean default false
)
returns json
language plpgsql
security definer
set search_path = public
as $$
declare
  v_ads_disabled boolean;
  v_pro_override text;
begin
  v_ads_disabled := public.register_device(
    p_device_id, p_platform, p_app_version, p_language, p_region, p_launch
  );
  select pro_override into v_pro_override from public.devices where id = p_device_id;
  return json_build_object('ads_disabled', v_ads_disabled, 'pro_override', v_pro_override);
end;
$$;

-- Called after a tip purchase. order_id is unique, so a retry is harmless.
create or replace function public.record_tip(
  p_device_id uuid,
  p_product_id text,
  p_order_id text,
  p_price numeric default null,
  p_currency text default null,
  p_display_price text default null
)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.devices (id) values (p_device_id) on conflict (id) do nothing;
  insert into public.tips (device_id, product_id, order_id, price, currency, display_price)
  values (
    p_device_id,
    left(p_product_id, 100),
    left(p_order_id, 200),
    p_price,
    left(p_currency, 10),
    left(p_display_price, 30)
  )
  on conflict (order_id) do nothing;
end;
$$;

-- Called by the app with a batch of usage events (at most 50 are kept).
-- Each event is {"name": "calculate", "props": {...}, "ms": <epoch ms>}.
-- Names are short snake_case, props are small objects, and the time is the
-- device's, kept within the last 7 days and never in the future.
create or replace function public.log_events(
  p_device_id uuid,
  p_app_version text default null,
  p_events jsonb default '[]'::jsonb
)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_device_id is null or jsonb_typeof(p_events) <> 'array' then
    return;
  end if;
  insert into public.devices (id) values (p_device_id) on conflict (id) do nothing;
  insert into public.events (device_id, name, props, app_version, created_at)
  select
    p_device_id,
    e ->> 'name',
    case
      when jsonb_typeof(e -> 'props') = 'object' and length((e -> 'props')::text) <= 500
      then e -> 'props'
    end,
    left(p_app_version, 20),
    case
      when e ->> 'ms' ~ '^[0-9]{12,13}$'
      then least(now(), greatest(
        now() - interval '7 days',
        to_timestamp((e ->> 'ms')::bigint / 1000.0)
      ))
      else now()
    end
  from (select value as e from jsonb_array_elements(p_events) limit 50) batch
  where e ->> 'name' ~ '^[a-z_]{1,40}$';
end;
$$;

-- Funnel numbers for the last p_days days. Admins only.
create or replace function public.admin_funnel(p_days integer default 30)
returns json
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_since timestamptz := now() - make_interval(days => greatest(1, least(p_days, 365)));
begin
  if not public.is_admin() then
    raise exception 'not allowed';
  end if;
  return json_build_object(
    'events', (
      select coalesce(json_agg(json_build_object(
        'name', name, 'devices', devices, 'count', total
      ) order by devices desc), '[]'::json)
      from (
        select name, count(distinct device_id)::int as devices, count(*)::int as total
        from events where created_at > v_since group by name
      ) s
    ),
    -- Devices that opened the app on more than one day.
    'returning', (
      select count(*) from (
        select device_id from events
        where name = 'app_open' and created_at > v_since
        group by device_id
        having count(distinct created_at::date) > 1
      ) r
    ),
    'pro_reasons', (
      select coalesce(json_object_agg(reason, n), '{}'::json)
      from (
        select coalesce(props ->> 'reason', '?') as reason, count(*)::int as n
        from events where name = 'pro_viewed' and created_at > v_since
        group by 1
      ) p
    )
  );
end;
$$;

-- Dashboard numbers. Admins only.
create or replace function public.admin_stats()
returns json
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if not public.is_admin() then
    raise exception 'not allowed';
  end if;
  return json_build_object(
    'devices', (select count(*) from devices),
    'online', (select count(*) from devices where last_seen_at > now() - interval '5 minutes'),
    'active_today', (select count(*) from devices where last_seen_at > now() - interval '24 hours'),
    'active_week', (select count(*) from devices where last_seen_at > now() - interval '7 days'),
    'new_week', (select count(*) from devices where created_at > now() - interval '7 days'),
    'ads_disabled', (select count(*) from devices where ads_disabled),
    'tips', (select count(*) from tips where product_id <> 'juba_pro'),
    'pro', (select count(*) from tips where product_id = 'juba_pro'),
    'pro_granted', (select count(*) from devices where pro_override = 'grant'),
    'tip_totals', (
      select coalesce(json_agg(json_build_object('currency', currency, 'total', total)), '[]'::json)
      from (
        select coalesce(currency, '?') as currency, sum(price) as total
        from tips group by 1 order by 2 desc
      ) s
    )
  );
end;
$$;

revoke all on function public.register_device(uuid, text, text, text, text, boolean) from public;
revoke all on function public.register_device_v2(uuid, text, text, text, text, boolean) from public;
revoke all on function public.record_tip(uuid, text, text, numeric, text, text) from public;
revoke all on function public.admin_stats() from public;
revoke all on function public.log_events(uuid, text, jsonb) from public;
revoke all on function public.admin_funnel(integer) from public;
-- Supabase also grants new functions to anon directly, not only through
-- public, so the admin functions are revoked from anon by name. They check
-- is_admin() anyway, but the app has no reason to call them.
revoke all on function public.admin_stats() from anon;
revoke all on function public.admin_funnel(integer) from anon;
revoke all on function public.is_admin() from public, anon;
grant execute on function public.is_admin() to authenticated;
grant execute on function public.register_device(uuid, text, text, text, text, boolean) to anon, authenticated;
grant execute on function public.register_device_v2(uuid, text, text, text, text, boolean) to anon, authenticated;
grant execute on function public.record_tip(uuid, text, text, numeric, text, text) to anon, authenticated;
grant execute on function public.admin_stats() to authenticated;
grant execute on function public.log_events(uuid, text, jsonb) to anon, authenticated;
grant execute on function public.admin_funnel(integer) to authenticated;
