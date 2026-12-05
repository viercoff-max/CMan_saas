// SQLite DataStore (node:sqlite, on-prem / local dev / tests). Wraps the synchronous SQL in async methods.
import type { DataStore } from "../types";
import { addons, channels, secrets } from "./integrations";
import { conversations, messages } from "./inbox";
import { chunks, sections, sources } from "./knowledge";
import { audit, limiter, rateLimits, usage } from "./ops";
import { members, platformAdmins, tenants, users } from "./people";
import { retention } from "./retention";
import { brand, settings } from "./settings";
import { menus } from "./menus";
import { mercadopago } from "./mercadopago";
import { customers, dashboardPrefs, events, notes } from "./team";
import { push } from "./push";
import { platform } from "./platform";
import { salesLeads } from "./sales";
import { billing } from "./billing";

export function createSqliteStore(): DataStore {
  return {
    backend: "sqlite",
    salesLeads, tenants, platformAdmins, platform, members, users, settings, brand, menus, sections, sources, chunks, conversations, messages, customers, notes, events, dashboardPrefs, push,
    addons, channels, secrets, audit, usage, limiter, rateLimits, retention, billing, mercadopago,
  };
}
