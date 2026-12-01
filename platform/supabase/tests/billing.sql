-- Tests for tenant_billing, billing_offers, tenant_tax_info and stripe_events (migration 20261201120000_billing.sql).
-- NOT run by `npm test`: run as postgres (SQL editor / MCP execute_sql) AFTER the migration is applied, on a test
-- project or branch. The DO block always ends by raising, so every fixture is rolled back.
-- Success message: "BILLING_TESTS_PASSED (n checks)".
do $$
declare
  ta uuid; tb uuid;
  n int; checks int := 0; failed boolean; role_name text; t text;
begin
  insert into public.tenants (name, slug) values ('BIL Alpha', 'bil-test-alpha') returning id into ta;
  insert into public.tenants (name, slug) values ('BIL Beta', 'bil-test-beta') returning id into tb;

  -- Browser roles cannot read or write any of the four tables.
  foreach role_name in array array['authenticated', 'anon'] loop
    execute format('set local role %I', role_name);
    foreach t in array array['tenant_billing', 'billing_offers', 'tenant_tax_info', 'stripe_events'] loop
      failed := false;
      begin execute format('select 1 from public.%I', t); exception when insufficient_privilege then failed := true; end;
      if not failed then raise exception 'FAIL % can read %', role_name, t; end if;
      checks := checks + 1;
    end loop;
    execute 'reset role';
  end loop;

  execute 'set local role service_role';

  -- The Stripe customer and the subscription each belong to ONE business.
  insert into public.tenant_billing (tenant_id, stripe_customer_id, stripe_subscription_id, plan, status, amount, currency)
    values (ta, 'cus_test_alpha', 'sub_test_alpha', 'pro', 'active', 29900, 'mxn');
  failed := false;
  begin insert into public.tenant_billing (tenant_id, stripe_customer_id) values (tb, 'cus_test_alpha'); exception when unique_violation then failed := true; end;
  if not failed then raise exception 'FAIL customer shared by two businesses'; end if;
  failed := false;
  begin insert into public.tenant_billing (tenant_id, stripe_customer_id, stripe_subscription_id) values (tb, 'cus_test_beta', 'sub_test_alpha'); exception when unique_violation then failed := true; end;
  if not failed then raise exception 'FAIL subscription shared by two businesses'; end if;
  checks := checks + 2;

  -- CHECK constraints: status, plan, ids, currency, amount.
  foreach t in array array[
    $q$update public.tenant_billing set status = 'weird' where tenant_id = '%s'$q$,
    $q$update public.tenant_billing set plan = 'free' where tenant_id = '%s'$q$,
    $q$update public.tenant_billing set currency = 'MXN' where tenant_id = '%s'$q$,
    $q$update public.tenant_billing set amount = -1 where tenant_id = '%s'$q$,
    $q$update public.tenant_billing set stripe_customer_id = 'has space' where tenant_id = '%s'$q$] loop
    failed := false;
    begin execute format(t, ta); exception when check_violation then failed := true; end;
    if not failed then raise exception 'FAIL check not enforced: %', t; end if;
    checks := checks + 1;
  end loop;

  -- At most one OPEN offer per business; a canceled one does not block a new one.
  insert into public.billing_offers (tenant_id, amount, stripe_price_id) values (ta, 49900, 'price_test_1');
  failed := false;
  begin insert into public.billing_offers (tenant_id, amount, stripe_price_id) values (ta, 59900, 'price_test_2'); exception when unique_violation then failed := true; end;
  if not failed then raise exception 'FAIL two open offers'; end if;
  insert into public.billing_offers (tenant_id, amount, stripe_price_id) values (tb, 59900, 'price_test_3'); -- another business is fine
  update public.billing_offers set status = 'canceled' where tenant_id = ta;
  insert into public.billing_offers (tenant_id, amount, stripe_price_id) values (ta, 59900, 'price_test_2');
  failed := false;
  begin insert into public.billing_offers (tenant_id, amount, stripe_price_id) values (tb, 0, 'price_test_4'); exception when check_violation then failed := true; end;
  if not failed then raise exception 'FAIL zero amount accepted'; end if;
  checks := checks + 3;

  -- Fiscal data shapes.
  insert into public.tenant_tax_info (tenant_id, rfc, legal_name, tax_regime, postal_code, cfdi_use, email)
    values (ta, 'XAXX010101000', 'Negocio Ejemplo SA de CV', '601', '06600', 'G03', 'facturas@example.test');
  foreach t in array array[
    $q$update public.tenant_tax_info set rfc = 'ABC' where tenant_id = '%s'$q$,
    $q$update public.tenant_tax_info set rfc = 'xaxx010101000' where tenant_id = '%s'$q$,
    $q$update public.tenant_tax_info set tax_regime = '60' where tenant_id = '%s'$q$,
    $q$update public.tenant_tax_info set postal_code = '0660' where tenant_id = '%s'$q$,
    $q$update public.tenant_tax_info set cfdi_use = 'GG3' where tenant_id = '%s'$q$] loop
    failed := false;
    begin execute format(t, ta); exception when check_violation then failed := true; end;
    if not failed then raise exception 'FAIL tax check not enforced: %', t; end if;
    checks := checks + 1;
  end loop;

  -- Webhook idempotency: an event id is claimed once; ids must look like evt_...
  insert into public.stripe_events (id, type) values ('evt_test_1', 'invoice.paid');
  failed := false;
  begin insert into public.stripe_events (id, type) values ('evt_test_1', 'invoice.paid'); exception when unique_violation then failed := true; end;
  if not failed then raise exception 'FAIL event claimed twice'; end if;
  failed := false;
  begin insert into public.stripe_events (id, type) values ('not-an-event', 'x'); exception when check_violation then failed := true; end;
  if not failed then raise exception 'FAIL bad event id accepted'; end if;
  checks := checks + 2;

  -- Deleting a business removes all of its billing data.
  execute 'reset role';
  delete from public.tenants where id = ta;
  select count(*) into n from public.tenant_billing where tenant_id = ta;
  if n <> 0 then raise exception 'FAIL billing row survived the business'; end if;
  select count(*) into n from public.billing_offers where tenant_id = ta;
  if n <> 0 then raise exception 'FAIL offers survived the business'; end if;
  select count(*) into n from public.tenant_tax_info where tenant_id = ta;
  if n <> 0 then raise exception 'FAIL fiscal data survived the business'; end if;
  checks := checks + 3;

  raise exception 'BILLING_TESTS_PASSED (% checks)', checks;
end;
$$;
