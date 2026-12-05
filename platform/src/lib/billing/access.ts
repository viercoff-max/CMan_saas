// Who may SEE and USE the payment screens. SERVER ONLY. Works for the active provider (BILLING_PROVIDER):
//  - Billing off (no provider, or its credentials missing): nobody (the app behaves as before payments).
//  - Live mode (Stripe sk_live_; Mercado Pago MP_LIVE=1): every member sees them (the actions still require the owner).
//  - Test mode: only platform admins, unless STRIPE_TEST_OPEN=1 (Stripe) / BILLING_TEST_OPEN=1 (Mercado Pago),
//    so a real customer on the production site can never be offered a checkout that only accepts test cards.
import { getData } from "../data";
import { mpEnabled, mpMode, mpTestOpen } from "./mercadopago";
import { billingProvider } from "./provider";
import { billingEnabled, stripeMode, testOpen } from "./stripe";

export async function billingVisibleTo(userId: string): Promise<boolean> {
  const p = billingProvider();
  if (p === "stripe") {
    if (!billingEnabled()) return false;
    if (stripeMode() === "live" || testOpen()) return true;
  } else if (p === "mercadopago") {
    if (!mpEnabled()) return false;
    if (mpMode() === "live" || mpTestOpen()) return true;
  } else return false;
  try { return (await getData().platformAdmins.isPlatformAdmin(userId)) === true; } catch { return false; }
}
