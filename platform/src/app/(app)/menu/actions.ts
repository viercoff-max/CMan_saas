"use server";
import { requireRole } from "@/lib/auth";
import { getData } from "@/lib/data";
import { DataValidationError } from "@/lib/data/errors";
import { parseMenu, type Menu } from "@/lib/menu/schema";
import { countOptions } from "@/lib/menu/step";

export type SaveMenuResult = { ok: true; menu: Menu } | { ok: false; error: "invalid" | "failed" };

/** Owner/admin of the ACTIVE business only. Validated (lib/menu/schema.ts) before it is stored; audited with the option count. */
export async function saveMenuAction(input: unknown): Promise<SaveMenuResult> {
  const s = await requireRole("admin");
  const menu = parseMenu(input);
  if (!menu) return { ok: false, error: "invalid" };
  try {
    const saved = await getData().menus.save(s.tenantId, menu, s.userId);
    await getData().audit.log(s.tenantId, s.userId, "menu.save", `options=${countOptions(saved.menu)}`).catch(() => undefined);
    return { ok: true, menu: saved.menu };
  } catch (e) {
    return { ok: false, error: e instanceof DataValidationError ? "invalid" : "failed" };
  }
}
