-- 2026-12-04: options menu of the Gratis plan (no AI). One JSON tree per tenant, validated by the app (lib/menu/schema.ts:
-- 3 levels, 9 options per level). The engine answers Gratis customers with it; the conversation remembers its place in
-- conversations.state (no new column). Server only: browser roles cannot read or write it.
create table public.tenant_menus (
  tenant_id uuid primary key references public.tenants(id) on delete cascade,
  menu jsonb not null check (jsonb_typeof(menu) = 'object' and octet_length(menu::text) <= 262144),
  updated_by uuid,
  updated_at timestamptz not null default now()
);
alter table public.tenant_menus enable row level security; -- no policies: browser roles see nothing
revoke all on public.tenant_menus from public, anon, authenticated;
grant select, insert, update, delete on public.tenant_menus to service_role;
