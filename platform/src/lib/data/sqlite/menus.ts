// Options menu of the Gratis plan (tenant_menus): one validated JSON tree per tenant.
import { nowIso } from "../../ids";
import { parseMenu } from "../../menu/schema";
import { DataValidationError } from "../errors";
import type { MenusRepo } from "../types";
import { db, type Row } from "./conn";
import { sqliteIso } from "./people";

export const menus: MenusRepo = {
  async get(tenantId) {
    const r = db().prepare("SELECT menu, updated_at FROM tenant_menus WHERE tenant_id = ?").get(tenantId) as Row | undefined;
    if (!r) return null;
    let raw: unknown = null;
    try { raw = JSON.parse(String(r.menu)); } catch { return null; }
    const menu = parseMenu(raw);
    return menu ? { menu, updatedAt: sqliteIso(r.updated_at) } : null;
  },
  async save(tenantId, input, by) {
    const menu = parseMenu(input);
    if (!menu) throw new DataValidationError("menu");
    const at = nowIso();
    db().prepare(`INSERT INTO tenant_menus (tenant_id, menu, updated_by, updated_at) VALUES (?,?,?,?)
      ON CONFLICT(tenant_id) DO UPDATE SET menu = excluded.menu, updated_by = excluded.updated_by, updated_at = excluded.updated_at`)
      .run(tenantId, JSON.stringify(menu), by ?? null, at);
    return { menu, updatedAt: at };
  },
  async remove(tenantId) {
    db().prepare("DELETE FROM tenant_menus WHERE tenant_id = ?").run(tenantId);
  },
};
