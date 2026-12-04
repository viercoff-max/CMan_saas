-- Tests for public.mp_subscriptions and public.mp_pack_orders (migration 20261204140000_mercadopago.sql). NOT run by
-- `npm test`: run as postgres (SQL editor / MCP execute_sql) AFTER the migration is applied, on a test project or
-- branch. The DO block always ends by raising, so every fixture is rolled back.
-- Success message: "MERCADOPAGO_TESTS_PASSED (n checks)".
do $$
declare
  ta uuid; tb uuid; n int; checks int := 0; failed boolean; role_name text; t text;
begin
  insert into public.tenants (name, slug) values ('MP Alpha', 'mp-test-alpha') returning id into ta;
  insert into public.tenants (name, slug) values ('MP Beta', 'mp-test-beta') returning id into tb;

  -- Browser roles can neither read nor write either table.
  foreach role_name in array array['authenticated', 'anon'] loop
    foreach t in array array['mp_subscriptions', 'mp_pack_orders'] loop
      execute format('set local role %I', role_name);
      failed := false;
      begin execute format('select 1 from public.%I', t); exception when insufficient_privilege then failed := true; end;
      if not failed then raise exception 'FAIL % can read %', role_name, t; end if;
      checks := checks + 1;
      execute 'reset role';
    end loop;
    execute format('set local role %I', role_name);
    failed := false;
    begin insert into public.mp_pack_orders (tenant_id, units, amount_cents, currency) values (ta, 4000, 56840, 'mxn'); exception when insufficient_privilege then failed := true; end;
    if not failed then raise exception 'FAIL % can write mp_pack_orders', role_name; end if;
    checks := checks + 1;
    execute 'reset role';
  end loop;

  execute 'set local role service_role';
  insert into public.mp_subscriptions (preapproval_id, tenant_id, plan, amount_cents, currency) values ('2c938084abc', ta, 'basic', 114840, 'mxn');
  -- A preapproval id belongs to one business only.
  failed := false;
  begin insert into public.mp_subscriptions (preapproval_id, tenant_id, plan, amount_cents, currency) values ('2c938084abc', tb, 'pro', 288840, 'mxn'); exception when unique_violation then failed := true; end;
  if not failed then raise exception 'FAIL the same preapproval id for two tenants'; end if;
  failed := false;
  begin insert into public.mp_subscriptions (preapproval_id, tenant_id, plan, amount_cents, currency) values ('x1', tb, 'free', 100, 'mxn'); exception when check_violation then failed := true; end;
  if not failed then raise exception 'FAIL plan free accepted'; end if;
  failed := false;
  begin insert into public.mp_subscriptions (preapproval_id, tenant_id, plan, amount_cents, currency) values ('bad id;', tb, 'pro', 100, 'mxn'); exception when check_violation then failed := true; end;
  if not failed then raise exception 'FAIL a malformed preapproval id accepted'; end if;
  failed := false;
  begin update public.mp_subscriptions set status = 'active' where preapproval_id = '2c938084abc'; exception when check_violation then failed := true; end;
  if not failed then raise exception 'FAIL unknown status accepted'; end if;
  checks := checks + 4;

  insert into public.mp_pack_orders (tenant_id, units, amount_cents, currency) values (ta, 4000, 56840, 'mxn');
  failed := false;
  begin update public.mp_pack_orders set status = 'paid' where tenant_id = ta; exception when check_violation then failed := true; end;
  if not failed then raise exception 'FAIL paid without a payment id'; end if;
  update public.mp_pack_orders set status = 'paid', payment_id = '123456789', paid_at = now() where tenant_id = ta;
  failed := false;
  begin insert into public.mp_pack_orders (tenant_id, units, amount_cents, currency) values (tb, 0, 56840, 'mxn'); exception when check_violation then failed := true; end;
  if not failed then raise exception 'FAIL zero units accepted'; end if;
  checks := checks + 2;

  -- Rows go away with their business.
  execute 'reset role';
  delete from public.tenants where id = ta;
  select count(*) into n from public.mp_subscriptions where tenant_id = ta;
  if n <> 0 then raise exception 'FAIL subscription survives its tenant'; end if;
  select count(*) into n from public.mp_pack_orders where tenant_id = ta;
  if n <> 0 then raise exception 'FAIL pack order survives its tenant'; end if;
  checks := checks + 2;

  raise exception 'MERCADOPAGO_TESTS_PASSED (% checks)', checks;
end;
$$;
