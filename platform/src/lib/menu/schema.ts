// Options menu of the Gratis plan (no AI): a tree the business writes in the panel. The customer answers with the
// number of an option; an option either answers with a fixed text, opens a sub-menu, or both. "Hablar con una
// persona" is always offered as the last number of every level, so nobody gets stuck. Limits keep the tree small
// enough to read in a chat: 3 levels, 9 options per level.
import { z } from "zod";

import { MENU_ANSWER_MAX, MENU_LABEL_MAX, MENU_MAX_DEPTH, MENU_MAX_OPTIONS, MENU_TEXT_MAX, type Menu, type MenuOption } from "./types";

export * from "./types";

const text = (max: number) => z.string().transform((s) => s.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").trim()).pipe(z.string().max(max));
const ID_RE = /^[a-z0-9_-]{1,24}$/i;

function optionSchema(depth: number): z.ZodType<MenuOption> {
  const base = {
    id: z.string().regex(ID_RE),
    label: text(MENU_LABEL_MAX).pipe(z.string().min(1)),
    answer: text(MENU_ANSWER_MAX).default(""),
  };
  return z.object({
    ...base,
    options: depth >= MENU_MAX_DEPTH ? z.array(z.never()).max(0).default([]) : z.array(z.lazy(() => optionSchema(depth + 1))).max(MENU_MAX_OPTIONS).default([]),
  }).refine((o) => o.answer !== "" || o.options.length > 0, { message: "empty_option" }) as z.ZodType<MenuOption>;
}

export const menuSchema: z.ZodType<Menu> = z.object({
  greeting: text(MENU_TEXT_MAX).pipe(z.string().min(1)),
  handoffLabel: text(MENU_LABEL_MAX).pipe(z.string().min(1)),
  options: z.array(optionSchema(1)).min(1).max(MENU_MAX_OPTIONS),
}).superRefine((m, ctx) => {
  const seen = new Set<string>();
  const walk = (list: MenuOption[]) => {
    for (const o of list) {
      if (seen.has(o.id)) ctx.addIssue({ code: "custom", message: "duplicate_id" });
      seen.add(o.id);
      walk(o.options);
    }
  };
  walk(m.options);
}) as z.ZodType<Menu>;

/** Validated, normalised copy; null when the input is not a valid menu. */
export function parseMenu(v: unknown): Menu | null {
  const r = menuSchema.safeParse(v);
  return r.success ? r.data : null;
}

/** Starting point for a new business, built from its agent name (editable in the panel). */
export function starterMenu(lang: "es" | "en", agentName: string): Menu {
  const name = agentName.trim() || (lang === "es" ? "el asistente" : "the assistant");
  return lang === "es" ? {
    greeting: `¡Hola! Soy ${name}. Escribe el número de lo que necesitas:`,
    handoffLabel: "Hablar con una persona",
    options: [
      { id: "horario", label: "Horario de atención", answer: "Escribe aquí tu horario, por ejemplo: lunes a viernes de 9 a 18 h.", options: [] },
      { id: "envios", label: "Envíos y entregas", answer: "Escribe aquí cómo y cuándo entregas.", options: [] },
      { id: "pagos", label: "Formas de pago", answer: "Escribe aquí las formas de pago que aceptas.", options: [] },
    ],
  } : {
    greeting: `Hi! I'm ${name}. Type the number of what you need:`,
    handoffLabel: "Talk to a person",
    options: [
      { id: "hours", label: "Opening hours", answer: "Write your opening hours here, for example: Monday to Friday, 9 am to 6 pm.", options: [] },
      { id: "shipping", label: "Shipping and delivery", answer: "Write here how and when you deliver.", options: [] },
      { id: "payments", label: "Payment methods", answer: "Write here the payment methods you accept.", options: [] },
    ],
  };
}
