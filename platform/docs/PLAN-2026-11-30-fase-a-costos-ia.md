# Fase A: medición de IA y costos en la consola (2026-11-30)

Objetivo: que la consola de la plataforma (`/platform`) muestre tokens por modelo, costo por mes, predicción de gasto,
filtro de negocios por plan y el plan de interés en Ventas. **No cambia nada para los clientes** (topes y respuestas
igual que hoy). Base para la fase B (unidades de IA ponderadas por modelo, configurables por plan).

Decisiones del dueño: topes futuros en **unidades ponderadas por modelo** (fase B); en Ventas mostrar **el plan que les
interesa** (campo `plan` de `sales_leads`); empezar por la fase A.

## Reglas que no se negocian
- Trabajar SOLO en `C:\dev\Proyectos\Momentia\Chefman_Saas` (nunca la carpeta vieja de OneDrive).
- Nunca leer ni imprimir `platform/.env.local`. Variables nuevas: solo nombres en `.env.example`.
- Sin `git push`, sin cambios en Supabase de producción, sin `*-live.test.ts`.
- Todo dato de tenant se lee con su `tenant_id`; prueba negativa cross-tenant para cada lectura nueva.
- Solo conteos y totales: nunca texto de mensajes ni datos de clientes finales en tablas, logs o pantallas nuevas.
- Conventional Commits en la rama `feat/console-ai-costs`; hook `.githooks/pre-commit` activo.
- Paridad SQLite / Supabase (`data-store-contract.ts` corre en ambos), fake de Supabase actualizado.

## A1. Datos (migración `supabase/migrations/20261130120000_ai_usage_models.sql`)
1. Tabla `public.ai_usage_models`: `tenant_id` (fk tenants, on delete cascade), `period date` (primer día del mes,
   mismo check que `ai_usage`), `model text` (check `^[a-z0-9][a-z0-9.-]{0,63}$`), `requests int`, `input_tokens`,
   `cache_write_tokens`, `cache_read_tokens`, `output_tokens` (bigint >= 0), `updated_at`; PK `(tenant_id, period, model)`.
   `input_tokens` = entrada SIN caché (la caché va en sus columnas). RLS activado sin políticas; `revoke all` de
   public/anon/authenticated; `grant` a service_role.
2. RPC `public.usage_add_model(p_tenant, p_period, p_model, p_requests, p_input, p_cache_write, p_cache_read, p_output)`:
   upsert atómico que suma, `security definer`, `set search_path = ''`, validaciones como `usage_add`, solo service_role.
3. Tabla `public.ai_model_prices` (nivel plataforma): `model` PK (mismo check), `label`, `input_per_mtok`,
   `cache_write_per_mtok`, `cache_read_per_mtok`, `output_per_mtok` (numeric(12,4) >= 0), `updated_at`, `updated_by uuid`.
   RLS sin políticas, solo service_role. Semilla con la página oficial
   https://platform.claude.com/docs/en/about-claude/pricing leída el 2026-11-30 (USD por millón de tokens):

   | model | label | input | cache write (5 min) | cache read | output |
   |---|---|---|---|---|---|
   | claude-haiku-5-5 | Claude Haiku 5.5 | 0.10 | 0.125 | 0.01 | 0.50 |
   | claude-sonnet-5-5 | Claude Sonnet 5.5 | 2 | 2.50 | 0.10 | 10 |
   | claude-opus-5-5 | Claude Opus 5.5 | 4 | 5 | 0.20 | 20 |
   | claude-fable-5-2 | Claude Fable 5.2 | 8 | 10 | 0.20 | 40 |

   Notas: Haiku 5.5 cobra más en prompts de más de 100 000 tokens (0.50 / 0.625 / 0.05 / 2.50); nuestros prompts son
   mucho menores, así que se usa el primer tramo y se dice en pantalla. Verificar en `src/lib/engine/llm.ts` qué TTL de
   caché se usa (5 min por defecto; si es 1 h, cache write = 2x input). Precios sin impuestos ni descuentos de lote.
4. RPC `public.platform_ai_usage(p_now timestamptz, p_months int default 6, p_tenant uuid default null)` -> jsonb con,
   por mes (los últimos `p_months`, 1..12, incluye el actual): filas por modelo (sumas de `ai_usage_models`) y el total
   de `ai_usage` del mes (para calcular lo que quedó "sin desglose" = total - suma por modelo, nunca negativo).
   `p_tenant` filtra a un negocio. security definer, solo service_role.
5. Mismo esquema en SQLite (`src/lib/data/sqlite/db.ts`) y en el fake (`src/lib/data/__tests__/supabase-fake.ts`).
6. `ai_usage` y `usage_add` NO cambian: los topes siguen leyendo `ai_usage`.
7. Revisar que borrar un negocio (cascade) y los scripts `backup` / `purge` / `delete-customer` cubren las tablas nuevas
   (si `backup` enumera tablas, agregarlas). Son totales agregados, sin datos personales: sin purga propia.

## A2. Registro por modelo
1. `UsageRepo.record(tenantId, v, at)`: `v` acepta además `model?`, `cacheReadTokens?`, `cacheWriteTokens?`. El total de
   `ai_usage` se calcula igual que hoy (entrada total = sin caché + caché leída + caché escrita), para no mover los topes.
   Si hay `model` válido (no `offline` ni `unknown`), sumar también en `ai_usage_models` con la división real.
2. `normalizeModel()`: minúsculas, quitar sufijo de fecha `-YYYYMMDD`, validar con el regex; si no pasa -> `other`.
3. `src/lib/engine/usage.ts` (`recordUsage`) pasa el modelo del `LLMResult` y la división de caché de `LLMUsage`.
4. Best effort como hoy: si falla el registro por modelo, se registra solo el error (nombre del error) y la respuesta al
   cliente no se afecta. Ambas escrituras en el orden: total primero (topes), luego por modelo.
5. Lecturas por negocio: `usage.byModel(tenantId, period)` (tenant-scoped) y, en el repo de plataforma, la lectura del
   RPC de A1.4. Pruebas de contrato en ambos backends + prueba negativa: lo de A nunca aparece en B ni en
   `platform_ai_usage(p_tenant = B)`.

## A3. Costos y predicción (módulo puro `src/lib/platform/ai-cost.ts`, con pruebas)
1. `costOf(usage, price)` = (input*in + cacheWrite*cw + cacheRead*cr + output*out) / 1e6.
2. Precios: tabla `ai_model_prices`. Modelo sin precio -> precio del modelo predeterminado (`ANTHROPIC_MODEL` o
   `DEFAULT_ANTHROPIC_MODEL`) y la fila se marca "estimado". `AI_PRICE_INPUT_PER_MTOK` / `AI_PRICE_OUTPUT_PER_MTOK` se
   mantienen solo como respaldo si la tabla no tiene el modelo predeterminado.
3. Tokens "sin desglose" (meses anteriores a esta fase): se cotizan con el modelo predeterminado, toda la entrada como
   entrada normal, marcados "estimado (antes de registrar el modelo)".
4. Cierre del mes actual: `projectMonth` (ritmo de los días transcurridos, UTC), ya existe; reutilizarlo.
5. Próximos 3 meses: con los meses COMPLETOS disponibles (hasta 6). Con 3 o más: crecimiento mes a mes, rango
   bajo = menor crecimiento, alto = mayor crecimiento de las últimas 3 transiciones, cada uno limitado a -50%..+100%,
   aplicado sobre el cierre estimado del mes actual. Con menos de 3 meses completos: los 3 meses = cierre estimado del
   mes actual (plano) y aviso "pocos datos: la predicción mejora con más meses de uso". Nunca inventar tendencia.
6. Dinero en USD con `Intl.NumberFormat` según idioma; tokens con separador de miles.

## A4. Consola
1. **Resumen (`/platform`)**, sección nueva "IA y costos":
   - Este mes por modelo: llamadas, entrada, caché escrita, caché leída, salida, costo; total.
   - Últimos 6 meses: costo por mes (tabla accesible + barras simples; colores del sistema, texto en tokens de tinta).
   - Predicción: cierre del mes y rango de los próximos 3 meses, con el aviso de pocos datos cuando aplique.
   - Nota fija: precios de lista de Anthropic sin impuestos; fecha de los precios; meses sin desglose = estimados.
   - El costo que hoy muestra Resumen y la lista de Negocios se calcula con el módulo nuevo (una sola fórmula).
2. **Ficha de negocio (`/platform/tenants/<id>`)**: uso del mes por modelo y su costo (solo ese negocio).
3. **Configuración (`/platform/settings`)**: tabla de precios editable (agregar/editar modelo; zod: modelo con el regex,
   precios 0..1000 con hasta 4 decimales). Acción con el guard de administrador, límite de 60 acciones por hora ya
   existente, auditoría `platform.price.updated` con el código del modelo (sin valores libres). Texto que diga de dónde
   salen los precios y que hay que revisarlos si Anthropic los cambia.
4. **Negocios (`/platform/tenants`)**: filtro por plan (`?plan=free|pro|business`), combinable con el filtro actual y la
   búsqueda, conteo por plan, se conserva en la paginación; valor inválido = todos.
5. **Ventas (`/platform/sales`)**: columna propia "Plan de interés" (badge; vacío = "Sin definir") y filtro
   `?plan=` combinable con `?status=`. El tamaño de empresa queda en su columna actual.
6. Textos es/en en `src/lib/platform/console-dict.ts`. Lenguaje simple, sin jerga.
7. Cualquier persona que no sea administradora sigue recibiendo 404 (pruebas).

## A5. Verificación
- Pruebas: normalización, `costOf` (incluye caché), predicción con 0/1/2/3/6 meses, "sin desglose", contrato en ambos
  backends, cross-tenant, filtros (plan + estado + búsqueda + paginación), acción de precios (validación, auditoría,
  404 para no administradores), render de las páginas de consola.
- `npm run typecheck && npm run lint && npm test` y `npx next build` en `platform/`, con la salida.
- Actualizar `docs/NEXT-STEPS.md` (sección de la fase A: qué hay, qué falta, que la migración va ANTES del código).
- Decir qué NO se verificó.

## Después (no en esta fase)
- Fase B: unidades de IA ponderadas por modelo, configuración por plan (tope, modelos, predeterminado) con excepciones
  por negocio, costo máximo por plan.
- Fase C: el negocio elige modelo según su plan.
