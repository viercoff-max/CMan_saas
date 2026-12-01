-- Monthly subscriptions with Stripe (plan docs/PLAN-2026-12-01-stripe-suscripciones.md, S2).
-- Apply this migration BEFORE deploying the code that uses these tables (tenant_billing, billing_offers,
-- tenant_tax_info, stripe_events). It is purely additive: no existing table or function is touched.
-- Test: supabase/tests/billing.sql. Used by src/lib/data/supabase/billing.ts.
--
-- All four tables are written and read ONLY by the server (service role). They have RLS enabled with NO policies and
-- no browser grants, so no signed-in user (not even a business owner) can read another business's rows - or their own
-- through the browser. No card data is stored anywhere: Stripe Checkout and the Customer Portal handle cards.

-- ---------------------------------------------------------------------------------------------------------------
-- tenant_billing: one row per business that has a Stripe customer. stripe_customer_id is OUR mapping: a Stripe event
-- is applied only to the business that owns the customer id in the event, never to a tenant id taken from metadata.
-- ---------------------------------------------------------------------------------------------------------------
create table if not exists public.tenant_billing (
  tenant_id uuid primary key references public.tenants(id) on delete cascade,
  stripe_customer_id text unique check (stripe_customer_id is null or stripe_customer_id ~ '^[A-Za-z0-9_]{3,255}$'),
  stripe_subscription_id text unique check (stripe_subscription_id is null or stripe_subscription_id ~ '^[A-Za-z0-9_]{3,255}$'),
  plan text check (plan is null or plan in ('pro', 'business')),
  status text check (status is null or status in ('incomplete', 'trialing', 'active', 'past_due', 'canceled', 'unpaid', 'incomplete_expired', 'paused')),
  price_id text check (price_id is null or price_id ~ '^[A-Za-z0-9_]{3,255}$'),
  amount integer check (amount is null or amount >= 0),          -- smallest currency unit (centavos)
  currency text check (currency is null or currency ~ '^[a-z]{3}$'),
  current_period_end timestamptz,
  cancel_at_period_end boolean not null default false,
  cancel_at timestamptz,                                          -- when it ends (cancel_at, or the period end when it cancels at the period end)
  synced_at timestamptz,                                          -- start of the Stripe retrieval that produced this state: compare-and-set, an older read never wins
  livemode boolean,                                               -- Stripe mode of the customer (true = live); events of the other mode are ignored
  past_due_since timestamptz,                                     -- first time we saw it past_due: the grace period counts from here
  updated_at timestamptz not null default now()
);
alter table public.tenant_billing enable row level security;
revoke all on public.tenant_billing from public, anon, authenticated;
grant all on public.tenant_billing to service_role;

-- ---------------------------------------------------------------------------------------------------------------
-- billing_offers: the "Negocio" quote a platform admin makes for one business (one monthly Stripe price). At most one
-- open offer per business.
-- ---------------------------------------------------------------------------------------------------------------
create table if not exists public.billing_offers (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  amount integer not null check (amount > 0),                     -- centavos, VAT included
  currency text not null default 'mxn' check (currency ~ '^[a-z]{3}$'),
  stripe_price_id text not null check (stripe_price_id ~ '^[A-Za-z0-9_]{3,255}$'),
  status text not null default 'open' check (status in ('open', 'accepted', 'canceled')),
  created_at timestamptz not null default now(),
  created_by text not null default '' check (char_length(created_by) <= 80),
  updated_at timestamptz not null default now()
);
create index if not exists billing_offers_tenant_idx on public.billing_offers (tenant_id, created_at desc);
create unique index if not exists uq_billing_offers_open on public.billing_offers (tenant_id) where status = 'open';
alter table public.billing_offers enable row level security;
revoke all on public.billing_offers from public, anon, authenticated;
grant all on public.billing_offers to service_role;

-- ---------------------------------------------------------------------------------------------------------------
-- tenant_tax_info: fiscal data the owner gives so the platform owner can issue the CFDI by hand. PERSONAL / TAX
-- DATA: deleted with the business (cascade), never logged. Formats mirror src/lib/data/rules.ts validateTaxInfo.
-- ---------------------------------------------------------------------------------------------------------------
create table if not exists public.tenant_tax_info (
  tenant_id uuid primary key references public.tenants(id) on delete cascade,
  rfc text not null check (rfc ~ '^[A-ZÑ&]{3,4}[0-9]{6}[A-Z0-9]{3}$' and char_length(rfc) between 12 and 13),
  legal_name text not null check (char_length(legal_name) between 1 and 254),
  tax_regime text not null check (tax_regime ~ '^[0-9]{3}$'),     -- SAT key (c_RegimenFiscal)
  postal_code text not null check (postal_code ~ '^[0-9]{5}$'),
  cfdi_use text not null check (cfdi_use ~ '^[A-Z]{1,2}[0-9]{2}$'), -- SAT key (c_UsoCFDI)
  email text not null check (char_length(email) between 3 and 254),
  updated_at timestamptz not null default now(),
  -- 12 characters = persona moral, 13 = persona física: the regime must belong to that type (SAT c_RegimenFiscal).
  constraint tenant_tax_info_regime_matches_rfc check (
    (char_length(rfc) = 12 and tax_regime in ('601', '603', '610', '620', '622', '623', '624', '626'))
    or (char_length(rfc) = 13 and tax_regime in ('605', '606', '607', '608', '610', '611', '612', '614', '615', '616', '621', '625', '626'))
  )
);
alter table public.tenant_tax_info enable row level security;
revoke all on public.tenant_tax_info from public, anon, authenticated;
grant all on public.tenant_tax_info to service_role;

-- ---------------------------------------------------------------------------------------------------------------
-- stripe_events: webhook idempotency. Platform-level, event ids and types only (no payload). The retention job
-- (lib/retention) deletes rows older than 90 days.
-- ---------------------------------------------------------------------------------------------------------------
create table if not exists public.stripe_events (
  id text primary key check (id ~ '^evt_[A-Za-z0-9_]{3,250}$'),
  type text not null check (char_length(type) <= 80),
  status text not null default 'done' check (status in ('processing', 'done')), -- two-phase claim: a stale 'processing' row can be claimed again
  received_at timestamptz not null default now()                                -- when it was claimed (and re-claimed)
);
create index if not exists stripe_events_received_idx on public.stripe_events (received_at);
alter table public.stripe_events enable row level security;
revoke all on public.stripe_events from public, anon, authenticated;
grant all on public.stripe_events to service_role;
