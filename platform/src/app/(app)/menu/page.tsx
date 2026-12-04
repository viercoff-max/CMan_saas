// Options menu of the Gratis plan (owner/admin). The engine answers Gratis customers with it (lib/menu); the editor
// tries it out in the browser with the same step function, so the preview is exactly what the customer gets.
import { requireAdminPage } from "@/components/guards";
import { PageHeader } from "@/components/ui";
import { getLocale, makeT } from "@/lib/i18n";
import { getData } from "@/lib/data";
import { menuDict } from "@/lib/menu/dict";
import { starterMenu } from "@/lib/menu/schema";
import { MenuEditor } from "./MenuEditor";

export const dynamic = "force-dynamic";

export default async function MenuPage() {
  const s = await requireAdminPage();
  const locale = await getLocale();
  const t = makeT(menuDict, locale);
  const data = getData();
  const [saved, tenant, settings] = await Promise.all([data.menus.get(s.tenantId), data.tenants.get(s.tenantId), data.settings.get(s.tenantId)]);
  const lang = settings.languageDefault === "en" ? "en" : "es";
  const note = "mb-4 rounded-xl border border-line bg-surface px-4 py-3 text-sm text-ink";
  return (
    <>
      <PageHeader title={t("title")} subtitle={t("subtitle")} />
      {tenant && tenant.plan !== "free" && <p className={note} role="note" data-testid="menu-paid">{t("paid")}</p>}
      {!saved && <p className={note} role="note" data-testid="menu-none">{t("none")}</p>}
      <MenuEditor initial={saved?.menu ?? starterMenu(lang, settings.agentName)} lang={lang} />
    </>
  );
}
