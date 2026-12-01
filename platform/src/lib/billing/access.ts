// Who may SEE and USE the payment screens. SERVER ONLY.
//  - Billing off (no STRIPE_SECRET_KEY): nobody (the app behaves as before Stripe).
//  - Live keys: every member sees them (the actions still require the owner).
//  - TEST keys: only platform admins, unless STRIPE_TEST_OPEN=1, so a real customer on the production site can never
//    be offered a checkout that only accepts test cards.
import { getData } from "../data";
import { billingEnabled, stripeMode, testOpen } from "./stripe";

export async function billingVisibleTo(userId: string): Promise<boolean> {
  if (!billingEnabled()) return false;
  if (stripeMode() === "live" || testOpen()) return true;
  try { return (await getData().platformAdmins.isPlatformAdmin(userId)) === true; } catch { return false; }
}
