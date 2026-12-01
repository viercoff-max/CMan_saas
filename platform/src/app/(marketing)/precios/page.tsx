// Plans. Stripe billing OFF (no STRIPE_SECRET_KEY): as before, every paid plan is quoted by a sales agent (/contacto)
// and nothing is charged from this site. Billing ON: Pro shows its real Stripe price and "Crear cuenta y suscribirme"
// (sign up, then pay from "Plan y uso"); Negocio is still quoted by a sales agent. Gratis never has a sales button.
import type { Metadata } from "next";
import { getLocale } from "@/lib/i18n";
import { Card, LinkButton } from "@/components/ui";
import { pricing } from "@/lib/platform/content";
import { publicMetadata } from "@/lib/platform/seo";
import { getProPrice, stripeMode, testOpen } from "@/lib/billing/stripe";
import { priceLine } from "@/lib/billing/format";

export async function generateMetadata(): Promise<Metadata> {
  const c = pricing[await getLocale()];
  return publicMetadata({ title: c.metaTitle, description: c.metaDescription });
}

export default async function PricingPage() {
  const locale = await getLocale();
  const c = pricing[locale];
  // null when Stripe is off, not configured or unreachable: then Pro looks as before. With TEST keys the public site never
  // offers payment (unless STRIPE_TEST_OPEN=1): a real visitor must not be sent to a checkout that only takes test cards.
  const proPrice = stripeMode() === "test" && !testOpen() ? null : await getProPrice();
  return (
    <div className="mx-auto max-w-6xl px-4 py-10 md:px-8 md:py-14">
      <h1 className="text-3xl font-bold tracking-tight text-ink md:text-4xl">{c.title}</h1>
      <p className="mt-3 max-w-2xl text-base text-muted">{proPrice ? c.leadBilling : c.lead}</p>
      <ul className="mt-8 grid gap-4 md:grid-cols-3">
        {c.plans.map((p) => {
          const payPro = p.id === "pro" && !!proPrice;
          return (
            <li key={p.name}>
              <Card className="flex h-full flex-col">
                <h2 className="text-xl font-semibold text-ink">{p.name}</h2>
                <p className="mt-1 text-sm text-muted">{p.for}</p>
                {payPro && proPrice && <p className="mt-2 text-lg font-semibold text-ink" data-testid="pro-price">{priceLine(proPrice, locale)}</p>}
                {p.id !== "free" && (
                  <div className="mt-4">
                    {payPro ? <LinkButton href="/signup?next=/billing">{c.subscribeCta}</LinkButton> : <LinkButton href={`/contacto?plan=${p.id}`}>{c.salesCta}</LinkButton>}
                  </div>
                )}
                <ul className="mt-4 flex-1 space-y-2 text-sm text-ink">
                  {p.items.map((i) => (
                    <li key={i} className="flex gap-2"><span aria-hidden="true" className="text-brand">✓</span>{i}</li>
                  ))}
                </ul>
                {!payPro && (
                  <div className="mt-6"><LinkButton href="/signup" variant={p.id === "free" ? "primary" : "secondary"}>{c.cta}</LinkButton></div>
                )}
              </Card>
            </li>
          );
        })}
      </ul>
      <p className="mt-6 text-sm text-muted">{c.note}</p>
    </div>
  );
}
