# Costo de los planes para 100 negocios (sin ganancia), 2026-12-01

Escenario: 100 negocios que pagan, sin plan gratuito, tres planes (el personalizado queda fuera). Los clientes atienden
volumen. Ejemplo de referencia: Chefman, con unos 1 000 pedidos al mes.

Este documento solo calcula lo que cuesta operar. La ganancia se decide después.

## 1. Supuestos

**Qué es una conversación.** Todo lo que escribe un cliente final en 24 horas, hasta 12 turnos (después pasa a una
persona). En promedio son 4 respuestas del asistente.

**Tokens por respuesta.**
- Estimado: 2 500 de entrada y 300 de salida. Incluye el prompt del sistema, 4 fragmentos de la base de conocimiento,
  6 mensajes de historial y el mensaje del cliente. La salida considera el razonamiento corto de Haiku 5.5 con esfuerzo
  "low".
- Medido hoy en producción: 691 de entrada y 96 de salida, sobre 4 llamadas de prueba. La estimación es unas 3 veces
  mayor a propósito, para quedar del lado seguro.

**Tokens por conversación.** 10 000 de entrada y 1 200 de salida, contando un 20 % extra por reintentos y consultas de
pedido. No se cuenta el ahorro por caché.

**Mezcla de clientes.** 50 Básico, 35 Pro y 15 Negocio. Todos los cálculos suponen que cada negocio usa el 100 % de su
plan, así que son el techo del costo.

**Tipo de cambio.** Supuesto de 18.5 MXN por USD; hay que ajustarlo al día. Los precios de los proveedores no incluyen
IVA.

**Precios de Anthropic.** Página oficial, leída el 2026-11-30. En USD por millón de tokens:

| Modelo | Entrada | Salida |
|---|---|---|
| Haiku 5.5 (el predeterminado de la app) | 0.10 | 0.50 |
| Sonnet 5.5 | 2 | 10 |
| Opus 5.5 | 4 | 20 |

**Volumen total con todos los planes llenos.**
- 305 000 conversaciones al mes.
- 1.22 millones de respuestas de IA.
- 2.4 millones de mensajes guardados al mes.

### Ejemplo Chefman

| Origen de las conversaciones | Conversaciones al mes |
|---|---|
| Posventa: 1 000 pedidos, de los que escribe entre 30 % y 60 % | 300 a 600 |
| Preventa en Instagram y Messenger (supuesto: un volumen similar) | 300 a 600 |
| **Total** | **600 a 1 200** |

Chefman cabe en Pro, con margen para picos como Hot Sale y Buen Fin.

## 2. Infraestructura compartida para los 100 negocios (USD al mes)

| Servicio | Qué se contrata | Costo |
|---|---|---|
| Supabase Pro | Plan base | 25 |
| Supabase cómputo | Large: 8 GB y 2 vCPU dedicados, 110 menos 10 de crédito | 100 |
| Supabase PITR | Restaurar a cualquier punto de 7 días (datos de clientes que pagan) | 100 |
| Supabase pruebas | Proyecto separado para staging, Micro | 10 |
| Supabase disco | Unos 21 GB de mensajes; 8 GB incluidos y 0.125 por GB extra | 2 |
| Vercel Pro | 20 de cuota, 20 de crédito de uso y unos 20 de uso extra | 40 |
| Cloudflare Pro | Más reglas y bloqueo de bots (Free también funciona) | 25 |
| Resend Pro | 100 000 correos: avisos al equipo, acceso y alertas | 35 |
| Dominio | holaconversa.com | 1 |
| **Total** | | **338** |

**Cómo se estimó el uso de Vercel.** Unos 5.5 millones de invocaciones al mes: los mensajes que llegan más los avisos de
"entregado" y "leído" de Meta. Se calcularon unas 44 horas de CPU activa y unos 900 GB-hora de memoria. Casi todo lo
cubre el crédito incluido.

**Lo que no le cuesta a la plataforma:**
- **Meta.** Cada negocio conecta su propia cuenta de WhatsApp Business y le paga a Meta directamente.
  - Desde el 1 de octubre de 2026, Meta cobra cada respuesta de WhatsApp. Los primeros 1 000 mensajes de servicio por
    número al mes son gratis.
  - Las tarifas por país están en el tarifario de Meta; la de México todavía no está confirmada.
  - Ejemplo: un negocio Pro que atiende todo por WhatsApp manda unas 12 000 respuestas al mes, así que le paga a Meta
    unas 11 000.
  - Hay que avisarlo en /precios.
  - Las páginas de Meta que se revisaron no mencionan ningún cobro para Instagram ni Messenger.
- **Correo como canal.** Cada negocio usa su propia cuenta de Resend.
- **Telegram y GitHub.** Gratis.
- **Turnstile** (el CAPTCHA pendiente). Gratis.

**Reparto entre los planes:**
- Parte fija de 181 USD (Supabase base, PITR, staging, Cloudflare, dominio y Vercel base): igual para todos, 1.81 USD por
  negocio.
- Parte que crece con el uso, de 157 USD (cómputo, disco, uso de Vercel y Resend): por conversación, 0.000515 USD cada
  una.

## 3. Qué incluye cada plan

| | Básico | Pro | Negocio |
|---|---|---|---|
| Para quién | Tienda que empieza a recibir volumen | Marca como Chefman | Varias marcas o alto volumen |
| Conversaciones al mes | 1 000 (unas 4 000 respuestas) | 3 000 (unas 12 000) | 10 000 (unas 40 000) |
| Canales | 2 a elegir | Todos (WhatsApp, Instagram, Messenger, Telegram, correo) | Todos, más TikTok cuando exista |
| Miembros del equipo | 3 | 10 | 25 |
| Base de conocimiento | 50 documentos | 200 documentos | 1 000 documentos |
| Shopify (consulta de pedidos) | No | Incluido | Incluido |
| Guardar conversaciones | 90 días | 180 días | 365 días |
| Modelo de IA | Haiku 5.5 | Haiku 5.5 | Haiku 5.5, con modelos avanzados opcionales |
| Tu marca en el panel | No | Sí | Sí |
| Soporte | Correo | Correo, con respuesta en 1 día hábil | Prioritario |

## 4. Costo de cada plan sin ganancia (al 100 % de uso)

### Con Haiku 5.5, el modelo de hoy

| | Básico | Pro | Negocio |
|---|---|---|---|
| Infraestructura fija | 1.81 | 1.81 | 1.81 |
| Infraestructura por uso | 0.52 | 1.55 | 5.15 |
| IA a 0.0016 por conversación | 1.60 | 4.80 | 16.00 |
| **Total en USD** | **3.92** | **8.16** | **22.96** |
| **Total en MXN** | **73** | **151** | **425** |
| Con IVA de los proveedores (16 %), en MXN | 84 | 175 | 493 |
| Cobro mínimo con la comisión de Stripe, en MXN | 80 | 163 | 451 |

La última fila es lo que hay que cobrar para que, después de pagar a Stripe, quede exactamente el costo. La comisión se
calcula así:
- 3.6 % más 3 MXN por cobro con tarjeta, más 0.7 % por suscripción.
- A la comisión se le suma 16 % de IVA.
- En total, cerca de 5 % más 3.48 MXN por cobro.

Revisión de la suma con los 100 negocios: 50 × 3.92 + 35 × 8.16 + 15 × 22.96 = 826 USD. Es lo mismo que 338 de
infraestructura más 488 de IA.

### Si todas las conversaciones usaran Sonnet 5.5 (techo)

| | Básico | Pro | Negocio |
|---|---|---|---|
| IA a 0.032 por conversación | 32 | 96 | 320 |
| **Total en USD** | **34.33** | **99.36** | **326.96** |
| **Total en MXN** | **635** | **1 838** | **6 049** |

Sonnet cuesta unas 20 veces más que Haiku por conversación. Por eso el modelo debe quedar amarrado al plan en las fases
B y C.

### Costo de una conversación extra (por arriba del plan)

- Con Haiku: 0.0021 USD, unos 4 centavos de peso.
- Con Sonnet: 0.033 USD, unos 60 centavos.

### Chefman

Con 1 200 conversaciones al mes:
- Con Haiku: unos 4.35 USD al mes (80 MXN).
- Con Sonnet: unos 41 USD al mes (755 MXN).

## 5. Qué hay que arreglar antes de vender estos planes

1. **Los topes de IA de hoy son demasiado bajos.**
   - Pro tiene 3 M de tokens y Negocio 10 M (`PLAN_AI_CAPS` en `src/lib/data/rules.ts`).
   - Con 11 200 tokens por conversación, eso alcanza para unas 270 y 890 conversaciones.
   - Los planes de arriba necesitan unos 11 M (Básico), 34 M (Pro) y 112 M (Negocio).
   - Conviene medir el tope en conversaciones o en unidades ponderadas (fase B).
2. **La búsqueda en la base de conocimiento no aguanta el volumen.**
   - Con cada mensaje se cargan todos los fragmentos del negocio (`data.chunks.list` en `src/lib/engine/index.ts`) y se
     buscan en memoria.
   - Con 1 000 documentos y 40 000 respuestas al mes, eso son cientos de GB o más de tráfico de Supabase y respuestas
     lentas.
   - Hay que mover la búsqueda a Postgres (texto completo o pgvector), o guardar los fragmentos en caché, y poner un
     límite de documentos por plan.
3. **Los límites del plan no se aplican todavía.** Canales, miembros y documentos no tienen tope. Tampoco hay días de
   retención por plan: hoy `RETENTION_DAYS` es uno solo para todos y vale 90.
4. **El aviso de "pasar a una persona" no se envía por correo todavía.** Hoy se escribe en un archivo
   (`src/lib/channels/handoff.ts`). El costo de Resend de arriba ya supone que se enviará.
5. **Límites de uso de Anthropic.** 1.2 millones de llamadas al mes requieren un nivel de uso alto en la consola de
   Anthropic. Ese nivel sube con lo que se ha pagado y hay que revisarlo antes.
6. **Medir con datos reales.** Con un piloto de Chefman, la consola (fase A) va a mostrar los tokens reales por
   conversación. Con eso se ajusta la tabla 4.

## 6. Lo que no está en estos costos

- Tiempo de soporte y operación (el costo real más grande).
- Contador (CFDI) y abogado.
- Un segundo asiento de Vercel si entra otra persona a desarrollar (20 USD).
- Monitoreo de pago (opcional).
- Variación del tipo de cambio.
- ISR.

## Fuentes (2026-12-01)

- https://supabase.com/pricing
- https://vercel.com/pricing y https://vercel.com/docs/plans/pro-plan
- https://www.cloudflare.com/plans/
- https://resend.com/pricing
- https://stripe.com/mx/pricing
- https://platform.claude.com/docs/en/about-claude/pricing (leída el 2026-11-30)

## 7. Propuesta de planes, solo con Haiku 5.5

Todos los planes usan Haiku 5.5. Los planes se distinguen por volumen, canales, equipo y soporte, no por el modelo.

### Costo final por negocio (MXN al mes, al 100 % de uso)

| | Básico | Pro | Negocio |
|---|---|---|---|
| Infraestructura e IA | 73 | 151 | 425 |
| Con IVA de los proveedores | 84 | 175 | 493 |
| Con la comisión de Stripe | **92** | **188** | **522** |
| Soporte (supuesto, ver abajo) | 139 | 278 | 556 |
| **Costo final con soporte y Stripe** | **239** | **481** | **1 107** |

**Cómo se calculó el soporte:**
- Supuesto: una persona de soporte y arranque de tiempo completo, con costo total de 25 000 MXN al mes, para los 100
  negocios.
- Se reparte por esfuerzo: un negocio Pro pide el doble que uno Básico, y uno Negocio, el cuádruple.
- Si el soporte lo da el dueño, esa línea no es un gasto de dinero, pero sí de tiempo.

### Precio propuesto (MXN al mes, más IVA)

| | Básico | Pro | Negocio |
|---|---|---|---|
| **Precio** | **990** | **2 490** | **5 990** |
| Conversaciones al mes | 1 000 (unas 4 000 respuestas) | 3 000 (unas 12 000) | 10 000 (unas 40 000) |
| Canales | 2 a elegir | Todos | Todos, más TikTok cuando exista |
| Miembros del equipo | 3 | 10 | 25 |
| Documentos | 50 | 200 | 1 000 |
| Shopify | No | Sí | Sí |
| Tu marca en el panel | No | Sí | Sí |
| Guardar conversaciones | 90 días | 180 días | 365 días |
| Soporte | Correo | Correo en 1 día hábil y una sesión de arranque de 1 hora | El mismo día hábil y configuración asistida |
| Margen sobre el costo final | 76 % | 81 % | 82 % |

**Conversaciones extra:** paquete de 1 000 por 490 MXN más IVA. Cuestan unos 40 MXN.

**Referencias del mercado** (pago mensual; cada una incluye cosas distintas):

| Producto | Planes |
|---|---|
| Leadsales (México) | 2 363, 3 240 y 6 017 MXN, con créditos de IA limitados |
| respond.io | 99, 199 y 349 USD, con 1 000 contactos activos |
| Wati | 69, 149 y 349 USD; el agente de IA cuesta aparte, de 99 a 399 USD |

**Con 100 negocios (50 Básico, 35 Pro y 15 Negocio):**

| Concepto | MXN al mes |
|---|---|
| Ingreso, más IVA | 226 500 |
| Infraestructura e IA con IVA | unos 17 700 |
| Soporte | 25 000 |
| Stripe | unos 13 500 |
| **Antes de ISR, contador, abogado y el tiempo del dueño** | **unos 170 000** |
