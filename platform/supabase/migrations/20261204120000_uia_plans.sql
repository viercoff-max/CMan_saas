-- 2026-12-04: AI units (UIA) and the Básico plan (docs/PLAN-2026-12-04-uia-freemium-google-mercadopago.md).
--
-- 1 UIA = 1 answer from the AI assistant (one ai_usage.requests). Each plan includes UIA per month
-- (tenants.ai_monthly_uia: Gratis 0, Básico 4000, Pro 12000, Negocio 40000). Extra packs (tenant_uia_packs) never expire
-- and are used only after the month's UIA: ai_usage.pack_used counts the answers of that month paid with packs, so the
-- pack balance = sum(packs.units) - sum(ai_usage.pack_used). tenants.ai_monthly_token_cap stays as a hidden abuse guard.

-- 1) Plans: free | basic | pro | business.
alter table public.tenants drop constraint tenants_plan_check;
alter table public.tenants add constraint tenants_plan_check check (plan in ('free', 'basic', 'pro', 'business'));
alter table public.sales_leads drop constraint sales_leads_plan_check;
alter table public.sales_leads add constraint sales_leads_plan_check check (plan in ('', 'free', 'basic', 'pro', 'business'));

-- 2) Monthly UIA of each tenant (set by the plan; the platform console can change it).
alter table public.tenants add column ai_monthly_uia integer not null default 0
  check (ai_monthly_uia between 0 and 10000000);
update public.tenants set ai_monthly_uia = case plan when 'pro' then 12000 when 'business' then 40000 else 0 end;

-- 3) Answers of a month paid with packs.
alter table public.ai_usage add column pack_used integer not null default 0 check (pack_used >= 0);

-- 4) Packs: bought (ref = the payment id, unique across tenants: a payment is credited once) or granted by the platform.
create table public.tenant_uia_packs (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  units integer not null check (units between 1 and 1000000),
  source text not null check (source in ('purchase', 'grant')),
  ref text check (ref is null or char_length(ref) between 1 and 120),
  created_by uuid,
  created_at timestamptz not null default now()
);
create unique index tenant_uia_packs_ref_key on public.tenant_uia_packs (ref) where ref is not null;
create index tenant_uia_packs_tenant_idx on public.tenant_uia_packs (tenant_id, created_at desc);
alter table public.tenant_uia_packs enable row level security; -- no policies: browser roles see nothing
revoke all on public.tenant_uia_packs from public, anon, authenticated;
grant select, insert, update, delete on public.tenant_uia_packs to service_role;

-- 5) After usage_add: answers beyond the month's UIA are paid with packs (atomic, monotonic).
create or replace function public.uia_mark_pack_used(p_tenant uuid, p_period date)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v integer;
begin
  if p_tenant is null or p_period is null then
    raise exception 'tenant_and_period_required' using errcode = '22004';
  end if;
  update public.ai_usage u
     set pack_used = greatest(u.pack_used, u.requests - t.ai_monthly_uia)
    from public.tenants t
   where t.id = p_tenant and u.tenant_id = p_tenant and u.period = p_period
  returning u.pack_used into v;
  return jsonb_build_object('pack_used', coalesce(v, 0));
end;
$$;
revoke all on function public.uia_mark_pack_used(uuid, date) from public, anon, authenticated;
grant execute on function public.uia_mark_pack_used(uuid, date) to service_role;

-- 6) UIA of a month: allowance, used, and the lifetime pack totals (balance = packs_total - packs_used).
create or replace function public.uia_status(p_tenant uuid, p_period date)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  if p_tenant is null or p_period is null then
    raise exception 'tenant_and_period_required' using errcode = '22004';
  end if;
  return jsonb_build_object(
    'allowance', coalesce((select t.ai_monthly_uia from public.tenants t where t.id = p_tenant), 0),
    'used', coalesce((select u.requests from public.ai_usage u where u.tenant_id = p_tenant and u.period = p_period), 0),
    'packs_total', coalesce((select sum(k.units) from public.tenant_uia_packs k where k.tenant_id = p_tenant), 0),
    'packs_used', coalesce((select sum(u.pack_used) from public.ai_usage u where u.tenant_id = p_tenant), 0));
end;
$$;
revoke all on function public.uia_status(uuid, date) from public, anon, authenticated;
grant execute on function public.uia_status(uuid, date) to service_role;

-- 7) Platform console counts the Básico plan (same function as 20261123100000_platform_console.sql plus 'basic').
create or replace function public.platform_stats(p_now timestamptz, p_days integer default 30, p_tenant uuid default null)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  v_days integer := least(greatest(coalesce(p_days, 30), 1), 90);
  v_today date;
  v_day0 date;
  v_period date;
begin
  if p_now is null then
    raise exception 'invalid_now' using errcode = '22023';
  end if;
  v_today := (p_now at time zone 'UTC')::date;
  v_day0 := v_today - (v_days - 1);
  v_period := date_trunc('month', v_today)::date;

  return jsonb_build_object(
    'tenants', (
      select jsonb_build_object(
        'total', count(*),
        'active', count(*) filter (where t.status = 'active'),
        'suspended', count(*) filter (where t.status = 'suspended'),
        'deleted', count(*) filter (where t.status = 'deleted'),
        'free', count(*) filter (where t.plan = 'free'),
        'basic', count(*) filter (where t.plan = 'basic'),
        'pro', count(*) filter (where t.plan = 'pro'),
        'business', count(*) filter (where t.plan = 'business'))
      from public.tenants t
      where p_tenant is null or t.id = p_tenant),
    'by_day', (
      select coalesce(jsonb_agg(jsonb_build_object('day', to_char(g.day, 'YYYY-MM-DD'), 'count', coalesce(x.n, 0)) order by g.day), '[]'::jsonb)
      from (select v_day0 + i as day from generate_series(0, v_days - 1) as i) g
      left join (
        select (c.created_at at time zone 'UTC')::date as day, count(*) as n
          from public.conversations c
         where (p_tenant is null or c.tenant_id = p_tenant)
           and c.channel <> 'simulator'
           and c.created_at >= (v_day0::timestamp at time zone 'UTC')
         group by 1
      ) x on x.day = g.day),
    'waiting', (
      select jsonb_build_object(
        'total', count(*),
        'urgent', count(*) filter (where c.escalation_reason in ('safety', 'legal')),
        'urgent_tenants', count(distinct c.tenant_id) filter (where c.escalation_reason in ('safety', 'legal')),
        'oldest_urgent_at', min(c.last_message_at) filter (where c.escalation_reason in ('safety', 'legal')))
      from public.conversations c
      where (p_tenant is null or c.tenant_id = p_tenant) and c.status = 'needs_human' and c.channel <> 'simulator'),
    'channels', (
      select coalesce(jsonb_agg(jsonb_build_object('channel', x.channel, 'status', x.status, 'count', x.n) order by x.channel, x.status), '[]'::jsonb)
      from (
        select ch.channel, ch.status, count(*) as n
          from public.channel_accounts ch
         where p_tenant is null or ch.tenant_id = p_tenant
         group by ch.channel, ch.status
      ) x),
    'channel_errors', (
      select coalesce(jsonb_agg(jsonb_build_object('tenant_id', x.tenant_id, 'channel', x.channel) order by x.tenant_id, x.channel), '[]'::jsonb)
      from (
        select ch.tenant_id, ch.channel
          from public.channel_accounts ch
         where ch.status = 'error' and (p_tenant is null or ch.tenant_id = p_tenant)
         order by ch.tenant_id, ch.channel
         limit 100
      ) x),
    'ai', (
      select jsonb_build_object('input', coalesce(sum(u.input_tokens), 0), 'output', coalesce(sum(u.output_tokens), 0))
      from public.ai_usage u
      where u.period = v_period and (p_tenant is null or u.tenant_id = p_tenant)),
    'legal_holds', (
      select jsonb_build_object('total', count(*), 'tenants', count(distinct c.tenant_id))
      from public.conversations c
      where c.legal_hold and (p_tenant is null or c.tenant_id = p_tenant)),
    'activity', (
      select coalesce(jsonb_agg(jsonb_build_object('tenant_id', x.tenant_id, 'last_message_at', x.last_at)), '[]'::jsonb)
      from (
        select c.tenant_id, max(c.last_message_at) as last_at
          from public.conversations c
         where (p_tenant is null or c.tenant_id = p_tenant) and c.channel <> 'simulator'
         group by c.tenant_id
      ) x)
  );
end;
$$;
revoke all on function public.platform_stats(timestamptz, integer, uuid) from public, anon, authenticated;
grant execute on function public.platform_stats(timestamptz, integer, uuid) to service_role;
