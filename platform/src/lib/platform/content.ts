// Copy for the public pages (Spanish default + English). Honest copy only: no invented numbers, testimonials,
// customer logos or prices. Tokens, all driven by lib/platform/brand.ts:
//   {brand} = PLATFORM_BRAND.name, {entity} = legalEntityName, {contact} = privacyContactEmail, {address} = legalAddress.
// A legal field that is still null renders as a clearly marked owner-fillable field "[Completar: razón social]"
// (never a plausible-looking gap like "(razón social por definir)"), see fillParts / LegalDocView.
import type { Locale } from "../i18n-shared";
import { LEGAL_FIELD_LABEL, PLATFORM_BRAND, type LegalField } from "./brand";
import { availableChannels, channelChips, comingSoonChannels, listNames, type PublicChannel } from "./channels";
import { PLAN_PRICE_MXN, PLAN_UIA } from "../data/rules";
import type { TenantPlan } from "../data/types";

export interface LegalSection { h: string; p: string[] }
export interface LegalDoc { title: string; description: string; intro: string; sections: LegalSection[] }

const TOKENS: Record<string, LegalField> = { "{entity}": "legalEntityName", "{contact}": "privacyContactEmail", "{address}": "legalAddress" };
const TOKEN_RE = /(\{brand\}|\{entity\}|\{contact\}|\{address\})/;

export type LegalPart =
  | { kind: "text"; text: string }
  | { kind: "email"; email: string }
  | { kind: "missing"; field: LegalField; label: string };

/** "[Completar: razón social]" / "[Fill in: legal entity name]". */
export function missingMarker(field: LegalField, locale: Locale): string {
  return `[${locale === "en" ? "Fill in" : "Completar"}: ${LEGAL_FIELD_LABEL[field][locale]}]`;
}

/** Splits a template into renderable parts (text / mailto e-mail / missing owner-fillable field). */
export function fillParts(s: string, locale: Locale, b: { [K in LegalField]: string | null } = PLATFORM_BRAND): LegalPart[] {
  const out: LegalPart[] = [];
  for (const piece of s.split(TOKEN_RE)) {
    if (!piece) continue;
    if (piece === "{brand}") { out.push({ kind: "text", text: PLATFORM_BRAND.name }); continue; }
    const field = TOKENS[piece];
    if (!field) { out.push({ kind: "text", text: piece }); continue; }
    const v = b[field]?.trim();
    if (!v) out.push({ kind: "missing", field, label: missingMarker(field, locale) });
    else out.push(field === "privacyContactEmail" ? { kind: "email", email: v } : { kind: "text", text: v });
  }
  return out;
}

/** Plain-text version (metadata, tests). Missing fields become "[Completar: …]". */
export function fill(s: string, locale: Locale, b?: { [K in LegalField]: string | null }): string {
  return fillParts(s, locale, b).map((p) => (p.kind === "text" ? p.text : p.kind === "email" ? p.email : p.label)).join("");
}

export const completeNotice = {
  es: { title: "Completar antes de publicar", body: "Faltan datos del responsable. Complétalos en src/lib/platform/brand.ts antes de dar estas direcciones a Meta o publicarlas:" },
  en: { title: "Complete before publishing", body: "Some controller details are missing. Fill them in src/lib/platform/brand.ts before giving these URLs to Meta or publishing them:" },
} satisfies Record<Locale, { title: string; body: string }>;

export const deletionRequest = {
  es: { title: "Pedir la eliminación por correo", button: "Escribir para pedir la eliminación", subject: "Solicitud de eliminación de datos", missing: "El correo para recibir solicitudes todavía no está configurado." },
  en: { title: "Ask for deletion by e-mail", button: "Write to ask for deletion", subject: "Data deletion request", missing: "The e-mail for receiving requests is not configured yet." },
} satisfies Record<Locale, { title: string; button: string; subject: string; missing: string }>;

export const draftBanner = {
  es: { title: "Borrador: debe revisarlo un abogado antes de publicarse.", body: "Este texto es un punto de partida y todavía no es un documento legal vigente." },
  en: { title: "Draft: a lawyer must review it before it is published.", body: "This text is a starting point and is not yet a binding legal document." },
} satisfies Record<Locale, { title: string; body: string }>;

// ---------------- landing ----------------
// Proposal B (design/landing-2026/PROPUESTA-B.md): customer SUPPORT for small, mid-size and large companies.
// Channel availability always comes from lib/platform/channels.ts; the inbox and timeline examples only use channels
// a business can connect today (available or beta), never an announced one (a test checks it).
export type LandingState = "bot" | "team" | "done";
export interface LandingRow { name: string; ch: PublicChannel; time: string; text: string; state: LandingState; label: string; selected?: boolean }
export interface LandingPin { time: string; ch: PublicChannel; text: string; state: LandingState; label: string; at: number; high?: boolean }

const sentenceList = (chs: readonly PublicChannel[], locale: Locale) =>
  listNames(chs, locale).replace(/\bCorreo\b/, "correo").replace(/\bEmail\b/, "email");

function landingLead(locale: Locale): string {
  const live = sentenceList(availableChannels(), locale);
  const soon = comingSoonChannels();
  if (locale === "en") {
    return `${PLATFORM_BRAND.name} answers the usual questions on ${live}${soon.length ? ` (${sentenceList(soon, "en")} soon)` : ""}. Whatever needs a person reaches your team with the whole conversation, so no customer has to explain twice.`;
  }
  return `${PLATFORM_BRAND.name} resuelve las preguntas de siempre en ${live}${soon.length ? ` (y pronto en ${sentenceList(soon, "es")})` : ""}. Lo que necesita a una persona llega a tu equipo con toda la conversación, para que nadie tenga que volver a explicar.`;
}

export const landing = {
  es: {
    metaTitle: "Soporte al cliente que contesta a cualquier hora",
    metaDescription: "Conversa contesta las preguntas de siempre de tus clientes y pasa a tu equipo lo que necesita a una persona, con toda la conversación. Para empresas pequeñas, medianas y grandes.",
    nav: { how: "Cómo funciona", team: "Para tu equipo", sizes: "Empresas", trust: "Seguridad", pricing: "Precios" },
    kicker: "Soporte al cliente con IA y con tu equipo",
    titleBefore: "Tu soporte contesta, aunque sean las",
    time: "3:07 a.m.",
    lead: landingLead("es"),
    ctaPrimary: "Crear cuenta",
    ctaSales: "Hablar con ventas",
    ctaPlans: "Ver planes",
    ctaSecondary: "Entrar",
    channelsTitle: "Un solo lugar para",
    channels: channelChips("es"), // single source: lib/platform/channels.ts
    inbox: {
      label: "Ejemplo de la bandeja de soporte",
      example: "Ejemplo",
      title: "Bandeja de soporte",
      filters: ["Todas", "Para tu equipo · 2", "Resueltas"],
      rows: [
        { name: "Mariana R.", ch: "whatsapp", time: "01:14", text: "No me llega el código para entrar", state: "bot", label: "contestó el asistente" },
        { name: "Raúl C.", ch: "email", time: "07:02", text: "¿Me reenvían la factura del pedido 4821?", state: "bot", label: "contestó el asistente" },
        { name: "Lalo M.", ch: "whatsapp", time: "12:30", text: "Mi pedido llegó dañado", state: "team", label: "para tu equipo · Ana", selected: true },
        { name: "Jorge T.", ch: "messenger", time: "16:45", text: "¿Cómo cambio mi dirección?", state: "bot", label: "contestó el asistente" },
        { name: "Sofía L.", ch: "whatsapp", time: "22:48", text: "Quiero cancelar mi suscripción", state: "team", label: "para tu equipo" },
        { name: "Diana P.", ch: "instagram", time: "Ayer", text: "Gracias, ya quedó", state: "done", label: "resuelta" },
      ] satisfies LandingRow[],
      conv: {
        who: "Lalo M. · WhatsApp",
        since: "Cliente desde marzo · 3 conversaciones",
        assigned: "Asignada a Ana",
        assistant: "ASISTENTE",
        messages: [
          { from: "customer", text: "hola, mi pedido llegó con la tapa rota 😕", time: "12:30" },
          { from: "assistant", text: "Lamento mucho eso. ¿Me compartes tu número de pedido para revisarlo?", time: "12:30" },
          { from: "customer", text: "es el 4907", time: "12:31" },
        ],
        handoff: "↪ Pasada a tu equipo · motivo: producto dañado",
        noteLabel: "NOTA INTERNA · ANA",
        note: "Ya revisé el pedido 4907. Ofrecer reposición sin costo.",
        composer: "Escribe tu respuesta…",
        send: "Responder",
      },
    },
    day: {
      title: "Las preguntas no esperan a que abras.",
      sub: "Un día de soporte. Lo que el asistente puede resolver, lo resuelve. Lo demás espera a tu equipo, en orden y con contexto.",
      open: "tu horario de soporte · 9:00 a 19:00",
      pins: [
        { time: "01:14", ch: "whatsapp", text: "No me llega el código para entrar", state: "bot", label: "✓ contestó el asistente", at: 1.2 },
        { time: "07:02", ch: "email", text: "¿Me reenvían la factura del pedido 4821?", state: "bot", label: "✓ contestó el asistente", at: 7, high: true },
        { time: "12:30", ch: "instagram", text: "Mi pedido llegó dañado 😕", state: "team", label: "↪ lo tomó Ana", at: 12.5 },
        { time: "16:45", ch: "messenger", text: "¿Cómo cambio mi dirección de envío?", state: "bot", label: "✓ contestó el asistente", at: 16.75, high: true },
        { time: "22:48", ch: "whatsapp", text: "Quiero cancelar mi suscripción", state: "team", label: "↪ para tu equipo a las 9:00", at: 22.8 },
      ] satisfies LandingPin[],
    },
    flow: {
      title: "Del primer mensaje a resuelto, sin que el cliente repita nada.",
      steps: [
        { h: "Llega el mensaje", p: "Por cualquiera de tus canales. Todo cae en la misma bandeja." },
        { h: "El asistente contesta", p: "Con tus políticas, guías y preguntas frecuentes. Si no sabe algo, no lo inventa." },
        { h: "Pasa a tu equipo", p: "Quejas, cancelaciones, pagos o quien pida una persona. Llega con la conversación completa." },
        { h: "Tu equipo resuelve", p: "Responde desde la bandeja, deja notas internas y la marca como resuelta." },
      ],
    },
    sizes: {
      title: "Para el tamaño de tu operación.",
      sub: "Empieza con una persona contestando todo o con un equipo de soporte por turnos. Conversa crece contigo.",
      items: [
        { who: "EMPRESA PEQUEÑA", h: "Tú y el asistente", p: "El asistente contesta lo de siempre y te avisa cuando alguien te necesita.", items: ["Listo en una tarde", "Avisos en tu celular y tu computadora", "Simulador para probar antes de abrir"] },
        { who: "EMPRESA MEDIANA", h: "Un equipo, una bandeja", p: "Todo tu equipo atiende desde el mismo lugar, sin pisarse ni dejar mensajes olvidados.", items: ["Asignación de conversaciones", "Roles de administrador y agente", "Notas internas e historial del cliente"] },
        { who: "EMPRESA GRANDE", h: "Varias marcas, un control", p: "Cada marca o área con su asistente, su equipo y sus datos separados.", items: ["Cambia de marca con el mismo usuario", "Tu logo y tus colores en el panel", "Configuración asistida (con costo adicional)"] },
      ],
    },
    team: {
      title: "Hecho para el día a día de un equipo de soporte.",
      items: [
        { h: "Una bandeja para todo", p: "Todos tus canales en una sola lista, con filtros por estado." },
        { h: "Pasa a una persona a tiempo", p: "Cuando el cliente lo pide, cuando el tema es delicado o cuando el asistente no sabe la respuesta." },
        { h: "Asignación y estados", p: "Toma una conversación, asígnala, devuélvela al asistente o márcala como resuelta." },
        { h: "Notas internas", p: "Tu equipo se deja contexto entre turnos. El cliente nunca las ve." },
        { h: "Avisos al momento", p: "Cuando algo llega para tu equipo, se entera en el celular y en la computadora." },
        { h: "Métricas en tu tablero", p: "Las conversaciones del día y cuántas necesitaron a tu equipo." },
      ],
    },
    trust: {
      title: "Los datos de tus clientes, bien cuidados.",
      sub: "Lo que prometemos, por escrito.",
      items: [
        { h: "Datos separados", p: "Cada empresa ve solo sus conversaciones y sus clientes." },
        { h: "Retención", p: "Los mensajes viejos se borran solos pasado un tiempo." },
        { h: "Datos ocultos", p: "Los correos de tus clientes aparecen enmascarados en el panel." },
        { h: "Derecho de borrado", p: "Si un cliente lo pide, se eliminan sus datos." },
        { h: "Sin inventos", p: "El asistente solo usa tu información. Si no sabe algo, no lo inventa." },
      ],
    },
    finalTitle: "Dile hola a cada cliente, a la hora que escriba.",
    honest: "Estamos en una etapa temprana: todavía no publicamos precios ni cifras de clientes.",
    pricingLink: "Ver planes",
  },
  en: {
    metaTitle: "Customer support that answers at any hour",
    metaDescription: "Conversa answers your customers' usual questions and hands whatever needs a person to your team, with the whole conversation. For small, mid-size and large companies.",
    nav: { how: "How it works", team: "For your team", sizes: "Companies", trust: "Security", pricing: "Pricing" },
    kicker: "Customer support with AI and your team",
    titleBefore: "Your support answers, even at",
    time: "3:07 a.m.",
    lead: landingLead("en"),
    ctaPrimary: "Create account",
    ctaSales: "Talk to sales",
    ctaPlans: "See plans",
    ctaSecondary: "Sign in",
    channelsTitle: "One place for",
    channels: channelChips("en"),
    inbox: {
      label: "Example of the support inbox",
      example: "Example",
      title: "Support inbox",
      filters: ["All", "For your team · 2", "Resolved"],
      rows: [
        { name: "Mariana R.", ch: "whatsapp", time: "01:14", text: "My sign-in code never arrives", state: "bot", label: "answered by the assistant" },
        { name: "Raúl C.", ch: "email", time: "07:02", text: "Can you resend the invoice for order 4821?", state: "bot", label: "answered by the assistant" },
        { name: "Lalo M.", ch: "whatsapp", time: "12:30", text: "My order arrived damaged", state: "team", label: "for your team · Ana", selected: true },
        { name: "Jorge T.", ch: "messenger", time: "16:45", text: "How do I change my address?", state: "bot", label: "answered by the assistant" },
        { name: "Sofía L.", ch: "whatsapp", time: "22:48", text: "I want to cancel my subscription", state: "team", label: "for your team" },
        { name: "Diana P.", ch: "instagram", time: "Yesterday", text: "Thanks, all sorted", state: "done", label: "resolved" },
      ] satisfies LandingRow[],
      conv: {
        who: "Lalo M. · WhatsApp",
        since: "Customer since March · 3 conversations",
        assigned: "Assigned to Ana",
        assistant: "ASSISTANT",
        messages: [
          { from: "customer", text: "hi, my order arrived with a broken lid 😕", time: "12:30" },
          { from: "assistant", text: "I am sorry about that. Could you share your order number so I can check it?", time: "12:30" },
          { from: "customer", text: "it is 4907", time: "12:31" },
        ],
        handoff: "↪ Handed to your team · reason: damaged product",
        noteLabel: "INTERNAL NOTE · ANA",
        note: "Checked order 4907. Offer a free replacement.",
        composer: "Write your reply…",
        send: "Reply",
      },
    },
    day: {
      title: "Questions do not wait until you open.",
      sub: "A day of support. What the assistant can solve, it solves. The rest waits for your team, in order and with context.",
      open: "your support hours · 9:00 to 19:00",
      pins: [
        { time: "01:14", ch: "whatsapp", text: "My sign-in code never arrives", state: "bot", label: "✓ answered by the assistant", at: 1.2 },
        { time: "07:02", ch: "email", text: "Can you resend the invoice for order 4821?", state: "bot", label: "✓ answered by the assistant", at: 7, high: true },
        { time: "12:30", ch: "instagram", text: "My order arrived damaged 😕", state: "team", label: "↪ Ana took it", at: 12.5 },
        { time: "16:45", ch: "messenger", text: "How do I change my delivery address?", state: "bot", label: "✓ answered by the assistant", at: 16.75, high: true },
        { time: "22:48", ch: "whatsapp", text: "I want to cancel my subscription", state: "team", label: "↪ for your team at 9:00", at: 22.8 },
      ] satisfies LandingPin[],
    },
    flow: {
      title: "From the first message to resolved, without the customer repeating anything.",
      steps: [
        { h: "A message arrives", p: "On any of your channels. Everything lands in the same inbox." },
        { h: "The assistant answers", p: "From your policies, guides and FAQ. If it does not know, it does not make it up." },
        { h: "It reaches your team", p: "Complaints, cancellations, payments or anyone asking for a person. With the whole conversation." },
        { h: "Your team resolves it", p: "Reply from the inbox, leave internal notes and mark it as resolved." },
      ],
    },
    sizes: {
      title: "For the size of your operation.",
      sub: "Start with one person answering everything or with a support team working in shifts. Conversa grows with you.",
      items: [
        { who: "SMALL COMPANY", h: "You and the assistant", p: "The assistant answers the usual questions and tells you when someone needs you.", items: ["Ready in an afternoon", "Notices on your phone and computer", "A simulator to try it before going live"] },
        { who: "MID-SIZE COMPANY", h: "One team, one inbox", p: "Your whole team works from the same place, without stepping on each other or forgetting messages.", items: ["Conversation assignment", "Admin and agent roles", "Internal notes and customer history"] },
        { who: "LARGE COMPANY", h: "Several brands, one control", p: "Each brand or area with its own assistant, team and separate data.", items: ["Switch brands with the same user", "Your logo and colours in the panel", "Assisted setup (extra cost)"] },
      ],
    },
    team: {
      title: "Built for the day-to-day of a support team.",
      items: [
        { h: "One inbox for everything", p: "All your channels in one list, with filters by status." },
        { h: "A person, right on time", p: "When the customer asks, when the topic is sensitive or when the assistant does not know the answer." },
        { h: "Assignment and statuses", p: "Take a conversation, assign it, return it to the assistant or mark it as resolved." },
        { h: "Internal notes", p: "Your team leaves context between shifts. The customer never sees them." },
        { h: "Instant notices", p: "When something arrives for your team, they know on their phone and computer." },
        { h: "Metrics on your dashboard", p: "Today's conversations and how many needed your team." },
      ],
    },
    trust: {
      title: "Your customers' data, well looked after.",
      sub: "What we promise, in writing.",
      items: [
        { h: "Separate data", p: "Each company only sees its own conversations and customers." },
        { h: "Retention", p: "Old messages are deleted automatically after a while." },
        { h: "Masked data", p: "Your customers' e-mails are masked in the panel." },
        { h: "Right to erasure", p: "If a customer asks, their data is deleted." },
        { h: "No making things up", p: "The assistant only uses your information. If it does not know, it does not make it up." },
      ],
    },
    finalTitle: "Say hello to every customer, whenever they write.",
    honest: "We are at an early stage: we do not publish prices or customer figures yet.",
    pricingLink: "See plans",
  },
} satisfies Record<Locale, unknown>;

// ---------------- pricing ----------------
// Single plan source for /precios and "Plan y uso". Prices are monthly in MXN before IVA. 1 UIA (unidad de IA) = 1
// answer from the AI assistant (Haiku). Gratis has no AI: it answers with an options menu the business builds.
export type PlanId = TenantPlan;
export type PricingPlan = { id: PlanId; name: string; for: string; price: number; uia: number | null; volume: string; items: string[]; missing: string[]; cta: string };

export const pricing = {
  es: {
    metaTitle: "Precios",
    metaDescription: "Planes Gratis, Básico, Pro y Negocio. Empieza gratis con un menú de opciones y suma un asistente con IA cuando lo necesites.",
    title: "Planes y precios",
    lead: "Empieza gratis con un menú de opciones para tus clientes. Cuando quieras que la IA conteste por ti con la información de tu negocio, pasa a Básico, Pro o Negocio. Pagas cada mes y cancelas cuando quieras.",
    salesCta: "Contactar con un agente de ventas",
    cta: "Crear cuenta",
    subscribeCta: "Crear cuenta y suscribirme",
    leadBilling: "Empieza gratis. Los planes con IA se pagan cada mes desde tu cuenta.",
    recommended: "Recomendado",
    perMonth: "MXN al mes",
    plusTax: "+ IVA",
    freePrice: "$0",
    freeTax: "Sin tarjeta",
    uiaUnit: "UIA al mes",
    noAi: "Sin IA",
    plans: [
      { id: "free", name: "Gratis", for: "Para empezar a atender sin costo.", price: 0, uia: null, volume: "Menú de opciones que tú armas · hasta 500 conversaciones al mes", cta: "Empezar gratis",
        items: ["1 canal", "2 personas del equipo", "Menú de opciones con tus respuestas", "Pasa a tu equipo lo que necesita a una persona", "Conversaciones guardadas 30 días"],
        missing: ["Asistente con IA", "Consulta de pedidos en Shopify"] },
      { id: "basic", name: "Básico", for: "Para una tienda que empieza a crecer.", price: PLAN_PRICE_MXN.basic, uia: PLAN_UIA.basic, volume: "unas 1,000 conversaciones", cta: "Empezar con Básico",
        items: ["Asistente con IA que contesta con tu información", "2 canales a elegir", "3 personas del equipo", "Hasta 50 documentos para el asistente", "Conversaciones guardadas 90 días", "Soporte por correo"],
        missing: ["Consulta de pedidos en Shopify", "Tu marca en el panel"] },
      { id: "pro", name: "Pro", for: "Para una marca con equipo de atención.", price: PLAN_PRICE_MXN.pro, uia: PLAN_UIA.pro, volume: "unas 3,000 conversaciones", cta: "Empezar con Pro",
        items: ["Todos los canales: WhatsApp, Instagram, Messenger, Telegram y correo", "10 personas del equipo", "Hasta 200 documentos para el asistente", "Consulta de pedidos en Shopify", "Tu marca en el panel", "Conversaciones guardadas 180 días", "Respuesta de soporte en 1 día hábil y una sesión de arranque"],
        missing: [] },
      { id: "business", name: "Negocio", for: "Para alto volumen o varias marcas.", price: PLAN_PRICE_MXN.business, uia: PLAN_UIA.business, volume: "unas 10,000 conversaciones", cta: "Empezar con Negocio",
        items: ["Todo lo de Pro", "TikTok cuando esté disponible", "25 personas del equipo", "Hasta 1,000 documentos para el asistente", "Conversaciones guardadas 365 días", "Soporte prioritario el mismo día hábil", "Te ayudamos a configurar el asistente"],
        missing: [] },
    ] satisfies PricingPlan[],
    uiaTitle: "¿Qué es una UIA?",
    uiaBody: "Una UIA (unidad de IA) es una respuesta del asistente. Una conversación con un cliente usa unas 4 UIA en promedio. Si se te acaban en el mes, las conversaciones pasan a tu equipo hasta que agregues un paquete o empiece el mes siguiente.",
    packTitle: "¿Necesitas más UIA?",
    packChip: "4,000 UIA · $490 + IVA",
    packBody: "Agrega paquetes de 4,000 UIA desde Plan y uso cuando los necesites, por ejemplo en Hot Sale o Buen Fin. También puedes cambiar de plan cuando quieras.",
    whatsappNote: "WhatsApp: conectas tu propia cuenta de WhatsApp Business y Meta te cobra a ti directamente. Cada número tiene 1,000 respuestas gratis al mes y después Meta cobra cada respuesta según su tarifa para México. Instagram, Messenger y Telegram no tienen ese cargo.",
    note: "¿No quieres hacer la parte técnica? Ofrecemos configuración asistida (WhatsApp, Instagram, Messenger, correo, Telegram, Shopify y tu contexto) como soporte con costo adicional.",
  },
  en: {
    metaTitle: "Pricing",
    metaDescription: "Free, Basic, Pro and Business plans. Start free with an options menu and add an AI assistant when you need it.",
    title: "Plans and pricing",
    lead: "Start free with an options menu for your customers. When you want AI to answer for you with your business information, move to Basic, Pro or Business. You pay monthly and can cancel anytime.",
    salesCta: "Contact a sales agent",
    cta: "Create account",
    subscribeCta: "Create account and subscribe",
    leadBilling: "Start free. Plans with AI are paid monthly from your account.",
    recommended: "Recommended",
    perMonth: "MXN per month",
    plusTax: "+ VAT",
    freePrice: "$0",
    freeTax: "No card needed",
    uiaUnit: "AI units per month",
    noAi: "No AI",
    plans: [
      { id: "free", name: "Free", for: "To start serving customers at no cost.", price: 0, uia: null, volume: "An options menu you build · up to 500 conversations per month", cta: "Start free",
        items: ["1 channel", "2 team members", "Options menu with your answers", "Hands whatever needs a person to your team", "Conversations kept for 30 days"],
        missing: ["AI assistant", "Shopify order lookup"] },
      { id: "basic", name: "Basic", for: "For a store that is starting to grow.", price: PLAN_PRICE_MXN.basic, uia: PLAN_UIA.basic, volume: "about 1,000 conversations", cta: "Start with Basic",
        items: ["AI assistant that answers with your information", "2 channels of your choice", "3 team members", "Up to 50 documents for the assistant", "Conversations kept for 90 days", "E-mail support"],
        missing: ["Shopify order lookup", "Your brand in the panel"] },
      { id: "pro", name: "Pro", for: "For a brand with a support team.", price: PLAN_PRICE_MXN.pro, uia: PLAN_UIA.pro, volume: "about 3,000 conversations", cta: "Start with Pro",
        items: ["Every channel: WhatsApp, Instagram, Messenger, Telegram and e-mail", "10 team members", "Up to 200 documents for the assistant", "Shopify order lookup", "Your brand in the panel", "Conversations kept for 180 days", "Support reply within 1 business day and a kickoff session"],
        missing: [] },
      { id: "business", name: "Business", for: "For high volume or several brands.", price: PLAN_PRICE_MXN.business, uia: PLAN_UIA.business, volume: "about 10,000 conversations", cta: "Start with Business",
        items: ["Everything in Pro", "TikTok when available", "25 team members", "Up to 1,000 documents for the assistant", "Conversations kept for 365 days", "Priority support the same business day", "We help you set up the assistant"],
        missing: [] },
    ] satisfies PricingPlan[],
    uiaTitle: "What is an AI unit?",
    uiaBody: "An AI unit (UIA) is one answer from the assistant. A conversation with a customer uses about 4 units on average. If you run out in a month, conversations go to your team until you add a pack or the next month starts.",
    packTitle: "Need more AI units?",
    packChip: "4,000 units · $490 + VAT",
    packBody: "Add packs of 4,000 units from Plan & usage whenever you need them, for example during big sale seasons. You can also change plans anytime.",
    whatsappNote: "WhatsApp: you connect your own WhatsApp Business account and Meta bills you directly. Each number gets 1,000 free replies per month; after that Meta charges each reply at its rate for Mexico. Instagram, Messenger and Telegram have no such charge.",
    note: "Rather skip the technical part? We offer assisted setup (WhatsApp, Instagram, Messenger, e-mail, Telegram, Shopify and your context) as support for an additional fee.",
  },
} satisfies Record<Locale, unknown>;

// ---------------- contact sales (/contacto) ----------------
export const contactSales = {
  es: {
    metaTitle: "Hablar con ventas",
    metaDescription: "Cuéntanos de tu operación de soporte y un agente de ventas te contacta con una propuesta.",
    title: "Hablar con un agente de ventas",
    lead: "Cuéntanos de tu negocio y de cómo atiendes hoy a tus clientes. Te contactamos para armar tu plan.",
    name: "Tu nombre", company: "Empresa", email: "Correo", phone: "Teléfono (opcional)",
    size: "Tamaño de la empresa", sizes: { "": "Elige una opción", small: "Pequeña (1 a 10 personas)", mid: "Mediana (11 a 100)", large: "Grande (más de 100)" },
    plan: "Plan que te interesa", plans: { "": "Todavía no sé", free: "Gratis", pro: "Pro", business: "Negocio" },
    message: "¿Qué necesitas?", messageHint: "Por ejemplo: canales, cuántos mensajes recibes al día y cuántas personas atienden.",
    consent: "Acepto que usen estos datos para contactarme, como explica el",
    privacy: "aviso de privacidad",
    submit: "Enviar solicitud", sending: "Enviando…",
    done: "¡Gracias! Recibimos tu solicitud. Un agente de ventas te escribirá pronto.",
    errInvalid: "Revisa los datos: tu nombre y un correo válido son obligatorios.",
    errConsent: "Para enviarlo, acepta el uso de tus datos para contactarte.",
    errRate: "Recibimos varias solicitudes desde tu conexión. Intenta de nuevo en una hora.",
    errUnknown: "No pudimos enviar tu solicitud. Intenta de nuevo en unos minutos.",
  },
  en: {
    metaTitle: "Talk to sales",
    metaDescription: "Tell us about your support operation and a sales agent will contact you with a proposal.",
    title: "Talk to a sales agent",
    lead: "Tell us about your business and how you serve your customers today. We will contact you to build your plan.",
    name: "Your name", company: "Company", email: "E-mail", phone: "Phone (optional)",
    size: "Company size", sizes: { "": "Choose an option", small: "Small (1 to 10 people)", mid: "Mid-size (11 to 100)", large: "Large (over 100)" },
    plan: "Plan you are interested in", plans: { "": "Not sure yet", free: "Free", pro: "Pro", business: "Business" },
    message: "What do you need?", messageHint: "For example: channels, how many messages you get per day and how many people answer them.",
    consent: "I agree that this data is used to contact me, as explained in the",
    privacy: "privacy notice",
    submit: "Send request", sending: "Sending…",
    done: "Thank you! We received your request. A sales agent will write to you soon.",
    errInvalid: "Check the details: your name and a valid e-mail are required.",
    errConsent: "To send it, agree to the use of your data to contact you.",
    errRate: "We received several requests from your connection. Try again in an hour.",
    errUnknown: "We could not send your request. Try again in a few minutes.",
  },
} satisfies Record<Locale, unknown>;

// ---------------- privacy notice (DRAFT) ----------------
// Aviso de privacidad integral under the LFPDPPP published in the DOF on 2025-03-20 (authority: Secretaría
// Anticorrupción y Buen Gobierno, which replaced the INAI). Retention numbers come from lib/plans/limits.ts.
export const privacy: Record<Locale, LegalDoc> = {
  es: {
    title: "Aviso de privacidad",
    description: "Aviso de privacidad integral de {brand} (México, LFPDPPP).",
    intro: "Este aviso explica qué datos personales trata {brand}, para qué, con quién se comparten y cómo ejercer tus derechos, conforme a la Ley Federal de Protección de Datos Personales en Posesión de los Particulares (LFPDPPP) publicada en el Diario Oficial de la Federación el 20 de marzo de 2025 y la normativa que de ella derive.",
    sections: [
      { h: "1. Responsable", p: ["{entity} es responsable de los datos de las cuentas de la plataforma (los negocios y las personas de sus equipos) y de quienes nos contactan. Domicilio: {address}. Contacto de privacidad: {contact}."] },
      { h: "2. Dos tipos de datos y dos papeles", p: [
        "Datos de cuenta: los de las personas que usan el panel de {brand} y de quienes nos escriben. Aquí {brand} es el responsable y aplica todo este aviso.",
        "Datos de los clientes finales de cada negocio (las personas que escriben al negocio por sus canales). Aquí el responsable es cada negocio y {brand} actúa como encargado: trata esos datos solo para prestar el servicio al negocio y conforme a sus instrucciones, según el Acuerdo de tratamiento de datos. Si eres cliente de un negocio, el aviso de privacidad que te aplica es el del negocio; este aviso te explica qué hacemos nosotros por cuenta suya.",
      ] },
      { h: "3. Datos que tratamos", p: [
        "De identificación y contacto: nombre, correo, teléfono (si lo das) y nombre del negocio. Si entras con Google, recibimos de Google tu nombre, tu correo y un identificador de tu cuenta; nunca tu contraseña de Google.",
        "De la cuenta: contraseña (guardada solo como hash), rol, negocio al que perteneces, preferencias e idioma, y registros de actividad del panel sin el texto de los mensajes.",
        "Fiscales y de pago: datos para facturar (RFC, razón social, régimen fiscal, código postal, uso del CFDI y correo) y los identificadores de tus suscripciones y pagos en Mercado Pago, con el plan, el monto y su estado. Nunca vemos ni guardamos los datos de tu tarjeta.",
        "Del formulario de contacto con ventas: nombre, empresa, correo, teléfono, plan de interés y mensaje.",
        "Técnicos: los que generan los servidores al usar el sitio (dirección IP, navegador, fecha y hora) en los registros de nuestros proveedores de alojamiento, y huellas no reversibles para limitar intentos de acceso.",
        "Datos sensibles: no te pedimos datos sensibles. Los mensajes de los clientes finales pueden traerlos sin que los pidamos; los tratamos solo como encargado del negocio, con las medidas de este aviso.",
      ] },
      { h: "4. Finalidades", p: [
        "Primarias (necesarias para la relación contigo): crear, proteger y administrar tu cuenta; prestar el servicio (contestar a los clientes del negocio con su información, pasar conversaciones a una persona, mostrar la bandeja y los avisos); medir el uso de UIA y aplicar los límites de tu plan; cobrar, facturar y atender aclaraciones de pago; dar soporte y avisarte de cambios del servicio, de estos documentos o de incidentes; prevenir fraude y abusos; y cumplir obligaciones legales y requerimientos de autoridad. Si llenas el formulario de ventas, usamos tus datos solo para responderte y preparar una propuesta.",
        "Secundarias: hoy no hay. Si algún día queremos usar tus datos para otra finalidad (por ejemplo, enviarte novedades), te pediremos tu consentimiento antes y podrás negarte en cualquier momento escribiendo a {contact}, sin que eso afecte el servicio.",
      ] },
      { h: "5. Encargados (proveedores) y transferencias", p: [
        "Para operar usamos proveedores que tratan datos por cuenta nuestra y bajo contrato: Supabase (base de datos, autenticación y archivos), Vercel (alojamiento de la aplicación), Anthropic (modelo de IA que redacta respuestas; le enviamos los mensajes necesarios para generar cada respuesta y, conforme a sus condiciones comerciales vigentes, no los usa para entrenar sus modelos), Google (inicio de sesión con Google, si lo eliges), Mercado Pago (cobro de las suscripciones y de los paquetes de UIA: le enviamos el correo de la persona dueña, el plan y el monto, y al pagar recibe y guarda los datos de tu tarjeta o de tu cuenta de Mercado Pago; nosotros nunca vemos ni guardamos los datos de la tarjeta), Telegram y Meta (WhatsApp, Instagram y Messenger) como canales por los que llegan y salen los mensajes, Shopify cuando un negocio conecta su tienda para consultar pedidos (solo lectura), y Resend cuando un negocio conecta su correo de atención (con la cuenta de Resend del propio negocio). Si un negocio configura otro proveedor de IA, los mensajes de ese negocio se envían a ese proveedor.",
        "Algunos de estos proveedores guardan o procesan datos fuera de México, principalmente en Estados Unidos. Les exigimos medidas de seguridad y confidencialidad equivalentes a las de este aviso.",
        "Transferencias: no vendemos, rentamos ni compartimos tus datos para publicidad. Solo los transferimos sin tu consentimiento en los casos que la LFPDPPP permite, por ejemplo cuando lo ordena una autoridad competente, cuando es necesario para reconocer, ejercer o defender un derecho en un proceso, o a sociedades del mismo grupo o a quien adquiera el negocio de {brand}, que deberán respetar este aviso.",
      ] },
      { h: "6. Conservación", p: [
        "Conversaciones y mensajes de los clientes finales: se borran automáticamente según el plan del negocio: Gratis 30 días, Básico 90 días, Pro 180 días y Negocio 365 días desde el último mensaje. Las conversaciones escaladas por seguridad o motivos legales se conservan mientras sea necesario, pero el texto de sus mensajes se enmascara después de 365 días.",
        "Los avisos de traspaso a una persona se borran a los 30 días. Los registros de seguridad (intentos de inicio de sesión, límites) se borran a las 24 horas. Los correos de los clientes se guardan enmascarados en los mensajes.",
        "Los datos de cuenta se conservan mientras la cuenta exista y se eliminan cuando el negocio cierra su cuenta, salvo lo que la ley obligue a guardar.",
        "Las solicitudes del formulario de contacto con ventas se borran automáticamente a los 12 meses, o antes si lo pides.",
        "Datos fiscales para facturar: son opcionales, los capturas tú en «Plan y uso» y los usamos solo para emitir tus facturas. Puedes borrarlos cuando quieras y se borran con tu negocio; las disposiciones fiscales nos obligan a conservar las facturas ya emitidas y su información por el plazo legal (en general, cinco años). Guardamos los identificadores de tus suscripciones y pagos de Mercado Pago, con el plan, el monto y su estado (sin datos de la tarjeta), mientras exista tu negocio y después por el plazo que exijan las leyes fiscales.",
      ] },
      { h: "7. Tus derechos ARCO, revocación y limitación", p: [
        "Tienes derecho a acceder a tus datos, rectificarlos, cancelarlos u oponerte a su tratamiento (derechos ARCO), a revocar tu consentimiento y a limitar el uso o divulgación de tus datos. Para hacerlo, escribe a {contact} con: tu nombre y un correo para responderte; un documento que acredite tu identidad o, si actúas por otra persona, la de tu representante y el documento que lo faculte; una descripción clara de los datos y del derecho que quieres ejercer; y cualquier dato que nos ayude a localizarlos.",
        "Te responderemos en un plazo máximo de 20 días hábiles y, si tu solicitud procede, la haremos efectiva dentro de los 15 días hábiles siguientes, salvo los plazos distintos que fije la ley. La respuesta es gratuita; solo podrían cobrarse los costos de envío o de reproducción que la ley permite.",
        "Si eres cliente final de un negocio, dirige tu solicitud al negocio, que es el responsable; si nos escribes a nosotros, la canalizaremos al negocio y le ayudaremos a atenderla. Para borrar los datos de una conversación, consulta la página «Eliminar mis datos».",
        "Si consideras que tu derecho a la protección de datos fue vulnerado, puedes acudir ante la Secretaría Anticorrupción y Buen Gobierno, autoridad encargada de vigilar el cumplimiento de la LFPDPPP.",
      ] },
      { h: "8. Cookies y tecnologías similares", p: [
        "Solo usamos cookies necesarias para que el sitio funcione: la sesión iniciada, el negocio activo, el idioma y una cookie temporal para volver a la página correcta después de iniciar sesión. No usamos cookies de publicidad ni de analítica ni web beacons. Si eso cambia, te lo diremos y pediremos tu consentimiento antes. Puedes borrar las cookies desde tu navegador; sin ellas no podrás iniciar sesión.",
      ] },
      { h: "9. Seguridad", p: [
        "Aplicamos medidas administrativas, técnicas y físicas para proteger tus datos: las credenciales de las integraciones se guardan cifradas, las contraseñas solo como hash, el acceso está separado por negocio y por rol, las conexiones van cifradas y los registros no guardan el texto de los mensajes ni datos de contacto. Si ocurre una vulneración de seguridad que afecte de forma significativa tus derechos, te avisaremos sin demora para que puedas tomar medidas.",
      ] },
      { h: "10. Menores de edad", p: ["El servicio es para negocios y personas mayores de 18 años. No recabamos a sabiendas datos de menores en las cuentas de la plataforma."] },
      { h: "11. Cambios a este aviso", p: ["Publicaremos cualquier cambio en esta página con su fecha y, si el cambio es importante, te avisaremos por correo o en el panel. Versión: borrador sin fecha de vigencia."] },
    ],
  },
  en: {
    title: "Privacy notice",
    description: "Comprehensive privacy notice for {brand} (Mexico, LFPDPPP).",
    intro: "This notice explains which personal data {brand} processes, why, who it is shared with and how to exercise your rights, under Mexico's Federal Law on the Protection of Personal Data Held by Private Parties (LFPDPPP) published in the Official Gazette on 20 March 2025 and the rules issued under it. The Spanish version prevails.",
    sections: [
      { h: "1. Controller", p: ["{entity} is the controller of the platform's account data (businesses and the people on their teams) and of people who contact us. Address: {address}. Privacy contact: {contact}."] },
      { h: "2. Two kinds of data and two roles", p: [
        "Account data: that of the people who use the {brand} panel and of people who write to us. Here {brand} is the controller and this whole notice applies.",
        "Data of each business's end customers (people who write to the business on its channels). Here each business is the controller and {brand} acts as processor: it handles that data only to provide the service to the business and following its instructions, under the Data processing agreement. If you are a customer of a business, the privacy notice that applies to you is the business's; this notice explains what we do on its behalf.",
      ] },
      { h: "3. Data we process", p: [
        "Identification and contact: name, e-mail, phone (if you give it) and business name. If you sign in with Google, Google sends us your name, e-mail and an account identifier; never your Google password.",
        "Account: password (stored only as a hash), role, the business you belong to, preferences and language, and panel activity logs without message text.",
        "Tax and payment: invoicing details (RFC, legal name, tax regime, postal code, CFDI use and e-mail) and the identifiers of your Mercado Pago subscriptions and payments, with the plan, amount and status. We never see or store your card details.",
        "Contact-sales form: name, company, e-mail, phone, plan of interest and message.",
        "Technical: what servers generate when you use the site (IP address, browser, date and time) in our hosting providers' logs, and non-reversible fingerprints to limit sign-in attempts.",
        "Sensitive data: we do not ask for sensitive data. End customers' messages may contain it without us asking; we handle it only as the business's processor, with the measures in this notice.",
      ] },
      { h: "4. Purposes", p: [
        "Primary (needed for our relationship with you): create, protect and manage your account; provide the service (answer the business's customers with its information, hand conversations to a person, show the inbox and notices); measure AI unit usage and apply your plan's limits; charge, invoice and handle payment queries; give support and tell you about changes to the service, these documents or incidents; prevent fraud and abuse; and meet legal obligations and authority requests. If you fill in the sales form, we use your data only to answer you and prepare a proposal.",
        "Secondary: none today. If we ever want to use your data for another purpose (for example, sending you news), we will ask for your consent first and you can refuse at any time by writing to {contact}, without affecting the service.",
      ] },
      { h: "5. Processors (providers) and transfers", p: [
        "To operate we use providers that process data on our behalf and under contract: Supabase (database, authentication and files), Vercel (application hosting), Anthropic (AI model that drafts replies; we send it the messages needed to generate each reply and, under its current commercial terms, it does not use them to train its models), Google (Sign in with Google, if you choose it), Mercado Pago (billing of subscriptions and AI unit packs: we send it the owner's e-mail, the plan and the amount, and when you pay it receives and stores your card or Mercado Pago account details; we never see or store the card details), Telegram and Meta (WhatsApp, Instagram and Messenger) as the channels messages arrive and leave through, Shopify when a business connects its store to look up orders (read-only), and Resend when a business connects its support e-mail (with the business's own Resend account). If a business configures another AI provider, that business's messages are sent to that provider.",
        "Some of these providers store or process data outside Mexico, mainly in the United States. We require security and confidentiality measures equivalent to this notice.",
        "Transfers: we do not sell, rent or share your data for advertising. We only transfer it without your consent where the LFPDPPP allows it, for example when a competent authority orders it, when needed to establish, exercise or defend a right in a proceeding, or to companies of the same group or to whoever acquires the {brand} business, who must respect this notice.",
      ] },
      { h: "6. Retention", p: [
        "End customers' conversations and messages are deleted automatically according to the business's plan: Free 30 days, Basic 90 days, Pro 180 days and Business 365 days after the last message. Conversations escalated for safety or legal reasons are kept while needed, but their message text is masked after 365 days.",
        "Handoff notices are deleted after 30 days. Security records (sign-in attempts, limits) are deleted after 24 hours. Customer e-mails are stored masked in messages.",
        "Account data is kept while the account exists and deleted when the business closes its account, except what the law requires us to keep.",
        "Requests sent through the contact-sales form are deleted automatically after 12 months, or sooner if you ask.",
        "Tax details for invoicing: optional, entered by you in \"Plan and usage\" and used only to issue your invoices. You can delete them at any time and they are deleted with your business; tax rules require us to keep issued invoices and their information for the legal period (generally five years). We keep the identifiers of your Mercado Pago subscriptions and payments, with the plan, amount and status (no card details), while your business exists and afterwards for the period tax laws require.",
      ] },
      { h: "7. Your ARCO rights, withdrawal and limitation", p: [
        "You have the right to access, rectify and cancel your data or object to its processing (ARCO rights), to withdraw your consent and to limit the use or disclosure of your data. To do so, write to {contact} with: your name and an e-mail to reply to; a document proving your identity or, if you act for someone else, your representative's and the document authorising them; a clear description of the data and the right you want to exercise; and anything that helps us find it.",
        "We will reply within 20 business days at most and, if your request is granted, carry it out within the following 15 business days, unless the law sets different deadlines. It is free; only the shipping or copying costs the law allows could be charged.",
        "If you are a business's end customer, address your request to the business, which is the controller; if you write to us, we will pass it to the business and help it respond. To delete the data of a conversation, see the “Delete my data” page.",
        "If you believe your data protection rights were violated, you can go to the Secretaría Anticorrupción y Buen Gobierno, the authority that oversees the LFPDPPP.",
      ] },
      { h: "8. Cookies and similar technologies", p: [
        "We only use cookies needed for the site to work: the signed-in session, the active business, the language and a temporary cookie to return to the right page after signing in. We do not use advertising or analytics cookies or web beacons. If that changes, we will tell you and ask for your consent first. You can delete cookies in your browser; without them you cannot sign in.",
      ] },
      { h: "9. Security", p: [
        "We apply administrative, technical and physical measures to protect your data: integration credentials are stored encrypted, passwords only as a hash, access is separated per business and per role, connections are encrypted and logs do not store message text or contact details. If a security breach significantly affects your rights, we will tell you without delay so you can take action.",
      ] },
      { h: "10. Minors", p: ["The service is for businesses and people over 18. We do not knowingly collect minors' data in platform accounts."] },
      { h: "11. Changes to this notice", p: ["We will publish any change on this page with its date and, if the change is important, tell you by e-mail or in the panel. Version: draft with no effective date."] },
    ],
  },
};

// ---------------- terms (DRAFT) ----------------
// B2B terms under Mexican law (Código de Comercio on electronic contracting, Código Civil Federal). Liability limits
// never cover fraud (dolo) or gross negligence, which Mexican law does not allow to waive.
export const terms: Record<Locale, LegalDoc> = {
  es: {
    title: "Términos y condiciones",
    description: "Términos y condiciones de uso de {brand}.",
    intro: "Estos términos son un contrato entre {entity} («{brand}», «nosotros») y el negocio que crea una cuenta («el Cliente»), y regulan el uso de {brand} por el Cliente y por las personas de su equipo. Al crear una cuenta, marcar la casilla de aceptación o usar el servicio, quien lo hace declara tener facultades para obligar al Cliente y el Cliente acepta estos términos, el Aviso de privacidad y el Acuerdo de tratamiento de datos, que forman parte de ellos. El consentimiento por medios electrónicos tiene plena validez conforme al Código de Comercio y al Código Civil Federal.",
    sections: [
      { h: "1. El servicio", p: [
        "{brand} es un servicio en línea que contesta a los clientes del Cliente en canales de mensajería y por correo (hoy Telegram, WhatsApp, Instagram, Messenger y correo; TikTok más adelante) con la información que el Cliente le da, y un panel para que su equipo atienda las conversaciones.",
        "El servicio está dirigido a negocios y profesionistas para su actividad comercial. Si la ley te considera consumidor, conservas los derechos irrenunciables que te da la Ley Federal de Protección al Consumidor.",
      ] },
      { h: "2. Cuentas", p: ["Debes ser mayor de 18 años, dar datos verdaderos, cuidar tus contraseñas y avisarnos de inmediato de cualquier acceso no autorizado. El Cliente responde por lo que se haga con las cuentas de su equipo; su dueño decide quién entra y con qué rol."] },
      { h: "3. Responsabilidades del Cliente", p: [
        "El Cliente es el único responsable de la información que carga, de las respuestas que configura y que su equipo envía, de la licitud de su negocio y de cumplir las leyes que le aplican frente a sus clientes (protección de datos, consumidor, publicidad, comercio electrónico), incluido darles su propio aviso de privacidad y contar con la base legal para que tratemos sus datos por su cuenta.",
        "El Cliente debe cumplir las políticas de cada canal y servicio que conecte (por ejemplo, las de Meta, WhatsApp Business, Telegram, Shopify y Mercado Pago). Una suspensión o restricción impuesta por esos terceros no es responsabilidad de {brand}.",
        "El Cliente no debe configurar el asistente para pedir datos sensibles, datos de tarjetas, contraseñas ni datos de menores de edad.",
      ] },
      { h: "4. Uso aceptable", p: ["No se permite usar el servicio para spam o mensajes no solicitados, fraude, contenido ilegal, engañoso u ofensivo, suplantar a otros, infringir derechos de terceros, ni para intentar acceder a datos de otros negocios, probar vulnerabilidades sin autorización, sobrecargar o alterar la plataforma, o revender el servicio sin un acuerdo por escrito."] },
      { h: "5. Límites de la IA", p: ["El asistente usa inteligencia artificial y puede equivocarse u omitir información. Está diseñado para contestar solo con la información del Cliente y pasar a una persona cuando no sabe o el tema es delicado, pero no sustituye la revisión humana ni da asesoría profesional (legal, médica, financiera u otra). El Cliente debe revisar su configuración, supervisar las respuestas y atender las conversaciones que se le pasan. Las respuestas del asistente se envían en nombre del Cliente."] },
      { h: "6. Planes y precios", p: [
        "El plan Gratis no tiene costo y contesta con el menú de opciones que armas, sin IA; incluye 1 canal, 2 personas en el equipo, hasta 500 conversaciones al mes y conserva las conversaciones 30 días. Al llegar a un límite, el servicio te lo indica y las conversaciones nuevas pasan a tu equipo.",
        "Los planes Básico, Pro y Negocio tienen un precio mensual fijo que se muestra antes de pagar, más IVA. Cada plan de pago incluye un número de unidades de IA (UIA) al mes; 1 UIA es 1 respuesta del asistente. Si se acaban, las conversaciones pasan a tu equipo hasta que compres un paquete de UIA (pago único, no vence) o empiece el mes siguiente. Las UIA del mes no usadas no se acumulan. Lo que incluye cada plan se describe en la página de precios.",
      ] },
      { h: "7. Suscripción y pagos", p: [
        "Los planes de pago son suscripciones mensuales que se renuevan automáticamente cada mes en pesos mexicanos (MXN) hasta que las canceles. El cobro incluye el IVA, y el monto total se muestra antes de pagar. Los pagos los procesa Mercado Pago, que recibe y guarda los datos de tu tarjeta o de tu cuenta: nosotros no los vemos ni los guardamos.",
        "Cuando haya una suscripción, puedes cancelar en cualquier momento desde «Plan y uso», en «Cancelar suscripción». La cancelación aplica al final del periodo ya pagado y conservas el plan hasta entonces. Los pagos de periodos y paquetes ya cubiertos no son reembolsables, salvo error de cobro imputable a nosotros o lo que la ley exija.",
        "Si cambiamos el precio de tu plan, te avisaremos con al menos 30 días de anticipación y podrás cancelar antes de que aplique. Si un pago falla, Mercado Pago lo reintentará; si no se logra cobrar dentro del periodo de gracia, tu negocio pasa al plan Gratis y no borramos tus datos (salvo lo que su plazo de conservación indique).",
        "Si necesitas factura (CFDI), captura tus datos fiscales en «Plan y uso»; la emitimos a solicitud con esos datos dentro del plazo que marcan las disposiciones fiscales. Mercado Pago también te envía un comprobante por correo en cada pago. El Cliente es responsable de que sus datos fiscales sean correctos.",
      ] },
      { h: "8. Propiedad intelectual", p: [
        "{brand}, su software, diseño, marcas y documentación son de {entity} o de sus licenciantes. Te damos una licencia limitada, no exclusiva, intransferible y revocable para usar el servicio mientras estos términos estén vigentes. No puedes copiar, modificar, descompilar ni crear obras derivadas del servicio.",
        "La información, documentos y conversaciones del Cliente son suyos. El Cliente nos da permiso para guardarlos, procesarlos y mostrarlos solo en la medida necesaria para prestar, proteger y mejorar el servicio. Podemos usar datos agregados y anónimos de uso (que no identifican al Cliente ni a ninguna persona) para operar y mejorar {brand}. Si nos das sugerencias, podemos usarlas sin obligación alguna.",
      ] },
      { h: "9. Confidencialidad", p: ["Cada parte guardará en confidencialidad la información no pública de la otra que conozca con motivo del servicio y la usará solo para cumplir estos términos, salvo que sea pública, ya la conociera, la reciba legítimamente de un tercero o deba revelarla por orden de autoridad (avisando a la otra parte cuando la ley lo permita)."] },
      { h: "10. Disponibilidad y cambios del servicio", p: ["El servicio está en una etapa temprana. Hacemos esfuerzos razonables para que esté disponible, pero puede tener interrupciones por mantenimiento, fallas de terceros (canales, IA, alojamiento, pagos) o causas fuera de nuestro control, y no ofrecemos un nivel de servicio garantizado. Podemos mejorar, cambiar o retirar funciones; si retiramos una función esencial de un plan de pago, te avisaremos con anticipación razonable."] },
      { h: "11. Suspensión y terminación", p: [
        "El Cliente puede cerrar su cuenta en cualquier momento. Podemos suspender o terminar el servicio, total o parcialmente, si el Cliente incumple estos términos o el uso aceptable, si no paga, si lo exige una autoridad o un proveedor del canal, o si su uso pone en riesgo la seguridad de la plataforma o de terceros. Salvo urgencia o mandato legal, avisaremos antes y daremos oportunidad de corregir.",
        "Al terminar, el Cliente puede pedir una copia de sus conversaciones durante los 30 días siguientes; después eliminaremos los datos de su negocio, salvo lo que la ley obligue a conservar y las conversaciones en resguardo legal.",
      ] },
      { h: "12. Garantías", p: ["El servicio se presta «tal cual» y «según disponibilidad». En la medida que la ley lo permita, no garantizamos que funcione sin errores o interrupciones, que las respuestas de la IA sean exactas o completas, ni que cumpla un fin particular del Cliente."] },
      { h: "13. Responsabilidad", p: [
        "En la medida que la ley lo permita, {entity} no responde por daños indirectos, lucro cesante, pérdida de ventas, de clientes o de datos, ni por hechos de terceros (canales, proveedores de IA, alojamiento o pagos), por lo que el Cliente o su equipo configuren o envíen, ni por caso fortuito o fuerza mayor.",
        "La responsabilidad total de {entity} por cualquier reclamación relacionada con el servicio se limita al monto que el Cliente haya pagado por el servicio en los 12 meses anteriores al hecho que la origine (o a $1,000 MXN si el Cliente está en el plan Gratis). Estos límites no aplican en caso de dolo o culpa grave, ni cuando la ley prohíba limitar la responsabilidad.",
      ] },
      { h: "14. Indemnización", p: ["El Cliente sacará en paz y a salvo a {entity}, sus socios y empleados de cualquier reclamación, multa o gasto razonable (incluidos honorarios de abogados) que derive de la información o el contenido del Cliente, del incumplimiento de estos términos, de las políticas de los canales o de las leyes que le aplican frente a sus clientes, o de no contar con la base legal para el tratamiento de los datos de sus clientes."] },
      { h: "15. Servicios de terceros", p: ["El servicio se conecta con servicios de terceros (Meta, Telegram, Shopify, Mercado Pago, Google, proveedores de IA y de alojamiento) que tienen sus propios términos y pueden cambiar o dejar de funcionar. Su uso queda sujeto a esos términos; {brand} no es responsable de ellos."] },
      { h: "16. Cambios a estos términos", p: ["Podemos actualizar estos términos. Publicaremos la nueva versión con su fecha y avisaremos los cambios importantes por correo o en el panel con al menos 15 días de anticipación (30 días si cambian precios). Si no estás de acuerdo, puedes cancelar antes de que apliquen; si sigues usando el servicio después, se entiende que los aceptas."] },
      { h: "17. Ley aplicable y jurisdicción", p: ["Estos términos se rigen por las leyes federales de los Estados Unidos Mexicanos. Para cualquier controversia, las partes se someten a los tribunales competentes del domicilio de {entity} ({address}) y renuncian a cualquier otro fuero que pudiera corresponderles, sin perjuicio de los derechos irrenunciables de los consumidores ante la Procuraduría Federal del Consumidor."] },
      { h: "18. Disposiciones generales", p: ["Si alguna cláusula resulta inválida, las demás siguen vigentes. Que no ejerzamos un derecho no implica renuncia a él. El Cliente no puede ceder estos términos sin nuestro consentimiento; nosotros podemos cederlos a una sociedad del mismo grupo o a quien adquiera el negocio de {brand}. Los avisos se envían al correo de la cuenta del dueño del negocio y a {contact}. Versión: borrador sin fecha de vigencia."] },
    ],
  },
  en: {
    title: "Terms and conditions",
    description: "Terms and conditions of use of {brand}.",
    intro: "These terms are a contract between {entity} (“{brand}”, “we”) and the business that creates an account (“the Customer”), and govern the use of {brand} by the Customer and the people on its team. By creating an account, ticking the acceptance box or using the service, the person doing so states they are authorised to bind the Customer, and the Customer accepts these terms, the Privacy notice and the Data processing agreement, which form part of them. Consent given electronically is fully valid under Mexico's Commercial Code and Federal Civil Code. The Spanish version prevails.",
    sections: [
      { h: "1. The service", p: [
        "{brand} is an online service that answers the Customer's customers on messaging channels and by e-mail (Telegram, WhatsApp, Instagram, Messenger and e-mail today; TikTok later) using the information the Customer gives it, plus a panel for its team to handle conversations.",
        "The service is meant for businesses and professionals for their commercial activity. If the law treats you as a consumer, you keep the non-waivable rights given by Mexico's Federal Consumer Protection Law.",
      ] },
      { h: "2. Accounts", p: ["You must be over 18, give true information, keep your passwords safe and tell us at once about any unauthorised access. The Customer is responsible for what is done with its team's accounts; its owner decides who joins and with which role."] },
      { h: "3. The Customer's responsibilities", p: [
        "The Customer is solely responsible for the information it uploads, the replies it configures and its team sends, the lawfulness of its business and complying with the laws that apply to it towards its customers (data protection, consumer, advertising, e-commerce), including giving them its own privacy notice and having the legal basis for us to process their data on its behalf.",
        "The Customer must follow the policies of each channel and service it connects (for example, Meta's, WhatsApp Business's, Telegram's, Shopify's and Mercado Pago's). A suspension or restriction imposed by those third parties is not {brand}'s responsibility.",
        "The Customer must not configure the assistant to ask for sensitive data, card details, passwords or minors' data.",
      ] },
      { h: "4. Acceptable use", p: ["You may not use the service for spam or unsolicited messages, fraud, illegal, misleading or offensive content, impersonation, infringing others' rights, or to try to access other businesses' data, test vulnerabilities without authorisation, overload or tamper with the platform, or resell the service without a written agreement."] },
      { h: "5. AI limits", p: ["The assistant uses artificial intelligence and can be wrong or leave things out. It is designed to answer only from the Customer's information and to hand over to a person when it does not know or the topic is sensitive, but it does not replace human review or give professional (legal, medical, financial or other) advice. The Customer must review its setup, supervise the replies and handle the conversations handed to it. The assistant's replies are sent on the Customer's behalf."] },
      { h: "6. Plans and prices", p: [
        "The Free plan costs nothing and answers with the options menu you build, without AI; it includes 1 channel, 2 people on the team, up to 500 conversations a month and keeps conversations for 30 days. When a limit is reached, the service tells you and new conversations go to your team.",
        "The Basic, Pro and Business plans have a fixed monthly price shown before you pay, plus VAT. Each paid plan includes a number of AI units (UIA) per month; 1 unit is 1 answer from the assistant. If they run out, conversations go to your team until you buy a unit pack (one-time payment, never expires) or the next month starts. Unused monthly units do not roll over. What each plan includes is described on the pricing page.",
      ] },
      { h: "7. Subscription and payments", p: [
        "Paid plans are monthly subscriptions that renew automatically every month in Mexican pesos (MXN) until you cancel. The charge includes VAT, and the total is shown before you pay. Payments are processed by Mercado Pago, which receives and stores your card or account details: we neither see nor store them.",
        "Once you have a subscription, you can cancel at any time from \"Plan and usage\", under \"Cancel subscription\". Cancellation takes effect at the end of the period already paid and you keep the plan until then. Payments for periods and packs already covered are not refundable, except for a billing error on our side or what the law requires.",
        "If we change the price of your plan, we will tell you at least 30 days in advance and you can cancel before it applies. If a payment fails, Mercado Pago will retry it; if it cannot be collected within the grace period, your business moves to the Free plan and we do not delete your data (except as its retention period says).",
        "If you need an invoice (CFDI), enter your tax details in \"Plan and usage\"; we issue it on request with those details within the period tax rules set. Mercado Pago also e-mails you a receipt for every payment. The Customer is responsible for its tax details being correct.",
      ] },
      { h: "8. Intellectual property", p: [
        "{brand}, its software, design, trademarks and documentation belong to {entity} or its licensors. We give you a limited, non-exclusive, non-transferable and revocable licence to use the service while these terms are in force. You may not copy, modify, decompile or create derivative works of the service.",
        "The Customer's information, documents and conversations belong to it. The Customer allows us to store, process and display them only as needed to provide, protect and improve the service. We may use aggregated, anonymous usage data (which identifies neither the Customer nor any person) to run and improve {brand}. If you give us suggestions, we may use them with no obligation.",
      ] },
      { h: "9. Confidentiality", p: ["Each party will keep confidential the other's non-public information it learns through the service and use it only to perform these terms, unless it is public, already known, lawfully received from a third party or must be disclosed by order of an authority (telling the other party where the law allows)."] },
      { h: "10. Availability and service changes", p: ["The service is at an early stage. We make reasonable efforts to keep it available, but it may be interrupted for maintenance, third-party failures (channels, AI, hosting, payments) or causes beyond our control, and we do not offer a guaranteed service level. We may improve, change or remove features; if we remove an essential feature of a paid plan, we will give reasonable notice."] },
      { h: "11. Suspension and termination", p: [
        "The Customer may close its account at any time. We may suspend or end the service, in whole or in part, if the Customer breaches these terms or the acceptable use rules, does not pay, if an authority or a channel provider requires it, or if its use puts the platform's or others' security at risk. Except in an emergency or when the law requires otherwise, we will give notice first and a chance to fix it.",
        "On termination, the Customer may ask for a copy of its conversations during the following 30 days; after that we will delete its business's data, except what the law requires us to keep and conversations under legal hold.",
      ] },
      { h: "12. Warranties", p: ["The service is provided “as is” and “as available”. To the extent the law allows, we do not warrant that it will work without errors or interruptions, that AI replies will be accurate or complete, or that it fits any particular purpose of the Customer."] },
      { h: "13. Liability", p: [
        "To the extent the law allows, {entity} is not liable for indirect damages, lost profits, lost sales, customers or data, or for acts of third parties (channels, AI providers, hosting or payments), for what the Customer or its team configure or send, or for acts of God or force majeure.",
        "{entity}'s total liability for any claim related to the service is limited to what the Customer paid for the service in the 12 months before the event giving rise to it (or MXN $1,000 if the Customer is on the Free plan). These limits do not apply in case of fraud or gross negligence, or where the law forbids limiting liability.",
      ] },
      { h: "14. Indemnity", p: ["The Customer will hold {entity}, its partners and employees harmless from any claim, fine or reasonable expense (including lawyers' fees) arising from the Customer's information or content, its breach of these terms, of the channels' policies or of the laws that apply to it towards its customers, or from lacking the legal basis to process its customers' data."] },
      { h: "15. Third-party services", p: ["The service connects with third-party services (Meta, Telegram, Shopify, Mercado Pago, Google, AI and hosting providers) that have their own terms and may change or stop working. Their use is subject to those terms; {brand} is not responsible for them."] },
      { h: "16. Changes to these terms", p: ["We may update these terms. We will publish the new version with its date and announce important changes by e-mail or in the panel at least 15 days in advance (30 days if prices change). If you do not agree, you can cancel before they apply; if you keep using the service afterwards, you accept them."] },
      { h: "17. Governing law and jurisdiction", p: ["These terms are governed by the federal laws of the United Mexican States. For any dispute, the parties submit to the competent courts of {entity}'s domicile ({address}) and waive any other venue that may apply, without prejudice to consumers' non-waivable rights before the Federal Consumer Protection Agency (PROFECO)."] },
      { h: "18. General provisions", p: ["If a clause is invalid, the rest remain in force. Not exercising a right does not waive it. The Customer may not assign these terms without our consent; we may assign them to a company of the same group or to whoever acquires the {brand} business. Notices are sent to the business owner's account e-mail and to {contact}. Version: draft with no effective date."] },
    ],
  },
};

// ---------------- data processing agreement (DRAFT) ----------------
// Generic "contrato de encargo" (LFPDPPP: the business is the responsable, {brand} the encargado). Accepted together
// with the terms; written to keep the business accountable for its own legal basis and instructions.
export const dataAgreement: Record<Locale, LegalDoc> = {
  es: {
    title: "Acuerdo de tratamiento de datos",
    description: "Cómo trata {brand} los datos de los clientes de cada negocio, como encargado.",
    intro: "Este acuerdo forma parte de los Términos y condiciones de {brand} y se acepta junto con ellos. Regula el tratamiento de los datos personales de los clientes finales del Cliente que {entity} realiza por cuenta del Cliente al prestar el servicio. En la LFPDPPP, el Cliente es el responsable y {entity} es el encargado. En lo relativo a datos personales, este acuerdo prevalece sobre los Términos.",
    sections: [
      { h: "1. Objeto y datos tratados", p: [
        "{entity} tratará los datos de los clientes finales del Cliente únicamente para prestar el servicio: recibir y enviar mensajes por los canales conectados, contestar con la información del Cliente, pasar conversaciones a su equipo, consultar pedidos si el Cliente conecta su tienda, mostrar la bandeja y conservar el historial durante el plazo de su plan.",
        "Datos: nombre o usuario en el canal, identificador del chat o número, mensajes y archivos que envíen, y, si el Cliente lo activa, número de pedido y correo para consultar su estado. Titulares: las personas que escriben al Cliente por sus canales.",
      ] },
      { h: "2. Instrucciones del Cliente", p: [
        "Las instrucciones del Cliente son estos documentos y la configuración que hace en el panel. {entity} no tratará los datos para fines propios ni distintos, salvo obligación legal. Si una instrucción le parece contraria a la ley, podrá no seguirla y avisará al Cliente.",
      ] },
      { h: "3. Obligaciones del Cliente", p: [
        "El Cliente declara y garantiza que: tiene la base legal y, cuando se requiera, el consentimiento de sus clientes para que sus datos se traten con {brand} y sus proveedores, incluido el envío a proveedores de IA y fuera de México; les da su propio aviso de privacidad, que menciona este tratamiento; sus instrucciones son lícitas; y no configurará el servicio para recabar datos sensibles, datos de tarjetas, contraseñas ni datos de menores.",
        "El Cliente atiende las solicitudes de sus clientes (derechos ARCO, revocación) y cuida el acceso de su equipo: quién entra, con qué rol y la seguridad de sus contraseñas.",
      ] },
      { h: "4. Confidencialidad y seguridad", p: [
        "{entity} guardará confidencialidad sobre los datos, también después de terminado el servicio, y solo darán acceso a ellos las personas que lo necesiten para prestar el servicio, obligadas a confidencialidad.",
        "{entity} mantiene medidas administrativas, técnicas y físicas razonables: separación de datos por negocio, control de acceso por rol, cifrado de las credenciales de integraciones, conexiones cifradas, contraseñas solo como hash, registros sin el texto de los mensajes ni datos de contacto, y borrado automático según el plazo de cada plan. Ninguna medida es infalible; {entity} no garantiza que no ocurra un incidente, pero actuará conforme a la cláusula 7.",
      ] },
      { h: "5. Subencargados", p: [
        "El Cliente autoriza a {entity} a usar los subencargados que se listan en el Aviso de privacidad (entre ellos Supabase, Vercel, Anthropic, Mercado Pago y, según lo que el Cliente conecte, Meta, Telegram, Shopify y Resend), con quienes {entity} mantiene condiciones de confidencialidad y seguridad. {entity} publicará los cambios a esa lista; si el Cliente no está de acuerdo con un nuevo subencargado, puede terminar el servicio, que es su único recurso.",
        "Los canales (Meta, Telegram), la tienda (Shopify) y el correo (Resend) se usan con las cuentas del propio Cliente, bajo sus propios términos con esos terceros.",
      ] },
      { h: "6. Transferencias internacionales", p: ["El Cliente autoriza que los datos se alojen y procesen fuera de México, principalmente en Estados Unidos, por los subencargados indicados, que están obligados a proteger los datos con medidas equivalentes."] },
      { h: "7. Vulneraciones de seguridad", p: ["Si {entity} confirma una vulneración de seguridad que afecte los datos del Cliente, le avisará sin demora injustificada y en un plazo máximo de 72 horas desde que la confirme, con lo que sepa de lo ocurrido, los datos afectados y las medidas tomadas, y le ayudará en lo razonable. Corresponde al Cliente, como responsable, informar a sus clientes cuando la ley lo exija."] },
      { h: "8. Asistencia al Cliente", p: ["{entity} ofrece en el panel herramientas para que el Cliente consulte, exporte y borre las conversaciones de un cliente. Si un titular escribe directamente a {entity}, la solicitud se canaliza al Cliente. La asistencia adicional fuera de lo razonable puede tener un costo, acordado antes."] },
      { h: "9. Conservación y devolución", p: ["Los datos se conservan según el plazo del plan del Cliente (Gratis 30 días, Básico 90, Pro 180 y Negocio 365) y se borran automáticamente después, salvo las conversaciones en resguardo legal. Al terminar el servicio, el Cliente puede pedir una copia durante 30 días; después {entity} borrará los datos, salvo lo que la ley obligue a conservar."] },
      { h: "10. Verificación", p: ["A solicitud razonable del Cliente, como máximo una vez al año, {entity} responderá por escrito un cuestionario sobre sus medidas de seguridad. Una revisión presencial solo procede si la ordena una autoridad competente, con aviso previo, en horas hábiles, a costa del Cliente y con compromiso de confidencialidad."] },
      { h: "11. Responsabilidad", p: ["Cada parte responde por el cumplimiento de sus propias obligaciones legales. La responsabilidad de {entity} bajo este acuerdo está sujeta a los límites de los Términos. El Cliente sacará en paz y a salvo a {entity} de reclamaciones o sanciones derivadas de la falta de base legal, de aviso de privacidad o de instrucciones ilícitas del Cliente."] },
      { h: "12. Vigencia", p: ["Este acuerdo está vigente mientras el Cliente use el servicio y hasta que {entity} borre sus datos. Versión: borrador sin fecha de vigencia. Contacto: {contact}."] },
    ],
  },
  en: {
    title: "Data processing agreement",
    description: "How {brand} processes each business's customer data, as processor.",
    intro: "This agreement is part of the {brand} Terms and conditions and is accepted with them. It governs the processing of the personal data of the Customer's end customers that {entity} carries out on the Customer's behalf when providing the service. Under the LFPDPPP, the Customer is the controller and {entity} is the processor. On personal data matters, this agreement prevails over the Terms. The Spanish version prevails.",
    sections: [
      { h: "1. Purpose and data processed", p: [
        "{entity} will process the Customer's end customers' data only to provide the service: receive and send messages on the connected channels, answer with the Customer's information, hand conversations to its team, look up orders if the Customer connects its store, show the inbox and keep the history for its plan's period.",
        "Data: name or username on the channel, chat identifier or number, the messages and files they send and, if the Customer enables it, an order number and e-mail to look up its status. Data subjects: the people who write to the Customer on its channels.",
      ] },
      { h: "2. The Customer's instructions", p: ["The Customer's instructions are these documents and the settings it makes in the panel. {entity} will not process the data for its own or other purposes, except where the law requires. If an instruction seems unlawful, it may decline to follow it and will tell the Customer."] },
      { h: "3. The Customer's obligations", p: [
        "The Customer represents and warrants that: it has the legal basis and, where required, its customers' consent for their data to be processed with {brand} and its providers, including sending it to AI providers and outside Mexico; it gives them its own privacy notice mentioning this processing; its instructions are lawful; and it will not configure the service to collect sensitive data, card details, passwords or minors' data.",
        "The Customer handles its customers' requests (ARCO rights, withdrawal) and controls its team's access: who joins, with which role and the security of their passwords.",
      ] },
      { h: "4. Confidentiality and security", p: [
        "{entity} will keep the data confidential, also after the service ends, and only people who need it to provide the service, bound by confidentiality, will have access.",
        "{entity} maintains reasonable administrative, technical and physical measures: data separated per business, role-based access, encrypted integration credentials, encrypted connections, passwords only as a hash, logs without message text or contact details, and automatic deletion per each plan's period. No measure is infallible; {entity} does not guarantee that no incident will occur, but will act under clause 7.",
      ] },
      { h: "5. Sub-processors", p: [
        "The Customer authorises {entity} to use the sub-processors listed in the Privacy notice (including Supabase, Vercel, Anthropic, Mercado Pago and, depending on what the Customer connects, Meta, Telegram, Shopify and Resend), with whom {entity} keeps confidentiality and security terms. {entity} will publish changes to that list; if the Customer disagrees with a new sub-processor, it may end the service, which is its only remedy.",
        "Channels (Meta, Telegram), the store (Shopify) and e-mail (Resend) are used with the Customer's own accounts, under its own terms with those third parties.",
      ] },
      { h: "6. International transfers", p: ["The Customer authorises the data to be hosted and processed outside Mexico, mainly in the United States, by the listed sub-processors, which must protect it with equivalent measures."] },
      { h: "7. Security breaches", p: ["If {entity} confirms a security breach affecting the Customer's data, it will tell the Customer without undue delay and within 72 hours of confirming it, with what it knows about what happened, the data affected and the measures taken, and will help as reasonable. The Customer, as controller, informs its customers when the law requires."] },
      { h: "8. Assistance", p: ["{entity} provides tools in the panel for the Customer to look up, export and delete a customer's conversations. If a data subject writes to {entity} directly, the request is passed to the Customer. Additional assistance beyond what is reasonable may have a cost, agreed beforehand."] },
      { h: "9. Retention and return", p: ["Data is kept for the Customer's plan period (Free 30 days, Basic 90, Pro 180 and Business 365) and deleted automatically afterwards, except conversations under legal hold. When the service ends, the Customer may ask for a copy for 30 days; after that {entity} will delete the data, except what the law requires it to keep."] },
      { h: "10. Verification", p: ["On the Customer's reasonable request, at most once a year, {entity} will answer a written questionnaire about its security measures. An on-site review only applies if a competent authority orders it, with prior notice, during business hours, at the Customer's cost and under confidentiality."] },
      { h: "11. Liability", p: ["Each party is liable for meeting its own legal obligations. {entity}'s liability under this agreement is subject to the limits in the Terms. The Customer will hold {entity} harmless from claims or penalties arising from the Customer's lack of legal basis, lack of a privacy notice or unlawful instructions."] },
      { h: "12. Term", p: ["This agreement is in force while the Customer uses the service and until {entity} deletes its data. Version: draft with no effective date. Contact: {contact}."] },
    ],
  },
};

// ---------------- data deletion ----------------
export const deletion: Record<Locale, LegalDoc> = {
  es: {
    title: "Eliminar mis datos",
    description: "Cómo pedir que se borren los datos de tus conversaciones con un negocio que usa {brand}.",
    intro: "Si escribiste a un negocio que usa {brand} (por Telegram, WhatsApp, Instagram o Messenger), puedes pedir que se borren tus conversaciones y los datos ligados a ellas.",
    sections: [
      { h: "1. Escríbenos directamente", p: ["Puedes pedirnos el borrado sin pasar por el negocio: escribe a {contact} (abajo hay un botón que prepara el correo). También puedes pedírselo al negocio con el que hablaste, que es el responsable de tus datos; su equipo nos pide el borrado y nosotros lo hacemos."] },
      { h: "2. Qué incluir en tu correo", p: ["Escribe a {contact} con: el nombre del negocio, el canal (Telegram, WhatsApp, Instagram o Messenger) y tu usuario o número en ese canal. No mandes contraseñas ni datos de pago. Podemos pedirte confirmar que la cuenta es tuya antes de borrar."] },
      { h: "3. Desde Facebook o Instagram", p: [
        "Si quitas el acceso de la app en la configuración de tu cuenta de Facebook (Apps y sitios web), Meta nos envía una solicitud de eliminación firmada. La verificamos, borramos las conversaciones que podamos ligar a esa cuenta y Meta te muestra un código de confirmación.",
        "Con ese código puedes consultar el estado en /api/webhooks/meta/data-deletion?code=TU_CODIGO. Si no podemos ligar la solicitud a tus conversaciones (Meta usa identificadores distintos según el producto), la revisa una persona.",
      ] },
      { h: "4. Qué se borra", p: [
        "Tus conversaciones y mensajes con ese negocio y los avisos de traspaso ligados a ellas. Queda un registro, sin tu información de contacto, de que la solicitud se recibió y se atendió.",
        "Excepción: una conversación escalada por seguridad o por un tema legal puede conservarse mientras sea necesario (su texto se enmascara con el tiempo). Si es tu caso, te lo diremos.",
      ] },
      { h: "5. Aunque no lo pidas", p: ["Los mensajes se borran solos según el plan del negocio (de 30 a 365 días después del último mensaje). Más detalles en el aviso de privacidad."] },
    ],
  },
  en: {
    title: "Delete my data",
    description: "How to ask for the data of your conversations with a business that uses {brand} to be deleted.",
    intro: "If you wrote to a business that uses {brand} (on Telegram, WhatsApp, Instagram or Messenger), you can ask for your conversations and the data linked to them to be deleted.",
    sections: [
      { h: "1. Write to us directly", p: ["You can ask us for the deletion without going through the business: write to {contact} (the button below prepares the e-mail). You can also ask the business you talked to, which is the controller of your data; its team asks us and we delete it."] },
      { h: "2. What to include in your e-mail", p: ["Write to {contact} with: the business name, the channel (Telegram, WhatsApp, Instagram or Messenger) and your username or number on that channel. Do not send passwords or payment details. We may ask you to confirm the account is yours before deleting."] },
      { h: "3. From Facebook or Instagram", p: [
        "If you remove the app's access in your Facebook account settings (Apps and websites), Meta sends us a signed deletion request. We verify it, delete the conversations we can link to that account, and Meta shows you a confirmation code.",
        "With that code you can check the status at /api/webhooks/meta/data-deletion?code=YOUR_CODE. If we cannot link the request to your conversations (Meta uses different identifiers per product), a person reviews it.",
      ] },
      { h: "4. What is deleted", p: [
        "Your conversations and messages with that business and the handoff notices linked to them. A record without your contact details is kept showing the request was received and handled.",
        "Exception: a conversation escalated for safety or a legal matter may be kept while needed (its text is masked over time). If that is your case, we will tell you.",
      ] },
      { h: "5. Even if you do not ask", p: ["Messages are deleted automatically according to the business's plan (30 to 365 days after the last message). More details in the privacy notice."] },
    ],
  },
};
