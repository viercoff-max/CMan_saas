-- 2026-12-04: Mercado Pago billing (monthly subscriptions + one-time UIA packs). Purely additive: the Stripe tables of
-- 20261201120000_billing.sql are untouched (Stripe stays in the code, turned off with BILLING_PROVIDER).
-- Apply BEFORE deploying code with BILLING_PROVIDER=mercadopago. Test: supabase/tests/mercadopago.sql.
-- Used by src/lib/data/supabase/mercadopago.ts. Server only (service role): RLS on, no policies, no browser grants.
-- No card or payer data is stored: Mercado Pago's own checkout handles cards. Amounts are centavos with IVA included.

-- mp_subscriptions: one row per Mercado Pago subscription ("preapproval") started from the app. The preapproval id is OUR
-- mapping: a webhook is applied only to the business that owns the id here, never to a tenant id from the notification.
create table public.mp_subscriptions (
  preapproval_id text primary key check (preapproval_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  plan text not null check (plan in ('basic', 'pro', 'business')),
  status text not null default 'pending' check (status in ('pending', 'authorized', 'paused', 'cancelled')),
  amount_cents integer not null check (amount_cents > 0 and amount_cents <= 100000000),
  currency text not null check (currency ~ '^[a-z]{3}$'),
  next_payment_date timestamptz,
  ends_at timestamptz,                        -- the owner cancelled: the plan is kept until here (the period already paid)
  livemode boolean not null default false,
  created_by text not null default '' check (char_length(created_by) <= 80),
  created_at timestamptz not null default now(),
  synced_at timestamptz                       -- start of the Mercado Pago read that produced this state (compare-and-set)
);
create index mp_subscriptions_tenant_idx on public.mp_subscriptions (tenant_id, created_at desc);
alter table public.mp_subscriptions enable row level security;
revoke all on public.mp_subscriptions from public, anon, authenticated;
grant select, insert, update, delete on public.mp_subscriptions to service_role;

-- mp_pack_orders: a UIA pack the owner started to buy (Checkout Pro). Its id is the payment's external_reference
-- ("pack:<id>"). The pack itself is credited in tenant_uia_packs with ref "mp:<payment id>" (unique), so a payment is
-- never credited twice.
create table public.mp_pack_orders (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  units integer not null check (units > 0 and units <= 1000000),
  amount_cents integer not null check (amount_cents > 0 and amount_cents <= 100000000),
  currency text not null check (currency ~ '^[a-z]{3}$'),
  status text not null default 'pending' check (status in ('pending', 'paid')),
  payment_id text check (payment_id is null or payment_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  livemode boolean not null default false,
  created_by text not null default '' check (char_length(created_by) <= 80),
  created_at timestamptz not null default now(),
  paid_at timestamptz,
  check ((status = 'paid') = (payment_id is not null and paid_at is not null))
);
create index mp_pack_orders_tenant_idx on public.mp_pack_orders (tenant_id, created_at desc);
alter table public.mp_pack_orders enable row level security;
revoke all on public.mp_pack_orders from public, anon, authenticated;
grant select, insert, update, delete on public.mp_pack_orders to service_role;
