// Options menu of the Gratis plan (public.tenant_menus): one validated JSON tree per tenant, always tenant-scoped.
import { nowIso } from "../../ids";
import { parseMenu } from "../../menu/schema";
import { DataValidationError } from "../errors";
import type { MenusRepo } from "../types";
import { scoped, type Db } from "./client";
import { one, run } from "./map";

export function menusRepo(db: Db): MenusRepo {
  return {
    async get(tenantId) {
      const r = await one(scoped(db, tenantId).from("tenant_menus").select("menu, updated_at").maybeSingle(), "menus.get");
      if (!r) return null;
      const menu = parseMenu(r.menu);
      return menu ? { menu, updatedAt: String(r.updated_at) } : null;
    },
    async save(tenantId, input, by) {
      const menu = parseMenu(input);
      if (!menu) throw new DataValidationError("menu");
      const at = nowIso();
      await run(scoped(db, tenantId).from("tenant_menus").upsert({ menu, updated_by: by ?? null, updated_at: at }, { onConflict: "tenant_id" }), "menus.save");
      return { menu, updatedAt: at };
    },
    async remove(tenantId) {
      await run(scoped(db, tenantId).from("tenant_menus").delete(), "menus.remove");
    },
  };
}
