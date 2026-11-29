-- 2026-11-29: e-mail support channel + sales contact requests.
--
-- 1) E-mail as a channel. A business connects its OWN Resend account (/channels); customers' e-mails become
--    conversations on channel 'email' (external_id = the customer's address). Secrets stay in tenant_secrets.
alter table public.conversations drop constraint conversations_channel_check;
alter table public.conversations add constraint conversations_channel_check
  check (channel in ('telegram', 'whatsapp', 'instagram', 'messenger', 'email', 'manychat', 'simulator'));
alter table public.channel_accounts drop constraint channel_accounts_channel_check;
alter table public.channel_accounts add constraint channel_accounts_channel_check
  check (channel in ('telegram', 'whatsapp', 'instagram', 'messenger', 'email', 'manychat'));

-- 2) Sales contact requests from the public site ("Contactar con un agente de ventas", /contacto). PLATFORM-level
--    (not tenant data): written by the server with the secret key, read only by the platform console after
--    platformAdmins.isPlatformAdmin(userId). Personal data (name, e-mail, phone): no browser role may touch it, and
--    the retention job deletes rows older than SALES_LEAD_RETENTION_DAYS (default 365, lib/retention).
create table public.sales_leads (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  name text not null check (char_length(name) between 1 and 120),
  company text not null default '' check (char_length(company) <= 160),
  email text not null check (char_length(email) between 3 and 254),
  phone text not null default '' check (char_length(phone) <= 40),
  company_size text not null default '' check (company_size in ('', 'small', 'mid', 'large')),
  plan text not null default '' check (plan in ('', 'free', 'pro', 'business')),
  message text not null default '' check (char_length(message) <= 2000),
  locale text not null default 'es' check (locale in ('es', 'en')),
  status text not null default 'new' check (status in ('new', 'contacted', 'closed'))
);
create index sales_leads_created_idx on public.sales_leads (created_at desc);

alter table public.sales_leads enable row level security; -- no policies: anon / authenticated see nothing
revoke all on public.sales_leads from public, anon, authenticated;
grant select, insert, update, delete on public.sales_leads to service_role;
