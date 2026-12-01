// The owner's AI cost of the month: the same formula as the platform console (lib/platform/ai-cost.ts), fed with THIS
// tenant's rows only (usage.get + usage.byModel are tenant-scoped) and the platform price list (platform-level table,
// no tenant data). Without a price list it falls back exactly like the console.
import { getData } from "@/lib/data";
import type { ModelPrice } from "@/lib/data/types";
import { tenantMonthCost } from "@/lib/platform/ai-cost";

export async function loadOwnCost(tenantId: string): Promise<number> {
  const data = getData();
  const [u, models, prices] = await Promise.all([
    data.usage.get(tenantId),
    data.usage.byModel(tenantId).catch(() => []),
    data.platform.modelPrices().catch((): ModelPrice[] | null => null),
  ]);
  return tenantMonthCost(u, models, prices).cost;
}
