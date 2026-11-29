// Messenger webhook for businesses that use THEIR OWN Meta app: /api/webhooks/messenger/<webhookId>.
// Handshake + signed messages, tenant-pinned: see lib/channels/meta-own.ts. Never logs secrets or message text.
import { ownMetaWebhookHandlers } from "@/lib/channels/meta-own";

export const dynamic = "force-dynamic";

const h = ownMetaWebhookHandlers("messenger");
export async function GET(req: Request, ctx: { params: Promise<{ webhookId: string }> }) { return h.GET(req, ctx); }
export async function POST(req: Request, ctx: { params: Promise<{ webhookId: string }> }) { return h.POST(req, ctx); }
