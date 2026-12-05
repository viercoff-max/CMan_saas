-- Tests for the UIA plans (migration 20261204120000_uia_plans.sql): plan 'basic', tenants.ai_monthly_uia,
-- ai_usage.pack_used, tenant_uia_packs, public.uia_mark_pack_used and public.uia_status. NOT run by `npm test`: run as
-- postgres (SQL editor / MCP execute_sql) AFTER the migration is applied, on a test project or branch. The DO block
-- always ends by raising, so every fixture is rolled back. Success message: "UIA_PLANS_TESTS_PASSED (n checks)".
do $$
declare
  ta uuid; tb uuid;
  r jsonb;
  n int;
  p date := date_trunc('month', now())::date;
  q date := (date_trunc('month', now()) + interval '1 month')::date;
  checks int := 0; failed boolean; role_name text;
begin
  insert into public.tenants (name, slug, plan, ai_monthly_uia) values ('UIA Alpha', 'uia-test-alpha', 'basic', 3) returning id into ta;
  insert into public.tenants (name, slug) values ('UIA Beta', 'uia-test-beta') returning id into tb;

  -- Defaults and constraints.
  select ai_monthly_uia into n from public.tenants where id = tb;
  if n <> 0 then raise exception 'FAIL default ai_monthly_uia = %', n; end if;
  failed := false;
  begin update public.tenants set plan = 'gold' where id = tb; exception when check_violation then failed := true; end;
  if not failed then raise exception 'FAIL plan gold accepted'; end if;
  failed := false;
  begin update public.tenants set ai_monthly_uia = -1 where id = tb; exception when check_violation then failed := true; end;
  if not failed then raise exception 'FAIL negative ai_monthly_uia accepted'; end if;
  failed := false;
  begin insert into public.tenant_uia_packs (tenant_id, units, source) values (ta, 0, 'grant'); exception when check_violation then failed := true; end;
  if not failed then raise exception 'FAIL 0-unit pack accepted'; end if;
  failed := false;
  begin insert into public.tenant_uia_packs (tenant_id, units, source) values (ta, 1, 'gift'); exception when check_violation then failed := true; end;
  if not failed then raise exception 'FAIL source gift accepted'; end if;
  checks := checks + 5;

  -- Browser roles cannot call the functions nor read/write the packs.
  foreach role_name in array array['authenticated', 'anon'] loop
    execute format('set local role %I', role_name);
    failed := false;
    begin perform public.uia_status(ta, p); exception when insufficient_privilege then failed := true; end;
    if not failed then raise exception 'FAIL % can execute uia_status', role_name; end if;
    failed := false;
    begin perform public.uia_mark_pack_used(ta, p); exception when insufficient_privilege then failed := true; end;
    if not failed then raise exception 'FAIL % can execute uia_mark_pack_used', role_name; end if;
    failed := false;
    begin perform 1 from public.tenant_uia_packs; exception when insufficient_privilege then failed := true; end;
    if not failed then raise exception 'FAIL % can read tenant_uia_packs', role_name; end if;
    checks := checks + 3;
    execute 'reset role';
  end loop;

  execute 'set local role service_role';

  -- Monthly UIA first.
  insert into public.ai_usage (tenant_id, period, requests, input_tokens, output_tokens) values (ta, p, 2, 20, 10);
  r := public.uia_mark_pack_used(ta, p);
  if r <> jsonb_build_object('pack_used', 0) then raise exception 'FAIL within allowance: %', r; end if;
  r := public.uia_status(ta, p);
  if r <> jsonb_build_object('allowance', 3, 'used', 2, 'packs_total', 0, 'packs_used', 0) then raise exception 'FAIL status 1: %', r; end if;
  checks := checks + 2;

  -- Beyond the allowance: pack_used grows, never shrinks (a later plan upgrade does not refund pack UIA).
  update public.ai_usage set requests = 5 where tenant_id = ta and period = p;
  r := public.uia_mark_pack_used(ta, p);
  if r <> jsonb_build_object('pack_used', 2) then raise exception 'FAIL overflow: %', r; end if;
  update public.tenants set ai_monthly_uia = 100 where id = ta;
  r := public.uia_mark_pack_used(ta, p);
  if r <> jsonb_build_object('pack_used', 2) then raise exception 'FAIL monotonic: %', r; end if;
  update public.tenants set ai_monthly_uia = 3 where id = ta;
  checks := checks + 2;

  -- Packs: a payment ref credits once, across tenants.
  insert into public.tenant_uia_packs (tenant_id, units, source, ref) values (ta, 10, 'purchase', 'uia-test-pay-1');
  failed := false;
  begin insert into public.tenant_uia_packs (tenant_id, units, source, ref) values (tb, 10, 'purchase', 'uia-test-pay-1'); exception when unique_violation then failed := true; end;
  if not failed then raise exception 'FAIL same payment ref credited to another tenant'; end if;
  insert into public.tenant_uia_packs (tenant_id, units, source) values (ta, 4, 'grant'), (ta, 1, 'grant'); -- grants without ref
  r := public.uia_status(ta, p);
  if r <> jsonb_build_object('allowance', 3, 'used', 5, 'packs_total', 15, 'packs_used', 2) then raise exception 'FAIL status 2: %', r; end if;
  checks := checks + 2;

  -- Next month: monthly UIA restart, pack totals carry over.
  r := public.uia_status(ta, q);
  if r <> jsonb_build_object('allowance', 3, 'used', 0, 'packs_total', 15, 'packs_used', 2) then raise exception 'FAIL next month: %', r; end if;
  checks := checks + 1;

  -- Cross-tenant: B sees none of A's packs or usage; marking B touches no A row.
  r := public.uia_status(tb, p);
  if r <> jsonb_build_object('allowance', 0, 'used', 0, 'packs_total', 0, 'packs_used', 0) then raise exception 'FAIL B status: %', r; end if;
  insert into public.ai_usage (tenant_id, period, requests) values (tb, p, 7);
  perform public.uia_mark_pack_used(tb, p);
  select pack_used into n from public.ai_usage where tenant_id = ta and period = p;
  if n <> 2 then raise exception 'FAIL B changed A pack_used to %', n; end if;
  r := public.uia_status(ta, p);
  if (r->>'packs_used')::int <> 2 then raise exception 'FAIL A packs_used after B: %', r; end if;
  checks := checks + 3;

  -- Unknown tenant and null arguments.
  r := public.uia_status(gen_random_uuid(), p);
  if r <> jsonb_build_object('allowance', 0, 'used', 0, 'packs_total', 0, 'packs_used', 0) then raise exception 'FAIL unknown tenant: %', r; end if;
  failed := false;
  begin perform public.uia_status(null, p); exception when sqlstate '22004' then failed := true; end;
  if not failed then raise exception 'FAIL null tenant accepted'; end if;
  checks := checks + 2;

  -- Deleting a tenant deletes its packs.
  execute 'reset role';
  delete from public.tenants where id = ta;
  select count(*) into n from public.tenant_uia_packs where tenant_id = ta;
  if n <> 0 then raise exception 'FAIL packs survive their tenant'; end if;
  checks := checks + 1;

  raise exception 'UIA_PLANS_TESTS_PASSED (% checks)', checks;
end;
$$;
