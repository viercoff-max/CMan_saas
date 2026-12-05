// One customer message through the options menu (pure: no I/O, tested in __tests__/menu.test.ts).
// The conversation remembers `path`: the ids of the sub-menus the customer opened. Numbers refer to the level shown
// last; the last number of every level is "talk to a person"; 0 goes back one level; "menú" goes back to the start.
import type { Menu, MenuOption } from "./types";

export type MenuIntent = "menu_start" | "menu_open" | "menu_answer" | "menu_back" | "menu_retry";
export type MenuStep =
  | { kind: "reply"; text: string; path: string[]; intent: MenuIntent }
  | { kind: "handoff" };

type Lang = "es" | "en";
const L = {
  es: { back: "Volver", retry: "No encontré esa opción. Escribe solo el número:", more: "¿Algo más? Escribe el número de otra opción, 0 para volver o «menú» para empezar de nuevo.", options: "Opciones:" },
  en: { back: "Back", retry: "I could not find that option. Type just the number:", more: "Anything else? Type the number of another option, 0 to go back or \"menu\" to start over.", options: "Options:" },
} as const;

const norm = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();
const RESTART = new Set(["menu", "inicio", "empezar", "opciones", "start", "options", "restart"]);
const BACK = new Set(["0", "volver", "atras", "regresar", "back"]);

/** The options at the end of `path`; invalid ids (the menu was edited) cut the path there. */
export function resolvePath(menu: Menu, path: readonly string[]): { level: MenuOption[]; path: string[]; node: MenuOption | null } {
  let level = menu.options, node: MenuOption | null = null;
  const ok: string[] = [];
  for (const id of path) {
    const next = level.find((o) => o.id === id);
    if (!next || next.options.length === 0) break;
    node = next; level = next.options; ok.push(id);
  }
  return { level, path: ok, node };
}

function list(menu: Menu, level: MenuOption[], atRoot: boolean, lang: Lang): string {
  const lines = level.map((o, i) => `${i + 1}. ${o.label}`);
  lines.push(`${level.length + 1}. ${menu.handoffLabel}`);
  if (!atRoot) lines.push(`0. ${L[lang].back}`);
  return lines.join("\n");
}

function view(menu: Menu, path: string[], lang: Lang, intro?: string): string {
  const { level, node } = resolvePath(menu, path);
  const head = intro ?? (node ? node.label : menu.greeting);
  return `${head}\n\n${list(menu, level, path.length === 0, lang)}`;
}

/**
 * @param path what the conversation remembers (null = the customer has not seen the menu yet)
 * @param input the customer's message (already checked for safety / "talk to a person" by the engine)
 */
export function menuStep(menu: Menu, path: readonly string[] | null, input: string, lang: Lang): MenuStep {
  if (path === null) return { kind: "reply", text: view(menu, [], lang), path: [], intent: "menu_start" };
  const cur = resolvePath(menu, path);
  const t = norm(input);

  if (RESTART.has(t)) return { kind: "reply", text: view(menu, [], lang), path: [], intent: "menu_start" };
  if (BACK.has(t)) {
    const up = cur.path.slice(0, -1);
    return { kind: "reply", text: view(menu, up, lang), path: up, intent: "menu_back" };
  }

  const n = /^\d{1,2}$/.test(t) ? Number(t) : NaN;
  let pick: MenuOption | "handoff" | null = null;
  if (Number.isInteger(n) && n >= 1 && n <= cur.level.length) pick = cur.level[n - 1];
  else if (n === cur.level.length + 1) pick = "handoff";
  else if (t) {
    pick = cur.level.find((o) => norm(o.label) === t) ?? null;
    if (!pick && norm(menu.handoffLabel) === t) pick = "handoff";
  }

  if (pick === "handoff") return { kind: "handoff" };
  if (!pick) return { kind: "reply", text: `${L[lang].retry}\n\n${list(menu, cur.level, cur.path.length === 0, lang)}`, path: cur.path, intent: "menu_retry" };
  if (pick.options.length > 0) {
    const down = [...cur.path, pick.id];
    return { kind: "reply", text: view(menu, down, lang, pick.answer || pick.label), path: down, intent: "menu_open" };
  }
  return { kind: "reply", text: `${pick.answer}\n\n${L[lang].more}`, path: cur.path, intent: "menu_answer" };
}

/** Number of options in the whole tree (panel summary). */
export function countOptions(menu: Menu): number {
  const walk = (l: MenuOption[]): number => l.reduce((n, o) => n + 1 + walk(o.options), 0);
  return walk(menu.options);
}
