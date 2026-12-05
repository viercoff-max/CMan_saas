# Siguientes pasos (para el dueño) — actualizado 2026-12-01

Estado: el MVP está **en línea** en https://conversa-mvp.vercel.app (Vercel Hobby + Supabase `Vicame_saas`).
Probado en línea el 2026-11-20: registro y confirmación de correo, panel de plataforma, contexto, Claude Haiku real,
escalamiento por seguridad con retención legal y un bot de Telegram real (@ConversaDemoBot).

## Publicado el 2026-11-20 (commits 517feef y siguiente)
1. **Contexto → «Opción rápida»**: subir UN archivo con todo el contexto (PDF, DOCX, TXT, MD, CSV o HTML, máx. 10 MB).
   Se guarda como fuente de datos general; las secciones quedan como opcionales ("Afinar por secciones").
2. **WhatsApp (beta), conexión MANUAL** con la app de Meta de cada negocio (ver abajo). No necesita configuración de la
   plataforma. El sitio público y los planes ya dicen «WhatsApp (beta)».
3. **Negocios demo**: «+ Crear negocio demo» (menú lateral o registro), plantillas cocina / ropa / cafetería, aviso
   amarillo y botón para borrarlo (solo la persona dueña). Límite: 5 negocios por cuenta y 10 demos por día. No se borra
   si tiene una conversación REAL con retención legal.
4. **Configuración asistida** (soporte con costo adicional): ofrecida en Canales → WhatsApp, en Plan y uso y en Precios.
   El contacto sale de `supportEmail` en `src/lib/platform/brand.ts` (vacío hoy: se muestra «muy pronto»). **Llénalo.**

Verificado: typecheck, lint (0 errores), 889/889 pruebas (incluye firma, token y aislamiento entre negocios del webhook
de WhatsApp), `next build`, borrado en cascada en Supabase (transacción revertida) y las pantallas en línea.
**No verificado**: WhatsApp con una app de Meta y un número reales; crear/borrar un demo en línea.

## WhatsApp manual: qué hace CADA NEGOCIO (o tu equipo, como servicio de soporte)
**Paso 1, en Meta (developers.facebook.com):** crear una app tipo «Empresa», agregar el producto WhatsApp, agregar y
verificar su número, y publicar la app (modo «Live»; en desarrollo solo responde a números de prueba).

**Paso 2, en Canales → WhatsApp (4 datos):**
| Campo | Dónde se obtiene |
|---|---|
| **ID del número de teléfono** | App de Meta → WhatsApp → Configuración de API (no es el celular) |
| **ID de la cuenta de WhatsApp Business** (WABA ID) | Mismo lugar, o Administrador de WhatsApp junto al nombre de la cuenta |
| **Clave de acceso permanente** (EAA…) | business.facebook.com → Configuración del negocio → Usuarios del sistema → usuario administrador con la cuenta de WhatsApp asignada → «Generar token» con SU app, caducidad «Nunca», permisos `whatsapp_business_messaging` y `whatsapp_business_management` |
| **Clave secreta de la app** (App Secret) | App de Meta → Configuración de la app → Básica → «Clave secreta de la app» |

«Conectar y probar» comprueba número y cuenta con Meta, suscribe SU app a los mensajes de esa cuenta y guarda todo
cifrado.

**Paso 3, de vuelta en Meta:** la tarjeta muestra una **dirección de webhook propia del negocio**
(`https://conversa-mvp.vercel.app/api/webhooks/whatsapp/<id>`) y un **token de verificación** generado. Se pegan en
App → WhatsApp → Configuración → Webhook («Verificar y guardar») y se suscribe el campo **messages**. La tarjeta pasa a
«Webhook verificado».

Seguridad: cada mensaje se acepta solo si la firma `X-Hub-Signature-256` (sobre el cuerpo original) coincide con la
clave secreta de ESE negocio, y solo para su propio número; si no, 403. Regla de WhatsApp: respuestas libres durante 24 h
desde el último mensaje del cliente; después se necesitan plantillas (pendiente).
Prueba sin número real: App → WhatsApp → Configuración de API da un número de prueba y un token temporal (24 h); agrega
tu celular como destinatario de prueba.

## WhatsApp con la app de la PLATAFORMA (opcional, más adelante)
Si configuras `META_APP_SECRET` y `META_VERIFY_TOKEN` en Vercel (webhook `/api/webhooks/meta`), la clave secreta
deja de ser obligatoria para los negocios. Para vender así a terceros Meta exige revisión de la app y, idealmente,
«Embedded Signup» (botón «Conectar con Facebook»). Pendiente.

## Pendiente antes de vender
- SMTP propio (p. ej. Resend) para correos de confirmación sin el límite de Supabase y para editar plantillas; CAPTCHA.
- Nombre comercial y datos legales en `src/lib/platform/brand.ts`; revisión de un abogado; luego `LEGAL_DRAFT = false`
  y `SITE_INDEXABLE = true`.
- Acuerdos de datos: Anthropic, Supabase, Vercel, Telegram/Meta; contrato de encargado con cada cliente.
- Vercel Pro (Hobby no permite uso comercial); proyecto de Supabase separado para producción; programar la purga diaria.
- Activar 2FA en Vercel, Supabase, GitHub y Anthropic.
- Borrar la carpeta vieja de OneDrive (`C:\Users\elect\OneDrive\Desktop\Proyectos`).

## Pendiente técnico conocido
- Plantillas de WhatsApp (fuera de 24 h), Embedded Signup, Instagram y Messenger («Próximamente»).
- Cobros (Stripe/CFDI) y límites por plan.
- Prueba en vivo del contrato de datos: `RUN_LIVE=1` contra un proyecto de prueba.
- Detalles menores en `docs/REQUESTS.md`, `docs/REVIEW-qa-2.md` y `docs/REVIEW-security-2.md`.

## Fase 3 publicada el 2026-11-22: ManyChat + Email (visual)
**ManyChat** (Canales → ManyChat, beta). ManyChat sigue con los flujos del negocio; Conversa responde las dudas.
1. El negocio pega su **clave de API de ManyChat** (ManyChat → Settings → API; requiere plan de pago). Probamos la clave
   con `GET /fb/page/getInfo` y la guardamos cifrada.
2. La tarjeta muestra la **dirección** `https://conversa-mvp.vercel.app/api/integrations/manychat/<id>`, el header
   **`Authorization: Bearer <token>`** (generado por nosotros; se puede rotar) y el **Body** a pegar en una acción
   «External Request» del flujo: `subscriber_id` (Contact Id), `name` (Full Name), `text` (Last Text Input) y `channel`
   (instagram / messenger / whatsapp / telegram).
3. Conversa contesta en la misma llamada: `reply`, `needs_human`, `reason`, `status` y un bloque «Dynamic Block v2».
   En ManyChat se mapea `$.reply` a un campo y se envía; `$.needs_human` sirve para pasar el caso al equipo.
4. Las conversaciones quedan en Mensajes (canal ManyChat) con su ficha de cliente. Una respuesta del equipo sale por
   `POST /fb/sending/sendContent`. Fuera de 24 h ManyChat la rechaza (código 3011) y la bandeja lo avisa.
Verificado con la especificación oficial de la API de ManyChat (api.manychat.com/swagger, Page API) y las pruebas
automáticas (endpoint con token, aislamiento entre negocios, escalamiento, envío desde la bandeja, error 3011).
**No verificado**: una cuenta real de ManyChat (no la probamos; la cuenta revisada es plan gratis, sin API) ni el
tiempo máximo de espera del External Request.

**Email**: tarjeta visual «Próximamente» en Canales (sin funcionalidad todavía).

## Fase 4 publicada el 2026-11-22: dashboard configurable
Inicio → «Métricas», con periodo Hoy / 7 días / 30 días y «Personalizar» (cada persona elige qué tarjetas ver y en qué
orden; se guarda por persona y por negocio en `dashboard_prefs`). Tarjetas disponibles:
esperando a una persona (urgentes), resueltas por el asistente (%), conversaciones, pasadas a una persona, primera
respuesta humana (mediana), tiempo para resolver (mediana), preguntas que el asistente no supo responder (con «Agregar al
contexto»), mensajes por día, horas pico (zona horaria del negocio), mensajes por canal, motivos de paso a persona, qué
responde el asistente, tu equipo (respuestas y asignadas), clientes nuevos y recurrentes, fuera de horario, consultas de
pedidos y uso de IA con costo aproximado (solo administradores; precio de referencia Haiku 0.10 / 0.50 USD por millón
de tokens, en `dashboard/page.tsx`). Definiciones exactas: `src/lib/metrics/dashboard.ts`.

## Fase 2 publicada el 2026-11-23: avisos en el celular y la computadora
Menú → «Notificaciones» (todas las personas del equipo):
- **Activar avisos en este dispositivo** (Web Push), **Enviar prueba**, lista de dispositivos y **qué avisos** quiere
  cada persona en cada negocio: casos urgentes (seguridad / legal), «un cliente necesita a una persona», «me asignaron
  una conversación».
- **App instalable**: manifiesto e íconos (`public/icon-*.png`, `scripts/make-icons.mjs`). iPhone necesita instalarla
  («Compartir → Agregar a inicio», iOS 16.4+) para recibir avisos; Android y computadora funcionan desde el navegador.
- **Privacidad**: el push va VACÍO; el teléfono pide el texto a `/api/push/latest` con la sesión de la persona. El aviso
  nunca muestra el nombre ni los mensajes del cliente (solo tipo, canal y negocio). Solo se llama a los servicios de push
  de los navegadores (lista permitida). Las llaves VAPID se derivan de `APP_SECRET` (no hay variable nueva; si se rota
  `APP_SECRET`, cada persona vuelve a activar sus avisos).
- Avisos guardados 30 días (purga). Pendiente: avisos por correo (requiere Resend) y por WhatsApp/Telegram al encargado.

## Consola de la plataforma publicada el 2026-11-23 (solo para los dueños de la plataforma)
- `/platform` (Resumen), `/platform/tenants` (Negocios con filtros), `/platform/tenants/<id>` (ficha y acciones),
  `/platform/compliance` (Cumplimiento), `/platform/audit` (Bitácora) y `/platform/settings` (Configuración, solo
  lectura: administradores, IA, retención e integraciones configuradas sí/no, nunca valores de claves). Cualquier otra
  persona recibe 404. Los administradores se agregan o quitan en SQL (`public.platform_admins`), no desde la consola.
- Acciones: suspender (motivo + escribir la dirección corta), reactivar, cambiar plan, ajustar tope de IA, borrar demo y
  levantar una retención legal (motivo obligatorio; atómico con su registro). Todo queda en la bitácora con códigos, sin
  texto libre. Máximo 60 acciones por hora por administrador.
- Datos: migración `20261123100000_platform_console.sql` (`platform_stats`, `platform_lift_legal_hold`, solo
  service_role; prueba `supabase/tests/platform_console.sql`). Solo conteos: nunca mensajes ni datos de clientes finales.
- Costo de IA: estimado con precios de lista de Claude Haiku 5.5 (`AI_PRICE_INPUT_PER_MTOK` / `AI_PRICE_OUTPUT_PER_MTOK`
  para cambiarlos). "IA hoy" es lo reservado contra `PLATFORM_DAILY_TOKEN_CAP` (cota superior, no el gasto exacto).
- Pendiente: registrar solicitudes ARCO manuales (hoy se ven las que cada negocio atiende y las de Meta), soporte
  asistido y facturación.

## Canales Instagram, Messenger y correo + contacto de ventas (2026-11-29)
- **Instagram y Messenger (beta):** igual que WhatsApp manual. Cada negocio usa SU app de Meta y en /channels pega el ID
  (cuenta de Instagram o página de Facebook), la clave de acceso de la página y el App Secret. Al conectar le damos su
  dirección de webhook (`/api/webhooks/instagram/<id>` o `/api/webhooks/messenger/<id>`) y su token de verificación.
  La app de Meta debe estar publicada (Live) y con los permisos de mensajes aprobados para hablar con cualquier cliente.
- **Correo (beta):** cada negocio usa SU cuenta de Resend. Paso 1: correo de atención (dominio verificado en Resend, con
  recepción activada) + clave de API. Paso 2: crea en Resend un webhook `email.received` a la dirección que le damos y pega
  su "Signing secret". Las respuestas salen desde su correo, en el mismo hilo; se ignoran respuestas automáticas.
- **TikTok:** anunciado como "Próximamente" (sin conexión todavía).
- **Precios → "Contactar con un agente de ventas":** abre /contacto. Las solicitudes llegan a la consola, pestaña
  **Ventas** (/platform/sales): marcar contactada / cerrar / borrar. Se borran solas a los 365 días
  (`SALES_LEAD_RETENTION_DAYS`). Hoy no llega correo de aviso: revisa la pestaña Ventas.
- Requiere la migración `20261129120000_email_channel_sales_leads.sql` en Supabase ANTES de publicar el código.

## Próximos cambios (acordados el 2026-11-30, en pausa)
1. **Prueba real de Instagram, Messenger y correo** con cuentas de prueba propias (hoy solo probados con simulaciones).
   El correo necesita una cuenta de Resend con dominio verificado.
2. **Resend como SMTP de Supabase** para los correos de confirmación y recuperación (hoy salen por el correo de Supabase,
   con límite bajo por hora). "Confirm email" ya está activado.
3. **Aviso por correo de cada solicitud de ventas** nueva (/contacto); hoy solo se ven en /platform/sales.
4. **Datos legales y revisión:** completar razón social, domicilio y correo de privacidad en `src/lib/platform/brand.ts`
   y pasar privacidad y términos por un abogado.

## Fase A (rama `feat/console-ai-costs`, sin publicar): IA y costos en la consola
Plan completo: `docs/PLAN-2026-11-30-fase-a-costos-ia.md`. **No cambia nada para los clientes** (topes y respuestas
igual que hoy; los topes siguen leyendo `ai_usage`).

**Qué hay**
- **Registro por modelo:** cada llamada de pago suma, además del total mensual, un contador por modelo y mes
  (`ai_usage_models`: llamadas, entrada sin caché, caché escrita, caché leída y salida). Solo cifras: ningún texto de
  mensajes ni datos de clientes. Si falla el registro por modelo, el total y la respuesta no se afectan.
- **Consola, Resumen, sección «IA y costos»:** este mes por modelo (con costo), últimos 6 meses, cierre estimado del mes
  y rango de los próximos 3 meses (con aviso de «pocos datos» si hay menos de 3 meses completos).
- **Consola, ficha de negocio:** su uso de IA del mes por modelo y su costo (solo de ese negocio).
- **Consola, Configuración:** tabla de **precios por modelo** editable (USD por millón de tokens; auditoría
  `platform.price.updated`). Semilla con la página oficial de Anthropic leída el 2026-11-30: Haiku 5.5, Sonnet 5.5,
  Opus 5.5 y Fable 5.2. **Revísalos si Anthropic cambia sus precios.** `AI_PRICE_*_PER_MTOK` quedó solo como respaldo.
- **Negocios:** filtro por plan (`?plan=free|pro|business`) combinable con estado y búsqueda, con conteo por plan.
- **Ventas:** columna «Plan de interés» y filtro por plan (`?plan=`) combinable con el estado.

**Orden de publicación:** aplicar en Supabase la migración `supabase/migrations/20261130120000_ai_usage_models.sql`
**ANTES** de desplegar el código (el código llama a `usage_add_model`; sin la migración el registro por modelo falla en
silencio y la consola muestra «No se pudieron leer los datos de IA por modelo»). Después, correr
`supabase/tests/ai_usage_models.sql` en un proyecto o rama de prueba (no lo corre `npm test`).

**Cómo leer los números:** son precios de lista, sin impuestos ni descuentos. Haiku 5.5 cobra más en consultas de más de
100 000 tokens; las nuestras son mucho menores, por eso se usa la tarifa normal. El uso de antes de esta fase (sin
modelo) se cotiza con el modelo predeterminado y se marca «estimado».

**Pendiente (no incluido en la fase A)**
- **Fase B:** topes en **unidades de IA ponderadas por modelo**, configurables por plan (tope, modelos permitidos, modelo
  predeterminado), con excepciones por negocio y costo máximo por plan.
- **Fase C:** que cada negocio elija su modelo según su plan.
- No verificado: la migración en Supabase real, las pantallas en un navegador con datos reales y `*-live.test.ts`.

## Unidades de IA (UIA) y plan Básico (rama `feat/plans-uia-mercadopago`, sin publicar)
Plan completo: `docs/PLAN-2026-12-04-uia-freemium-google-mercadopago.md`. Esta parte es la 1a.
- **Solo Haiku:** todas las conversaciones usan `claude-haiku-5-5`. `ANTHROPIC_MODEL` ya no cambia el modelo, salvo con
  `ALLOW_MODEL_OVERRIDE=1`, que es solo para pruebas locales. `AI_CAP_PRO` y `AI_CAP_BUSINESS` ya no se usan.
- **UIA:** 1 UIA es 1 respuesta del asistente.
  - Por mes: Gratis 0, Básico 4,000, Pro 12,000 y Negocio 40,000.
  - Los paquetes (`tenant_uia_packs`) no vencen y se usan después de las UIA del mes.
  - Sin UIA, la conversación pasa al equipo.
  - El tope de tokens queda como protección oculta: 8,000 tokens por UIA del plan.
- **Pantallas:**
  - «Plan y uso» muestra las UIA del mes, el saldo de paquetes y los 4 planes con precio y UIA, igual que `/precios`.
  - El panel muestra «UIA del mes».
  - En la consola, cambiar de plan aplica sus UIA. **Regalar UIA** agrega un paquete de hasta 40,000 y queda en la
    auditoría.

**Orden de publicación:**
1. Aplicar `supabase/migrations/20261204120000_uia_plans.sql` **antes** de desplegar el código. El código llama a
   `uia_status` y a `uia_mark_pack_used`; sin la migración, la IA queda bloqueada y pasa todo al equipo.
2. Correr `supabase/tests/uia_plans.sql` en un proyecto o rama de prueba (`npm test` no la corre).

**⚠ Antes de aplicarla:** la migración deja en 0 UIA a todos los negocios en plan Gratis, así que su asistente deja de
contestar con IA. Pro y Negocio reciben sus UIA. Revisa en qué plan está cada negocio real, por ejemplo Chefman, y
cámbialo desde la consola si debe seguir con IA.

### 1b: menú de opciones para el plan Gratis (sin IA)
- **Qué hace:** en Gratis, el asistente contesta con un menú que el negocio arma en **Menú de opciones** (`/menu`, solo
  dueños y administradores, solo se ve en Gratis).
  - Hasta 3 niveles y 9 opciones por nivel. El cliente contesta con el número.
  - El último número siempre es «Hablar con una persona». `0` vuelve atrás y «menú» empieza de nuevo.
  - No llama a la IA ni gasta UIA.
- **Pasa al equipo:** si el cliente pide una persona, si hay una señal de seguridad, después de 3 respuestas que no
  coinciden con ninguna opción, o si el negocio aún no guarda su menú.
- **Planes de pago:** siguen con IA aunque tengan un menú guardado.
- **Orden de publicación:**
  1. Aplicar `supabase/migrations/20261204130000_tenant_menus.sql` antes de desplegar.
  2. Correr `supabase/tests/tenant_menus.sql` en un proyecto o rama de prueba.
- **⚠ Al publicar:** los negocios en Gratis sin menú guardado pasan **todas** sus conversaciones al equipo. Pídeles que
  guarden su menú; la pantalla ya trae un ejemplo para empezar.
- **Aún no se aplica:** los límites del plan Gratis (1 canal, 2 personas, 500 conversaciones y 30 días de historial).
  Hoy solo se muestran en `/precios`.

### 2: entrar con Google
- **Qué hace:** «Continuar con Google» en `/login` y `/signup`, solo en modo Supabase. Google vuelve a `/auth/callback`.
  - El inicio de sesión queda en la auditoría como los de contraseña (IP con hash, nunca el correo).
  - Una persona nueva crea su negocio en `/onboarding`.
- **Términos:** `/onboarding` pide aceptar los Términos y el Aviso de privacidad (casilla obligatoria) a todo negocio
  nuevo, también a quien entra con correo. Queda en la auditoría (`tenant.terms_accepted`) con la versión
  `TERMS_VERSION`, que está en `src/lib/platform/brand.ts`. Cámbiala cuando el abogado apruebe los textos.
- **El botón no se ve** mientras `GOOGLE_SIGNIN_ENABLED` no sea `1`.
- **Lo que haces tú, en este orden:**
  1. En Google Cloud Console: crea un «ID de cliente de OAuth» de tipo «Aplicación web».
     - Orígenes autorizados: `https://www.holaconversa.com`.
     - URI de redireccionamiento autorizado: `https://mtujcjprgvqmnushpoph.supabase.co/auth/v1/callback`.
     - En la pantalla de consentimiento, pon el nombre de la app, el logo y los enlaces a `/privacidad` y `/terminos`.
       Solo pide correo y perfil.
  2. En Supabase → Authentication → Sign In / Providers → Google: actívalo y pega el ID y el secreto del cliente.
     El secreto queda solo en Supabase, nunca en el código ni en Vercel.
  3. En Supabase → Authentication → URL Configuration: agrega `https://www.holaconversa.com/auth/callback**` a
     «Redirect URLs».
  4. En Vercel: `GOOGLE_SIGNIN_ENABLED=1` y vuelve a desplegar.
  5. Prueba con una cuenta de Google que no tenga negocio. Debe llegar a «Tu negocio» y pedir los Términos.
- **Misma cuenta:** si alguien ya tenía cuenta con correo y entra con Google con el mismo correo, Supabase usa la misma
  cuenta, porque Google confirma el correo. No se duplica el negocio.

### 3: cobros con Mercado Pago (Stripe queda apagado)
- **Qué hace:** con `BILLING_PROVIDER=mercadopago`, el dueño del negocio contrata Básico ($990), Pro ($2,490) o
  Negocio ($5,990) + IVA desde «Plan y uso». Mercado Pago cobra cada mes y el plan cambia cuando Mercado Pago lo
  aprueba. Los precios están en `PLAN_PRICE_MXN` (`src/lib/data/rules.ts`), que también usa `/precios`.
  - **Cambio de plan:** se crea una suscripción nueva; al aprobarse, la anterior se cancela sola.
  - **Cancelar:** botón con confirmación. Ya no se cobra y el plan sigue hasta la fecha del cobro siguiente; después
    pasa a Gratis. No se borra nada.
  - **Pago que falla:** Mercado Pago lo reintenta. Si sigue sin pagarse 14 días después de la fecha
    (`BILLING_PAST_DUE_GRACE_DAYS`), el negocio pasa a Gratis.
  - **Paquete de UIA:** 4,000 UIA por $490 + IVA, pago único, solo en planes de pago. Se acredita una sola vez por pago.
  - **Datos fiscales:** el negocio los deja en «Plan y uso» y tú los ves en la consola, en la ficha del negocio.
- **Seguridad:**
  - El webhook verifica la firma `x-signature` y siempre vuelve a leer el estado en Mercado Pago, sin confiar en lo que
    trae la notificación.
  - Solo cambia el negocio dueño del id que guardamos nosotros.
  - Revisamos la referencia, el monto y la moneda.
- **Stripe:** el código sigue ahí, pero no hace nada sin `BILLING_PROVIDER=stripe`.
- **Orden de publicación:**
  1. Aplicar `supabase/migrations/20261204140000_mercadopago.sql` antes de desplegar (solo agrega tablas).
  2. Correr `supabase/tests/mercadopago.sql` en un proyecto o rama de prueba (`npm test` no la corre).
- **Lo que haces tú, primero con credenciales de prueba:**
  1. En Mercado Pago Developers → «Tus integraciones»: crea una aplicación (pagos en línea, suscripciones).
  2. En «Credenciales de prueba», copia el Access Token (puede empezar con `TEST-` o con `APP_USR-`). Crea dos cuentas de prueba, una vendedora y una
     compradora, para pagar sin dinero real.
  3. En «Webhooks», en modo de prueba:
     - URL: `https://www.holaconversa.com/api/webhooks/mercadopago`.
     - Eventos: «Pagos» (`payment`), «Planes y suscripciones» (`subscription_preapproval`) y
       `subscription_authorized_payment`.
     - Copia la «clave secreta».
  4. En Vercel:
     - `BILLING_PROVIDER=mercadopago`, `MP_ACCESS_TOKEN` y `MP_WEBHOOK_SECRET`.
     - Con `PUBLIC_URL=https://www.holaconversa.com`.
     - Despliega. Sin `MP_LIVE=1` es modo de prueba: solo los administradores de la plataforma ven los botones,
       salvo con `BILLING_TEST_OPEN=1`. El prefijo del token no decide el modo.
  5. Prueba con la compradora:
     - Contratar Básico, cambiar a Pro, cancelar y comprar un paquete.
     - Revisa la ficha del negocio en la consola.
  6. Para producción, repite los pasos 2 a 4 con las credenciales de producción y el webhook de producción, agrega
     `MP_LIVE=1` y quita `BILLING_TEST_OPEN`.
- **A mano:**
  - **Factura (CFDI):** se emite con los datos fiscales de la consola. Mercado Pago solo manda su comprobante.
  - **Reembolso de un paquete:** se hace en el panel de Mercado Pago. Las UIA ya acreditadas no se quitan solas; si
    hace falta, ajústalas con «Regalar UIA».
  - **Antes de borrar un negocio que paga:** cancela su suscripción, desde su «Plan y uso» o en Mercado Pago.
- **No verificado:** nada se probó contra Mercado Pago real. Los pagos se probaron con un Mercado Pago simulado en las
  pruebas. Falta confirmar con credenciales de prueba:
  - el formato real de las notificaciones y de la firma;
  - el campo `next_payment_date`;
  - que el link de pago de la suscripción acepte cuentas de prueba.
- **Stripe, si se vuelve a usar:** su migración `20261201120000_billing.sql` todavía no acepta el plan `basic`.

### 4: límites del plan Gratis, conservación por plan y cambio de plan sin cobro (2026-12-04)
- **Gratis** (`src/lib/plans/limits.ts`), revisado en el servidor:
  - **1 canal:** conectar un segundo canal responde «El plan Gratis incluye 1 canal»; volver a conectar el mismo sí se
    puede.
  - **2 personas:** cuenta los miembros más las invitaciones pendientes.
  - **500 conversaciones al mes:** desde la conversación nueva número 501 del mes, el menú ya no contesta y la
    conversación pasa al equipo. No se pierde ningún mensaje.
- **Conservación por plan** (limpieza `npm run purge`): Gratis 30 días, Básico 90, Pro 180 y Negocio 365.
  `RETENTION_DAYS` solo aplica si no se puede leer el plan.
- **Cambio de plan sin cobro:** un administrador de la plataforma (`PLATFORM_ADMIN_EMAILS`) ve en «Plan y uso» una
  tarjeta para poner el negocio en el que está en cualquier plan, sin Mercado Pago. Es para la cuenta demo (Demo Store)
  y las pruebas. Usa la misma regla y la misma bitácora que «Cambiar plan» en la consola.
- **Textos legales** (borrador, `LEGAL_DRAFT = true`), conforme a la LFPDPPP de 2025:
  - Aviso de privacidad integral y Términos para negocios.
  - Acuerdo de tratamiento de datos (contrato de encargo) nuevo, en `/acuerdo-de-datos`.
  - Faltan los datos de `brand.ts` y la revisión de un abogado.

**Pendiente:**
- Aplicar los límites de los planes de pago (canales, personas, documentos). Hoy solo se muestran en `/precios`.

## Suscripciones mensuales con Stripe (rama `feat/stripe-billing`, sin publicar; APAGADO desde el 2026-12-04)
> Desde el 2026-12-04 el proveedor es Mercado Pago (arriba). Stripe solo se enciende con `BILLING_PROVIDER=stripe`.
Plan completo: `docs/PLAN-2026-12-01-stripe-suscripciones.md`. **Sin `STRIPE_SECRET_KEY` la plataforma funciona
exactamente como hoy** («Contactar con un agente de ventas», sin botones de pago); solo Gratis deja de tener el botón de
ventas. Modelo: **Pro** con precio fijo (el dueño del negocio se suscribe con tarjeta desde «Plan y uso»), **Negocio**
cotizado (tú le pones un monto mensual en la consola y el dueño lo acepta y paga). Moneda **MXN**. **CFDI manual:** Stripe
manda su recibo; tú emites la factura con los datos fiscales que el negocio captura en «Plan y uso».

### Orden de publicación (importante)
1. Aplicar en Supabase la migración `supabase/migrations/20261201120000_billing.sql` **ANTES** de desplegar el código
   (crea `tenant_billing`, `billing_offers`, `tenant_tax_info` y `stripe_events`; todo solo para el servidor, con RLS y sin
   políticas). Después correr `supabase/tests/billing.sql` en un proyecto o rama de prueba (no lo corre `npm test`).
2. Desplegar el código con Stripe **apagado** (sin variables) y comprobar que todo sigue igual.
3. Probar con claves de **prueba** en un entorno que NO sea el de producción (abajo) y solo entonces pasar a claves `live`.

### Dónde probar con claves de prueba (no mezclar con clientes reales)
- **Lo correcto:** un *Preview* de Vercel (o un staging) con su propia base de datos de Supabase y las claves `sk_test_…`.
- **No pongas claves de prueba en Production.** Si aun así lo haces (por ejemplo para una demo en holaconversa.com), la app se
  protege: con una clave de prueba **solo los administradores de la plataforma** ven el precio, «Suscribirme», «Aceptar y
  pagar» y el portal; los dueños reales ven «Plan y uso» como si Stripe estuviera apagado, y `/precios` no muestra precio ni
  botón de pago. `STRIPE_TEST_OPEN=1` abre esas pantallas a todos (solo para una demo abierta a propósito). Los eventos de un
  modo (`livemode`) que no coincide con el de la clave se ignoran y quedan en el log (`ignored=livemode_mismatch`).
- **Antes de pasar de prueba a `live` en la misma base de datos**, borra lo creado en modo de prueba (si no, esos negocios
  seguirían mostrando una suscripción que no existe en el modo `live`). En Supabase, como `postgres`:
  `update public.tenants set plan = 'free', ai_monthly_token_cap = 300000 where id in (select tenant_id from public.tenant_billing where livemode is distinct from true);`
  `delete from public.billing_offers where tenant_id in (select tenant_id from public.tenant_billing where livemode is distinct from true);`
  `delete from public.tenant_billing where livemode is distinct from true;` y `delete from public.stripe_events;`.
  (Las propuestas y precios de prueba se borran también en Stripe al cambiar de modo: los ids no existen en `live`.)

### Lo que haces tú en Stripe (modo de prueba primero)
1. Crear la cuenta de Stripe (México) y activar el modo de prueba.
2. Crear el producto **Pro**: precio **recurrente, mensual, en MXN** (el monto se define ahí, no en el código). Define si el
   precio lleva el IVA incluido (*Tax behavior*: «Inclusive»); la app muestra «IVA incluido» o «+ IVA» según eso.
   Copia el id del precio (`price_…`) a `STRIPE_PRO_PRICE_ID`.
3. Crear el producto **Negocio** (sin precio fijo: la consola crea un precio mensual en MXN por cada propuesta). Copia su id
   (`prod_…`) a `STRIPE_BUSINESS_PRODUCT_ID`. **Sin esta variable no se pueden crear propuestas Negocio.**
4. En Vercel definir: `STRIPE_SECRET_KEY` (`sk_test_…` en Preview; `sk_live_…` en Production), `STRIPE_WEBHOOK_SECRET`,
   `STRIPE_PRO_PRICE_ID`, `STRIPE_BUSINESS_PRODUCT_ID` y **`PUBLIC_URL` con `https://`** (obligatoria: de ahí salen las
   direcciones de regreso de Stripe; Configuración de la consola avisa si falta). Opcionales: `AI_CAP_PRO` (3 000 000) y
   `AI_CAP_BUSINESS` (10 000 000): tope de IA que recibe el negocio al activarse el plan (nunca se baja un tope más alto
   puesto a mano); `BILLING_PAST_DUE_GRACE_DAYS` (14); `STRIPE_TEST_OPEN` (solo pruebas, ver arriba).
5. Crear el endpoint del webhook **con la versión de API `2026-11-18.endive`** (Developers → Webhooks → *Add endpoint* →
   *Show advanced options* → *API version*): **`https://www.holaconversa.com/api/webhooks/stripe`**, con estos 6 eventos y
   ninguno más: `checkout.session.completed`, `customer.subscription.created`, `customer.subscription.updated`,
   `customer.subscription.deleted`, `invoice.payment_failed`, `invoice.paid`. Copia su *signing secret* (`whsec_…`) a
   `STRIPE_WEBHOOK_SECRET` y vuelve a desplegar. El webhook usa cada evento solo como aviso y lee la suscripción actual
   directo de Stripe con esa misma versión; si el endpoint usa otra, el log muestra `api_version_mismatch` (sin datos).
6. **Una sola suscripción por cliente:** en Settings → Billing → *Checkout and Payment Links* (o *Subscriptions*) activa
   «**Limit customers to one subscription**». La app ya revisa en Stripe antes de crear el pago, pero esto lo impide
   también ante un doble clic o dos pestañas.
7. **Customer Portal** (Settings → Billing → Customer portal): permitir cambiar la tarjeta, ver facturas y **cancelar la
   suscripción (al final del periodo)**. **Desactivar** «cambiar cantidad» (*quantity*) y «cambiar de plan/precio»
   (*switch plans*), y **no permitir códigos de promoción** en el portal: el cambio de plan se hace por la consola.
8. **Revenue recovery** (Settings → Billing → Subscriptions and emails → *Manage failed payments*): tras los reintentos
   configura «**Cancel the subscription**» (o «Mark the subscription as unpaid»). Sin esto Stripe puede dejar la
   suscripción en `past_due` indefinidamente; la app solo da un periodo de gracia (`BILLING_PAST_DUE_GRACE_DAYS`, 14 días
   desde que vio el primer `past_due`) y después baja el negocio a Gratis, aunque Stripe siga reintentando.
9. Activar los **recibos por correo** de pagos exitosos (Settings → Customer emails) y, si lo quieres, la recolección de
   RFC (la app ya pide el *tax ID* en Checkout). Los códigos de promoción de Checkout están permitidos: el MRR de la consola
   usa el precio de lista, no el descuento.

### Qué hay
- **Plan y uso (`/billing`):** Pro muestra su precio real de Stripe; el **dueño** ve «Suscribirme a Pro» (los demás roles:
  «Pídele al dueño…»). Al volver de pagar (`?checkout=success`) se esconden los botones de pago y dice «Estamos confirmando
  tu pago…» hasta que llega el webhook. Con suscripción: estado, próximo cobro o «se cancela el …» y «Administrar pago y
  facturas» (portal). «Negocio»: si tienes una propuesta abierta para ese negocio, ve «Tu propuesta del plan Negocio: $X al
  mes» y «Aceptar y pagar». Sección «Datos de facturación (CFDI)» para dueño y admin (el régimen debe corresponder al RFC:
  12 caracteres = persona moral, 13 = persona física). Aviso de pago pendiente también en todo el panel.
- **Precios (`/precios`):** con Stripe, Pro muestra su precio y «Crear cuenta y suscribirme» (`/signup?next=/billing`).
- **Consola:** Resumen (ingreso mensual recurrente, negocios que pagan = activas + en prueba, pagos pendientes), Negocios
  (insignia de pago y filtros «Pagando» / «Pago pendiente», solo con Stripe encendido), ficha del negocio (suscripción,
  enlace al cliente en Stripe, **crear/cancelar la propuesta Negocio**, datos fiscales) y Configuración (estado de Stripe,
  del producto Negocio y de `PUBLIC_URL`: solo configurado o no). Con una suscripción vigente (activa, en prueba o
  pago pendiente) el cambio manual de plan se bloquea («Este plan lo controla Stripe»), esté Stripe encendido o no.
- **Webhook `/api/webhooks/stripe`:** verifica la firma sobre el cuerpo crudo; es idempotente en dos fases (`processing` →
  `done`; un duplicado mientras se procesa recibe 409 y Stripe reintenta; un `processing` de más de 5 minutos se retoma); y
  solo cambia al negocio dueño del cliente de Stripe guardado por nosotros (nunca por `metadata`). Cada evento solo avisa:
  se pide a Stripe la suscripción **actual** y se guarda con una escritura *compare-and-set* (una lectura más vieja nunca
  gana). `active`/`trialing` ponen el plan y su tope de IA; `past_due` conserva el plan durante la gracia; `canceled`/
  `unpaid`/`incomplete_expired`/`paused` bajan a Gratis (nunca se borran datos); `incomplete` no cambia nada.
- **Legal (borrador, `LEGAL_DRAFT` sigue en `true`):** términos y privacidad (Stripe recibe correo del dueño, nombre del
  negocio, dirección de facturación y RFC/tax ID; los datos de la tarjeta solo los ve Stripe). **Pásalos por un abogado
  antes de cobrar.**

### Procedimientos
- **Pasar un negocio de Pro a Negocio:** (1) en la consola, ficha del negocio → «Propuesta del plan Negocio» → crea la
  propuesta (la ficha avisa que el negocio ya paga Pro y que aceptar NO cambia su suscripción); (2) en el panel de Stripe,
  abre su suscripción → *Update subscription* → cambia el precio por el de la propuesta (el id `price_…` aparece en
  Stripe, en el producto Negocio) **sin agregar una segunda suscripción**; (3) el webhook lo detecta, lo pasa a Negocio y
  marca la propuesta como aceptada. Un negocio sin suscripción acepta la propuesta él mismo con «Aceptar y pagar».
- **Dar de baja a un negocio que paga:** primero cancela su suscripción en Stripe (o que el dueño la cancele en el portal);
  la app **no deja borrar un negocio demo con suscripción vigente** (dueño y consola), y no cobra a negocios demo. Un negocio
  real no se borra desde la app: cancela en Stripe primero, para no seguir cobrando a un cliente que ya no existe.
- **Cómo emitir un CFDI (manual):** ficha del negocio en la consola → «Datos fiscales para el CFDI» → factura desde tu
  sistema con el monto del recibo de Stripe. El negocio puede borrar sus datos fiscales cuando quiera; se borran con el negocio.
- **Cliente borrado en Stripe:** si borras un cliente en el panel de Stripe, el siguiente intento de pago crea uno nuevo y lo
  vuelve a ligar solo.

### Pasar a producción (live)
Repetir los pasos 2 a 9 con las claves y productos de modo **live** (los ids cambian), limpiar los datos de prueba (arriba),
cambiar las variables en Vercel y volver a desplegar. Probar antes con una tarjeta de prueba de Stripe
(`4242 4242 4242 4242`) en un Preview: suscribirse, ver el plan cambiar, simular un cobro fallido, cancelar desde el portal.

### No verificado (nada se probó contra Stripe real)
El pago de punta a punta, la firma con tu *signing secret* real, el Customer Portal, el recibo por correo, la migración en
Supabase real ni `supabase/tests/billing.sql`, ni las pantallas en un navegador (incluido 375 px).
