# Suscripciones mensuales con Stripe (2026-12-01)

Objetivo: cobrar mensualmente las suscripciones dentro de holaconversa.com.

Decisiones del dueño (2026-11-30):
- **Modelo mixto.** **Pro** tiene precio fijo mensual y el dueño del negocio se suscribe solo con tarjeta desde
  "Plan y uso". **Negocio** sigue cotizado por un agente de ventas: el administrador de la plataforma le asigna un
  precio mensual desde la consola y Stripe le cobra cada mes.
- **Moneda: pesos mexicanos (MXN).**
- **CFDI manual por ahora:** Stripe manda su recibo; el dueño de la plataforma emite el CFDI. La app solo junta los datos
  fiscales del cliente para que se pueda facturar.

## Reglas que no se negocian
- Trabajar SOLO en `C:\dev\Proyectos\Momentia\Chefman_Saas`, rama `feat/stripe-billing` desde `main`.
- Nunca leer ni imprimir `platform/.env.local`. Variables nuevas: solo nombres en `.env.example`.
- Sin `git push`, sin cambios en Supabase de producción, sin llamadas reales a Stripe (todo con mocks). Ninguna prueba
  `*-live` se corre.
- El webhook de Stripe verifica la firma `Stripe-Signature` sobre el cuerpo CRUDO (`req.text()`) con el SDK oficial
  (`stripe.webhooks.constructEvent`), con tolerancia por defecto, y falla cerrado.
- Multi-tenant: un evento de Stripe solo puede cambiar al negocio dueño de ese cliente de Stripe (mapeo guardado por
  nosotros), nunca por confiar solo en `metadata`. Prueba negativa cross-tenant obligatoria.
- No se guardan datos de tarjeta (Stripe Checkout y Customer Portal los manejan). No se registran en logs montos por
  cliente, correos ni datos fiscales; solo ids de evento, tipo y códigos de error.
- Paridad SQLite / Supabase y fake actualizado, como en la fase A.
- Si Stripe no está configurado (`STRIPE_SECRET_KEY` vacío), todo se comporta como hoy: "Contactar con un agente de
  ventas", sin botones de pago. Nada se rompe.

## S1. Dependencia y configuración
- Instalar el SDK oficial `stripe` (npm) fijando una versión exacta y fijar la `apiVersion` en el cliente.
- Variables (solo nombres en `.env.example`, con comentario):
  - `STRIPE_SECRET_KEY` (sk_test_… / sk_live_…)
  - `STRIPE_WEBHOOK_SECRET` (whsec_…)
  - `STRIPE_PRO_PRICE_ID` (price_… del producto Pro, recurrente mensual en MXN; el monto se define en Stripe)
- `src/lib/billing/stripe.ts` (solo servidor): cliente perezoso, `billingEnabled()`, lectura del precio Pro
  (`prices.retrieve`, caché en memoria 10 min) para mostrar monto, moneda y si el IVA va incluido
  (`tax_behavior`). Nunca exponer la clave al navegador.

## S2. Datos (migración `supabase/migrations/20261201120000_billing.sql`)
1. `public.tenant_billing` (una fila por negocio): `tenant_id` PK fk cascade, `stripe_customer_id` unique,
   `stripe_subscription_id` unique, `plan` ('pro' | 'business' | null), `status` (estado de la suscripción de Stripe:
   'incomplete','trialing','active','past_due','canceled','unpaid','incomplete_expired','paused' o null),
   `price_id`, `amount` (centavos), `currency`, `current_period_end timestamptz`, `cancel_at_period_end bool`,
   `updated_at`. RLS sin políticas; solo service_role.
2. `public.billing_offers` (propuesta de plan Negocio hecha por el administrador): `id`, `tenant_id` fk cascade,
   `amount` (centavos, > 0), `currency` ('mxn'), `stripe_price_id`, `status` ('open','accepted','canceled'),
   `created_at`, `created_by`, `updated_at`. Máximo una oferta 'open' por negocio. Solo service_role.
3. `public.tenant_tax_info` (datos para CFDI, opcionales): `tenant_id` PK fk cascade, `rfc`, `legal_name`,
   `tax_regime` (clave SAT de 3 dígitos), `postal_code` (5 dígitos), `cfdi_use` (clave SAT), `email` para la factura,
   `updated_at`. Validación de formato (RFC 12-13 caracteres). Solo service_role. Datos personales/fiscales: se borran
   con el negocio (cascade); documentar en privacidad.
4. `public.stripe_events` (idempotencia): `id` (evt_…) PK, `type`, `received_at`. Se purga a los 90 días en
   `lib/retention` (nuevo paso).
5. Mismo esquema en SQLite y en el fake; repos `billing` en ambos backends con contrato y pruebas cross-tenant.

## S3. Flujos
1. **Suscribirse a Pro (self-serve):** solo el rol **owner** del negocio. Server action crea (o reutiliza) el
   Customer de Stripe con `metadata.tenant_id`, guarda `stripe_customer_id`, y crea una Checkout Session
   `mode: "subscription"` con `STRIPE_PRO_PRICE_ID`, `client_reference_id = tenantId`,
   `subscription_data.metadata.tenant_id`, `locale: "es"`, `success_url` y `cancel_url` a `/billing` (con
   `PUBLIC_URL`), `allow_promotion_codes: true`, `billing_address_collection: "auto"`, `customer_update` para nombre y
   dirección, y `tax_id_collection` habilitado. Redirige a la URL de Stripe. Si ya tiene suscripción activa, no crea
   otra (manda al portal).
2. **Plan Negocio (cotizado):** en la ficha del negocio en la consola, el administrador escribe el monto mensual en MXN
   (con IVA incluido; mostrar la aclaración) y crea la oferta: la app crea un Price recurrente mensual en MXN para el
   producto "Negocio" (`STRIPE_BUSINESS_PRODUCT_ID`, variable nueva) con `metadata.tenant_id`, y guarda la oferta.
   El dueño del negocio ve en "Plan y uso": "Tu propuesta del plan Negocio: $X al mes" con botón "Aceptar y pagar"
   (Checkout igual que Pro con ese price). Cancelar oferta desde la consola. Auditoría `platform.billing.offer_created`
   / `offer_canceled` con códigos (monto en centavos permitido como número).
3. **Portal de cliente:** botón "Administrar pago y facturas" (solo owner) → `billingPortal.sessions.create` con
   `return_url` a `/billing`. Ahí cambia tarjeta, ve recibos y cancela.
4. **Webhook `/api/webhooks/stripe`:** límite de tamaño (1 MB), firma, idempotencia por `stripe_events`, y luego:
   - `checkout.session.completed` (mode subscription): ligar `stripe_subscription_id` al negocio del customer.
   - `customer.subscription.created|updated|deleted`: sincronizar `tenant_billing` y aplicar el plan:
     - `active` / `trialing` → `tenants.plan` = plan del price (Pro si es `STRIPE_PRO_PRICE_ID`, Negocio si es el price
       de la oferta abierta o su producto es `STRIPE_BUSINESS_PRODUCT_ID`) y tope de IA del plan (constantes
       `PLAN_AI_CAPS` en `rules.ts`, configurables por variables `AI_CAP_PRO` / `AI_CAP_BUSINESS`; la fase B lo moverá a
       la configuración por plan). La oferta pasa a 'accepted'.
     - `past_due` → mantener el plan (Stripe reintenta) y mostrar aviso en "Plan y uso" y en el panel.
     - `canceled` / `unpaid` / `incomplete_expired` → bajar a `free` con su tope; nunca borrar datos.
   - `invoice.payment_failed` / `invoice.paid`: solo actualizar estado (no guardar montos por factura).
   - Evento de un customer que no conocemos: 200 sin cambios (y log con el tipo, sin datos).
   - Toda la lógica de estado en funciones puras (`src/lib/billing/sync.ts`) con pruebas.
5. **La consola manda sobre el plan solo si no hay suscripción:** si un negocio tiene suscripción de Stripe vigente,
   el cambio manual de plan en la consola se bloquea con el aviso "Este plan lo controla Stripe".

## S4. Pantallas
1. **Plan y uso (`/billing`):**
   - Pro muestra el precio real de Stripe ("$X MXN al mes, IVA incluido" o "+ IVA" según `tax_behavior`).
   - Owner sin suscripción: botón "Suscribirme a Pro". Otros roles: "Pídele al dueño del negocio que lo active".
   - Con suscripción: estado (activa, pago pendiente, se cancela el DD/MM), próxima fecha de cobro y botón del portal.
   - Negocio: si hay oferta abierta, tarjeta con la propuesta y "Aceptar y pagar"; si no, "Contactar con un agente de
     ventas" como hoy.
   - Sección "Datos de facturación (CFDI)" (owner/admin): formulario con RFC, razón social, régimen fiscal, código
     postal, uso de CFDI y correo. Texto: "Te enviamos tu factura a este correo después de cada pago."
   - Mensajes tras volver de Stripe (`?checkout=success|canceled`), sin confiar en el parámetro para cambiar el plan
     (lo cambia solo el webhook).
2. **Precios (`/precios`):** si Stripe está configurado, Pro muestra su precio y el botón "Crear cuenta y suscribirme"
   (lleva a `/signup?next=/billing`); Negocio sigue con "Contactar con un agente de ventas". Gratis: "Crear cuenta"
   (quitar "Contactar con un agente de ventas" de Gratis, en `/precios` y en "Plan y uso"). Sin Stripe: como hoy.
3. **Consola:**
   - Resumen: ingresos mensuales recurrentes (MRR: suma de suscripciones activas, en MXN), negocios que pagan, pagos
     pendientes.
   - Negocios: columna o insignia de estado de pago; filtro "Pagando / Pago pendiente".
   - Ficha del negocio: estado de la suscripción, próximo cobro, enlace al cliente en el panel de Stripe, crear/cancelar
     oferta Negocio, y los datos fiscales para emitir el CFDI (solo administradores).
4. Textos es/en; lenguaje simple.

## S5. Legal (borrador para revisión de abogado)
- Términos: nueva sección de suscripción: renovación automática mensual, precio con IVA, cancelación en cualquier
  momento desde el portal (efectiva al final del periodo pagado), sin reembolsos parciales salvo lo que exija la ley,
  aviso de cambio de precio con 30 días, suspensión/bajada a Gratis por falta de pago, facturación CFDI a solicitud.
  Marcar como borrador.
- Privacidad: Stripe como encargado del pago; datos fiscales para facturar (y que la ley puede exigir conservarlos).
- Mantener `LEGAL_DRAFT = true`.

## S6. Verificación
- Pruebas: firma válida / inválida / cuerpo alterado / sin encabezado; idempotencia (mismo evento dos veces); cada
  transición de estado; cross-tenant (evento con customer de A y `metadata.tenant_id` de B no toca a B); solo owner
  puede iniciar checkout y portal; oferta Negocio (crear, aceptar vía webhook, cancelar, una sola abierta);
  bloqueo del cambio manual de plan; páginas con y sin Stripe configurado; validación de RFC/CP/régimen.
- `npm run typecheck && npm run lint && npm test` y `npx next build` en `platform/`.
- `docs/NEXT-STEPS.md`: sección Stripe con los pasos del dueño (crear cuenta, productos Pro y Negocio en MXN, claves de
  prueba en Vercel, endpoint del webhook con los eventos de S3.4, activar Customer Portal y recibos por correo) y que la
  migración va ANTES del código.
- Decir qué NO se verificó (nada contra Stripe real).
