-- Tests for ai_usage_models, ai_model_prices, public.usage_add_model and public.platform_ai_usage
-- (migration 20261130120000_ai_usage_models.sql). NOT run by `npm test`: run as postgres (SQL editor / MCP execute_sql)
-- AFTER the migration is applied, on a test project or branch. The DO block always ends by raising, so every fixture
-- is rolled back. Success message: "AI_USAGE_MODELS_TESTS_PASSED (n checks)".
do $$
declare
  ta uuid; tb uuid;
  r jsonb;
  n int;
  p date := date_trunc('month', now())::date;
  checks int := 0; failed boolean; role_name text;
begin
  insert into public.tenants (name, slug) values ('AUM Alpha', 'aum-test-alpha') returning id into ta;
  insert into public.tenants (name, slug) values ('AUM Beta', 'aum-test-beta') returning id into tb;
  insert into public.ai_usage (tenant_id, period, requests, input_tokens, output_tokens) values (ta, p, 3, 1000, 100), (tb, p, 1, 50, 5);

  -- Browser roles cannot call the functions nor read/write the tables.
  foreach role_name in array array['authenticated', 'anon'] loop
    execute format('set local role %I', role_name);
    failed := false;
    begin perform public.usage_add_model(ta, p, 'claude-haiku-5-5', 1, 1, 0, 0, 1); exception when insufficient_privilege then failed := true; end;
    if not failed then raise exception 'FAIL % can execute usage_add_model', role_name; end if;
    failed := false;
    begin perform public.platform_ai_usage(now(), 6, null); exception when insufficient_privilege then failed := true; end;
    if not failed then raise exception 'FAIL % can execute platform_ai_usage', role_name; end if;
    failed := false;
    begin perform 1 from public.ai_usage_models; exception when insufficient_privilege then failed := true; end;
    if not failed then raise exception 'FAIL % can read ai_usage_models', role_name; end if;
    failed := false;
    begin perform 1 from public.ai_model_prices; exception when insufficient_privilege then failed := true; end;
    if not failed then raise exception 'FAIL % can read ai_model_prices', role_name; end if;
    checks := checks + 4;
    execute 'reset role';
  end loop;

  execute 'set local role service_role';

  -- Seeded prices.
  select count(*) into n from public.ai_model_prices where model in ('claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5', 'claude-fable-5-2');
  if n <> 4 then raise exception 'FAIL seed has % of 4 models', n; end if;
  select count(*) into n from public.ai_model_prices where model = 'claude-haiku-5-5' and input_per_mtok = 0.1 and cache_write_per_mtok = 0.125 and cache_read_per_mtok = 0.01 and output_per_mtok = 0.5;
  if n <> 1 then raise exception 'FAIL haiku prices'; end if;
  checks := checks + 2;

  -- usage_add_model accumulates per (tenant, month, model).
  perform public.usage_add_model(ta, p, 'claude-haiku-5-5', 1, 600, 100, 300, 50);
  r := public.usage_add_model(ta, p, 'claude-haiku-5-5', 2, 10, 0, 0, 5);
  if r <> jsonb_build_object('requests', 3, 'input_tokens', 610, 'cache_write_tokens', 100, 'cache_read_tokens', 300, 'output_tokens', 55) then raise exception 'FAIL accumulate: %', r; end if;
  perform public.usage_add_model(ta, p, 'claude-sonnet-5-5', 1, 5, 0, 0, 1);
  perform public.usage_add_model(tb, p, 'claude-haiku-5-5', 1, 7, 0, 0, 2);
  checks := checks + 1;

  -- Validation: bad model, no tenant, negative values clamp to 0.
  failed := false;
  begin perform public.usage_add_model(ta, p, 'Bad Model', 1, 1, 0, 0, 1); exception when sqlstate '22023' then failed := true; end;
  if not failed then raise exception 'FAIL bad model accepted'; end if;
  failed := false;
  begin perform public.usage_add_model(null, p, 'claude-haiku-5-5', 1, 1, 0, 0, 1); exception when sqlstate '22004' then failed := true; end;
  if not failed then raise exception 'FAIL null tenant accepted'; end if;
  r := public.usage_add_model(ta, p, 'claude-sonnet-5-5', -5, -5, -5, -5, -5);
  if (r ->> 'requests')::int <> 1 or (r ->> 'input_tokens')::int <> 5 then raise exception 'FAIL negatives not clamped: %', r; end if;
  checks := checks + 3;

  -- platform_ai_usage: months oldest first, per model and total; tenant filter never leaks the other tenant.
  r := public.platform_ai_usage(now(), 3, ta);
  if jsonb_array_length(r) <> 3 then raise exception 'FAIL months %', jsonb_array_length(r); end if;
  if (r -> 2 ->> 'period')::date <> p then raise exception 'FAIL last month is not the current one'; end if;
  if (r -> 2 -> 'total' ->> 'input')::int <> 1000 then raise exception 'FAIL total input'; end if;
  if jsonb_array_length(r -> 2 -> 'models') <> 2 then raise exception 'FAIL models of A'; end if;
  if (r -> 2 -> 'models' -> 0 ->> 'requests')::int <> 3 then raise exception 'FAIL haiku requests'; end if;
  if (r -> 0 -> 'models') <> '[]'::jsonb then raise exception 'FAIL empty month'; end if;
  r := public.platform_ai_usage(now(), 1, tb);
  if (r -> 0 -> 'total' ->> 'input')::int <> 50 or jsonb_array_length(r -> 0 -> 'models') <> 1 then raise exception 'FAIL B filter: %', r; end if;
  r := public.platform_ai_usage(now(), 1, null);
  if (r -> 0 -> 'total' ->> 'requests')::int < 4 then raise exception 'FAIL all tenants'; end if;
  if jsonb_array_length(public.platform_ai_usage(now(), 99, null)) <> 12 then raise exception 'FAIL months not clamped to 12'; end if;
  if jsonb_array_length(public.platform_ai_usage(now(), 0, null)) <> 1 then raise exception 'FAIL months not clamped to 1'; end if;
  checks := checks + 8;

  -- Deleting a tenant cascades to its model rows.
  execute 'reset role';
  delete from public.tenants where id = tb;
  select count(*) into n from public.ai_usage_models where tenant_id = tb;
  if n <> 0 then raise exception 'FAIL cascade left % rows', n; end if;
  checks := checks + 1;

  raise exception 'AI_USAGE_MODELS_TESTS_PASSED (% checks)', checks;
end;
$$;
