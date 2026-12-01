-- Phase A (console AI costs): AI usage per model and the platform's model price list.
-- Apply this migration BEFORE deploying the code that calls these objects (usage_add_model, platform_ai_usage,
-- ai_model_prices). It is purely additive: ai_usage and usage_add are NOT touched (the caps keep reading ai_usage).
-- Test: supabase/tests/ai_usage_models.sql. Used by src/lib/data/supabase/ops.ts and platform.ts.
--
-- Everything here is aggregated counters and platform configuration: no message text, no customer data.

-- ---------------------------------------------------------------------------------------------------------------
-- ai_usage_models: month x model counters per tenant. input_tokens is the input WITHOUT cache (cache has its own
-- columns), so a call's total input = input_tokens + cache_write_tokens + cache_read_tokens (what ai_usage counts).
-- Rows are written only by the service role (usage_add_model); no browser role can read or write them.
-- ---------------------------------------------------------------------------------------------------------------
create table if not exists public.ai_usage_models (
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  period date not null check (period = date_trunc('month', period)::date),
  model text not null check (model ~ '^[a-z0-9][a-z0-9.-]{0,63}$'),
  requests integer not null default 0 check (requests >= 0),
  input_tokens bigint not null default 0 check (input_tokens >= 0),
  cache_write_tokens bigint not null default 0 check (cache_write_tokens >= 0),
  cache_read_tokens bigint not null default 0 check (cache_read_tokens >= 0),
  output_tokens bigint not null default 0 check (output_tokens >= 0),
  updated_at timestamptz not null default now(),
  primary key (tenant_id, period, model)
);
alter table public.ai_usage_models enable row level security;
revoke all on public.ai_usage_models from public, anon, authenticated;
grant all on public.ai_usage_models to service_role;

-- ---------------------------------------------------------------------------------------------------------------
-- ai_model_prices: platform-level price list (USD per million tokens). Edited from the platform console.
-- Source of the seed: https://platform.claude.com/docs/en/about-claude/pricing, read on 2026-11-30.
-- Cache write is the 5-minute price (the engine uses cache_control "ephemeral" without a 1 h TTL).
-- Haiku 5.5 costs more for prompts over 100,000 tokens (0.50 / 0.625 / 0.05 / 2.50); ours are far smaller, so the
-- first tier is used. List prices: no taxes, no batch discounts.
-- ---------------------------------------------------------------------------------------------------------------
create table if not exists public.ai_model_prices (
  model text primary key check (model ~ '^[a-z0-9][a-z0-9.-]{0,63}$'),
  label text not null default '' check (char_length(label) <= 80),
  input_per_mtok numeric(12,4) not null check (input_per_mtok >= 0),
  cache_write_per_mtok numeric(12,4) not null check (cache_write_per_mtok >= 0),
  cache_read_per_mtok numeric(12,4) not null check (cache_read_per_mtok >= 0),
  output_per_mtok numeric(12,4) not null check (output_per_mtok >= 0),
  updated_at timestamptz not null default now(),
  updated_by uuid
);
alter table public.ai_model_prices enable row level security;
revoke all on public.ai_model_prices from public, anon, authenticated;
grant all on public.ai_model_prices to service_role;

insert into public.ai_model_prices (model, label, input_per_mtok, cache_write_per_mtok, cache_read_per_mtok, output_per_mtok) values
  ('claude-haiku-5-5',  'Claude Haiku 5.5',  0.10, 0.125, 0.01, 0.50),
  ('claude-sonnet-5-5', 'Claude Sonnet 5.5', 2,    2.50,  0.10, 10),
  ('claude-opus-5-5',   'Claude Opus 5.5',   4,    5,     0.20, 20),
  ('claude-fable-5-2',  'Claude Fable 5.2',  8,    10,    0.20, 40)
on conflict (model) do nothing;

-- ---------------------------------------------------------------------------------------------------------------
-- usage_add_model: atomic upsert that ADDS to (tenant, month, model). Same contract as usage_add: SECURITY DEFINER,
-- search_path = '', executable only by service_role. The app passes p_tenant through scoped(...).rpc (forced).
-- ---------------------------------------------------------------------------------------------------------------
create or replace function public.usage_add_model(
  p_tenant uuid, p_period date, p_model text, p_requests integer,
  p_input bigint, p_cache_write bigint, p_cache_read bigint, p_output bigint)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v public.ai_usage_models%rowtype;
begin
  if p_tenant is null or p_period is null then
    raise exception 'tenant_and_period_required' using errcode = '22004';
  end if;
  if p_model is null or p_model !~ '^[a-z0-9][a-z0-9.-]{0,63}$' then
    raise exception 'invalid_model' using errcode = '22023';
  end if;
  insert into public.ai_usage_models as u (tenant_id, period, model, requests, input_tokens, cache_write_tokens, cache_read_tokens, output_tokens, updated_at)
  values (p_tenant, p_period, p_model, greatest(coalesce(p_requests, 0), 0), greatest(coalesce(p_input, 0), 0),
          greatest(coalesce(p_cache_write, 0), 0), greatest(coalesce(p_cache_read, 0), 0), greatest(coalesce(p_output, 0), 0), now())
  on conflict (tenant_id, period, model) do update set
    requests           = u.requests + excluded.requests,
    input_tokens       = u.input_tokens + excluded.input_tokens,
    cache_write_tokens = u.cache_write_tokens + excluded.cache_write_tokens,
    cache_read_tokens  = u.cache_read_tokens + excluded.cache_read_tokens,
    output_tokens      = u.output_tokens + excluded.output_tokens,
    updated_at         = now()
  returning u.* into v;
  return jsonb_build_object('requests', v.requests, 'input_tokens', v.input_tokens, 'cache_write_tokens', v.cache_write_tokens,
                            'cache_read_tokens', v.cache_read_tokens, 'output_tokens', v.output_tokens);
end;
$$;

-- ---------------------------------------------------------------------------------------------------------------
-- platform_ai_usage(p_now, p_months, p_tenant): read-only, CROSS-TENANT when p_tenant is null (platform console only,
-- after platformAdmins.isPlatformAdmin). Returns a jsonb array, oldest month first, for the last p_months (1..12,
-- the month of p_now included):
--   { period 'YYYY-MM-01',
--     total  { requests, input, output }   -- ai_usage of that month (input = ALL input, cache included)
--     models [ { model, requests, input, cache_write, cache_read, output } ] }  -- ai_usage_models, by model
-- The console computes "without breakdown" = total - sum(models), never negative.
-- ---------------------------------------------------------------------------------------------------------------
create or replace function public.platform_ai_usage(p_now timestamptz, p_months integer default 6, p_tenant uuid default null)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  v_months integer := least(greatest(coalesce(p_months, 6), 1), 12);
  v_cur date;
begin
  if p_now is null then
    raise exception 'invalid_now' using errcode = '22023';
  end if;
  v_cur := date_trunc('month', p_now at time zone 'UTC')::date;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'period', to_char(g.period, 'YYYY-MM-DD'),
      'total', (
        select jsonb_build_object('requests', coalesce(sum(u.requests), 0), 'input', coalesce(sum(u.input_tokens), 0), 'output', coalesce(sum(u.output_tokens), 0))
          from public.ai_usage u
         where u.period = g.period and (p_tenant is null or u.tenant_id = p_tenant)),
      'models', (
        select coalesce(jsonb_agg(jsonb_build_object(
                 'model', x.model, 'requests', x.requests, 'input', x.input, 'cache_write', x.cache_write, 'cache_read', x.cache_read, 'output', x.output
               ) order by x.model), '[]'::jsonb)
          from (
            select m.model, sum(m.requests) as requests, sum(m.input_tokens) as input, sum(m.cache_write_tokens) as cache_write,
                   sum(m.cache_read_tokens) as cache_read, sum(m.output_tokens) as output
              from public.ai_usage_models m
             where m.period = g.period and (p_tenant is null or m.tenant_id = p_tenant)
             group by m.model
          ) x)
    ) order by g.period)
    from (select (v_cur - (i * interval '1 month'))::date as period from generate_series(0, v_months - 1) as i) g
  ), '[]'::jsonb);
end;
$$;

revoke all on function public.usage_add_model(uuid, date, text, integer, bigint, bigint, bigint, bigint) from public, anon, authenticated;
revoke all on function public.platform_ai_usage(timestamptz, integer, uuid) from public, anon, authenticated;
grant execute on function public.usage_add_model(uuid, date, text, integer, bigint, bigint, bigint, bigint) to service_role;
grant execute on function public.platform_ai_usage(timestamptz, integer, uuid) to service_role;
