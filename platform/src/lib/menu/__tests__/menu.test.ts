// Options menu of the Gratis plan: validation limits (3 levels, 9 options, lengths, unique ids) and one step at a time
// through the tree (numbers, 0 = back, "menú" = start, label typed out, "talk to a person" as the last number).
import { describe, expect, it } from "vitest";
import { MENU_MAX_OPTIONS, parseMenu, starterMenu, type Menu, type MenuOption } from "../schema";
import { countOptions, menuStep, resolvePath } from "../step";

const leaf = (id: string, label: string, answer: string): MenuOption => ({ id, label, answer, options: [] });
const MENU: Menu = {
  greeting: "¡Hola! Soy Chef. Escribe el número de lo que necesitas:",
  handoffLabel: "Hablar con una persona",
  options: [
    leaf("horario", "Horario", "Lunes a viernes de 9 a 18 h."),
    { id: "envios", label: "Envíos", answer: "", options: [
      leaf("cdmx", "CDMX", "Entregamos en 24 h."),
      { id: "foraneo", label: "Foráneos", answer: "¿A qué zona?", options: [leaf("norte", "Norte", "3 a 5 días."), leaf("sur", "Sur", "4 a 6 días.")] },
    ] },
  ],
};

describe("parseMenu", () => {
  it("accepts a valid tree, trims text, strips control characters and fills defaults", () => {
    const m = parseMenu({ greeting: "  Hola\u0007  ", handoffLabel: " Persona ", options: [{ id: "a", label: " Uno ", answer: "Respuesta\r\nlínea 2" }] });
    expect(m).toEqual({ greeting: "Hola", handoffLabel: "Persona", options: [{ id: "a", label: "Uno", answer: "Respuesta\nlínea 2", options: [] }] });
    expect(parseMenu(MENU)).toEqual(MENU);
    expect(parseMenu(starterMenu("es", "Chef"))?.greeting).toContain("Soy Chef");
    expect(parseMenu(starterMenu("en", ""))?.handoffLabel).toBe("Talk to a person");
  });
  it("rejects what would not fit a chat or could confuse the path", () => {
    const opt = (i: number): MenuOption => leaf(`o${i}`, `Opción ${i}`, "x");
    const bad: unknown[] = [
      null, "menu", {}, { ...MENU, options: [] },
      { ...MENU, greeting: "" }, { ...MENU, greeting: "a".repeat(501) }, { ...MENU, handoffLabel: " " },
      { ...MENU, options: Array.from({ length: MENU_MAX_OPTIONS + 1 }, (_, i) => opt(i)) },
      { ...MENU, options: [leaf("a", "", "x")] },
      { ...MENU, options: [leaf("a", "a".repeat(61), "x")] },
      { ...MENU, options: [leaf("a", "A", "a".repeat(1001))] },
      { ...MENU, options: [{ id: "a", label: "Vacía", answer: "", options: [] }] }, // neither an answer nor a sub-menu
      { ...MENU, options: [leaf("a b", "A", "x")] }, // id format
      { ...MENU, options: [leaf("a", "A", "x"), leaf("a", "B", "y")] }, // duplicate id
      { ...MENU, options: [{ id: "a", label: "1", answer: "", options: [{ id: "b", label: "2", answer: "", options: [{ id: "c", label: "3", answer: "", options: [leaf("d", "4", "x")] }] }] }] }, // 4 levels
    ];
    for (const b of bad) expect(parseMenu(b), JSON.stringify(b)?.slice(0, 80)).toBeNull();
    // 3 levels is the maximum and fine.
    expect(parseMenu({ ...MENU, options: [{ id: "a", label: "1", answer: "", options: [{ id: "b", label: "2", answer: "", options: [leaf("c", "3", "x")] }] }] })).not.toBeNull();
  });
});

describe("menuStep", () => {
  it("first message: greeting and the root options, with 'talk to a person' as the last number", () => {
    const r = menuStep(MENU, null, "hola", "es");
    expect(r).toEqual({ kind: "reply", path: [], intent: "menu_start", text: "¡Hola! Soy Chef. Escribe el número de lo que necesitas:\n\n1. Horario\n2. Envíos\n3. Hablar con una persona" });
  });
  it("a leaf answers and keeps the level; a sub-menu opens with 0 to go back", () => {
    const a = menuStep(MENU, [], "1", "es");
    expect(a).toMatchObject({ kind: "reply", path: [], intent: "menu_answer" });
    expect(a.kind === "reply" && a.text).toMatch(/^Lunes a viernes de 9 a 18 h\.\n\n¿Algo más\?/);
    const b = menuStep(MENU, [], "2", "es");
    expect(b).toEqual({ kind: "reply", path: ["envios"], intent: "menu_open", text: "Envíos\n\n1. CDMX\n2. Foráneos\n3. Hablar con una persona\n0. Volver" });
    const c = menuStep(MENU, ["envios"], " 2. ", "es");
    expect(c).toEqual({ kind: "reply", path: ["envios", "foraneo"], intent: "menu_open", text: "¿A qué zona?\n\n1. Norte\n2. Sur\n3. Hablar con una persona\n0. Volver" });
    expect(menuStep(MENU, ["envios", "foraneo"], "2", "es")).toMatchObject({ path: ["envios", "foraneo"], intent: "menu_answer" });
  });
  it("0 / volver go up one level; menú goes to the start; the label typed out works like its number", () => {
    expect(menuStep(MENU, ["envios", "foraneo"], "0", "es")).toMatchObject({ path: ["envios"], intent: "menu_back" });
    expect(menuStep(MENU, ["envios"], "Volver", "es")).toMatchObject({ path: [], intent: "menu_back" });
    expect(menuStep(MENU, [], "0", "es")).toMatchObject({ path: [], intent: "menu_back" });
    expect(menuStep(MENU, ["envios", "foraneo"], "Menú", "es")).toMatchObject({ path: [], intent: "menu_start" });
    expect(menuStep(MENU, [], "envios", "es")).toMatchObject({ path: ["envios"], intent: "menu_open" });
    expect(menuStep(MENU, ["envios"], "cdmx!", "es")).toMatchObject({ path: ["envios"], intent: "menu_answer" });
  });
  it("talk to a person: the last number at any level, or its label", () => {
    expect(menuStep(MENU, [], "3", "es")).toEqual({ kind: "handoff" });
    expect(menuStep(MENU, ["envios", "foraneo"], "3", "es")).toEqual({ kind: "handoff" });
    expect(menuStep(MENU, [], "hablar con una persona", "es")).toEqual({ kind: "handoff" });
  });
  it("anything else: 'type just the number' with the same level again", () => {
    for (const t of ["9", "", "¿cuánto cuesta?", "12345"]) {
      const r = menuStep(MENU, ["envios"], t, "es");
      expect(r, t).toMatchObject({ kind: "reply", path: ["envios"], intent: "menu_retry" });
      expect(r.kind === "reply" && r.text, t).toContain("1. CDMX");
    }
    expect(menuStep(MENU, [], "what?", "en")).toMatchObject({ intent: "menu_retry", text: expect.stringContaining("Type just the number") });
  });
  it("a path left over from an edited menu is cut where it stops matching", () => {
    expect(resolvePath(MENU, ["envios", "gone", "x"]).path).toEqual(["envios"]);
    expect(resolvePath(MENU, ["horario"]).path).toEqual([]); // a leaf is not a level
    expect(menuStep(MENU, ["gone"], "1", "es")).toMatchObject({ path: [], intent: "menu_answer" });
  });
  it("countOptions counts the whole tree", () => {
    expect(countOptions(MENU)).toBe(6);
  });
});
