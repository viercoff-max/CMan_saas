# UIA, plan Gratis sin IA, acceso con Google y Mercado Pago (2026-12-04)

Rama `feat/plans-uia-mercadopago`. La rama `design/pagina-precios` ya tiene la nueva página `/precios`
(commit ccff3a0) y está incluida en esta.

## Decisiones del dueño

- **Modelo:** por ahora todas las conversaciones usan Claude Haiku 5.5.
- **UIA (unidad de IA):** 1 UIA = 1 respuesta del asistente.
  - Por mes: Gratis 0, Básico 4,000, Pro 12,000 y Negocio 40,000.
  - Paquete extra: 4,000 UIA por $490 MXN + IVA.
- **Plan Gratis:** sin IA. El negocio arma en el panel un menú de opciones (árbol de decisiones) con respuestas fijas,
  submenús y la opción "hablar con una persona".
- **Cobro:** Mercado Pago. Los tres planes de pago tienen precio fijo y suscripción mensual desde la cuenta:
  Básico $990, Pro $2,490 y Negocio $5,990, todos en MXN + IVA. Los paquetes de UIA son un pago único.
- **Stripe:** queda apagado, pero su código se conserva.
- **Acceso con Google:** para entrar y para crear cuenta (Supabase Auth).

## Valores por omisión (los decidí yo; se pueden cambiar)

- **Plan Gratis:** 1 canal, 2 personas del equipo, hasta 500 conversaciones al mes y 30 días de historial.
- **Paquetes de UIA:** no vencen. Se gastan solo cuando se acaban las UIA del mes, y las del mes se reinician cada mes.
- **IVA:** el precio se publica sin IVA y se cobra con IVA (16 %).
  - Básico: $1,148.40
  - Pro: $2,888.40
  - Negocio: $6,948.40
  - Paquete: $568.40
- **Cuando se acaban las UIA y no hay paquete:** la conversación pasa al equipo, como hoy.
- **Tope de tokens:** se queda como protección contra abuso. Es de 8,000 tokens por UIA del plan y el cliente no lo ve.

## Reglas

- Las mismas de siempre:
  - Multi-tenant, con prueba negativa entre negocios.
  - Sin leer `.env.local`.
  - Sin push.
  - Sin cambios en Supabase de producción sin aprobación.
  - Paridad entre SQLite y Supabase, y el fake actualizado.
  - Conventional Commits.
- La migración de cobro (`20261201120000_billing.sql`) nunca se aplicó, así que se puede reescribir para que sirva a
  cualquier proveedor.
- Mercado Pago:
  - El webhook verifica `x-signature` (HMAC-SHA256 con `x-request-id` y `ts`) con comparación en tiempo constante.
  - Después de verificarlo, la app vuelve a leer el recurso desde la API de Mercado Pago, como se hacía con Stripe.
  - Cada aviso se procesa una sola vez.
  - Sin datos de tarjeta en la app.

## Partes (un commit o más por parte)

- **1a.**
  - Usar solo Haiku en las conversaciones.
  - Agregar el plan `basic`.
  - Agregar `tenants.ai_monthly_uia` y la tabla `tenant_uia_packs`, que es el registro de compras.
  - Agregar `ai_usage.pack_used`.
  - Medir y cortar por UIA: la app pasa la conversación al equipo cuando las UIA del mes y las del paquete llegan a 0.
  - Mostrar "Plan y uso" en UIA y alineada con `/precios`.
  - En la consola, cambiar de plan aplica las UIA del plan, y el administrador puede regalar UIA.
- **1b.**
  - Menú de opciones para el plan Gratis: tabla `tenant_menus` con el árbol en JSON validado con zod (máximo 3
    niveles y 9 opciones por nivel).
  - Guardar en la conversación en qué opción del menú va el cliente.
  - El motor contesta con el menú en lugar de la IA cuando el plan es Gratis.
  - Editor en el panel y prueba en el simulador.
- **2.** Acceso con Google:
  - Botón en `/login` y `/signup`.
  - Ruta `/auth/callback`, que cambia el código por la sesión.
  - Si la persona no tiene negocio, la app le pide crearlo y aceptar los Términos.
  - Con el backend SQLite, el botón no aparece.
- **3.** Mercado Pago:
  - Proveedor `BILLING_PROVIDER` (`off`, `mercadopago` o `stripe`); por omisión, apagado.
  - Suscripción mensual (preapproval) por plan y Checkout Pro para los paquetes.
  - Webhook en `/api/webhooks/mercadopago`.
  - Sincronizar el plan: un pago al corriente lo activa; uno pendiente da un periodo de gracia; uno cancelado o en
    pausa regresa a Gratis.
  - Acreditar los paquetes una sola vez por pago.
  - Consola: pagos y estado de cada negocio.
  - Datos fiscales para el CFDI: se reusan.
- **4.** Verificación:
  - typecheck, lint, pruebas y build.
  - Revisión de seguridad y de QA.
  - Pasos del dueño en `docs/NEXT-STEPS.md`: cuenta de Mercado Pago, credenciales de prueba, webhook y cliente OAuth
    de Google en Google Cloud y en Supabase.
