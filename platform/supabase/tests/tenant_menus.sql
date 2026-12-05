-- Tests for public.tenant_menus (migration 20261204130000_tenant_menus.sql). NOT run by `npm test`: run as postgres
-- (SQL editor / MCP execute_sql) AFTER the migration is applied, on a test project or branch. The DO block always ends
-- by raising, so every fixture is rolled back. Success message: "TENANT_MENUS_TESTS_PASSED (n checks)".
do $$
declare
  ta uuid; tb uuid; n int; checks int := 0; failed boolean; role_name text;
begin
  insert into public.tenants (name, slug) values ('Menu Alpha', 'menu-test-alpha') returning id into ta;
  insert into public.tenants (name, slug) values ('Menu Beta', 'menu-test-beta') returning id into tb;

  foreach role_name in array array['authenticated', 'anon'] loop
    execute format('set local role %I', role_name);
    failed := false;
    begin perform 1 from public.tenant_menus; exception when insufficient_privilege then failed := true; end;
    if not failed then raise exception 'FAIL % can read tenant_menus', role_name; end if;
    failed := false;
    begin insert into public.tenant_menus (tenant_id, menu) values (ta, '{}'); exception when insufficient_privilege then failed := true; end;
    if not failed then raise exception 'FAIL % can write tenant_menus', role_name; end if;
    checks := checks + 2;
    execute 'reset role';
  end loop;

  execute 'set local role service_role';
  insert into public.tenant_menus (tenant_id, menu) values (ta, '{"greeting":"Hola","handoffLabel":"Persona","options":[]}');
  failed := false;
  begin insert into public.tenant_menus (tenant_id, menu) values (ta, '{}'); exception when unique_violation then failed := true; end;
  if not failed then raise exception 'FAIL two menus for one tenant'; end if;
  failed := false;
  begin insert into public.tenant_menus (tenant_id, menu) values (tb, '[]'); exception when check_violation then failed := true; end;
  if not failed then raise exception 'FAIL a non-object menu accepted'; end if;
  failed := false;
  begin insert into public.tenant_menus (tenant_id, menu) values (tb, jsonb_build_object('x', repeat('a', 300000))); exception when check_violation then failed := true; end;
  if not failed then raise exception 'FAIL an oversized menu accepted'; end if;
  checks := checks + 3;

  execute 'reset role';
  delete from public.tenants where id = ta;
  select count(*) into n from public.tenant_menus where tenant_id = ta;
  if n <> 0 then raise exception 'FAIL menu survives its tenant'; end if;
  checks := checks + 1;

  raise exception 'TENANT_MENUS_TESTS_PASSED (% checks)', checks;
end;
$$;
