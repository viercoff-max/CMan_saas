// /contacto: "Contactar con un agente de ventas". The request is stored for the platform console (/platform/sales).
import type { Metadata } from "next";
import { getLocale } from "@/lib/i18n";
import { contactSales } from "@/lib/platform/content";
import { publicMetadata } from "@/lib/platform/seo";
import { ContactForm } from "./ContactForm";

export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
  const c = contactSales[await getLocale()];
  return publicMetadata({ title: c.metaTitle, description: c.metaDescription });
}

const PLANS = new Set(["free", "basic", "pro", "business"]);

export default async function ContactPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const locale = await getLocale();
  const c = contactSales[locale];
  const raw = (await searchParams).plan;
  const plan = typeof raw === "string" && PLANS.has(raw) ? raw : "";
  return (
    <div className="mx-auto grid max-w-6xl gap-10 px-5 py-12 md:grid-cols-[0.8fr_1.2fr] md:px-10 md:py-16">
      <div>
        <h1 className="text-4xl font-extrabold leading-tight tracking-tight text-ink md:text-5xl">{c.title}</h1>
        <p className="mt-4 text-lg text-muted">{c.lead}</p>
      </div>
      <ContactForm c={c} locale={locale} plan={plan} />
    </div>
  );
}
