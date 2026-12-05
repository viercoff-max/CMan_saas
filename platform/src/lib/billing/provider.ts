// Which payment provider is on. BILLING_PROVIDER=mercadopago | stripe; anything else (default: empty) = billing OFF and
// the app behaves as before payments ("Contactar con un agente de ventas", no payment buttons).
// Owner decision 2026-12-04: Stripe is turned off and kept in the code; Mercado Pago is the provider to use.
// No imports: safe anywhere on the server.
export type BillingProvider = "mercadopago" | "stripe";
type Env = Record<string, string | undefined>;

export function billingProvider(env: Env = process.env): BillingProvider | null {
  const v = (env.BILLING_PROVIDER ?? "").trim().toLowerCase();
  return v === "mercadopago" || v === "stripe" ? v : null;
}
