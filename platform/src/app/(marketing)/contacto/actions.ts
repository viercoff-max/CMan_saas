"use server";
// Public "contact sales" form. Anyone can call it, so: honeypot field, 5 requests per hour per client IP (hashed key,
// the IP itself is never stored), zod + the data layer's CHECK-like validation, explicit consent. Nothing personal is
// logged. The request lands in the platform console (/platform/sales).
import { headers } from "next/headers";
import { z } from "zod";
import { getData } from "@/lib/data";
import { DataValidationError } from "@/lib/data/errors";
import { clientIp } from "@/lib/security/client-ip";
import { hashKey, hit } from "@/lib/security/rate-limit";

export type ContactState = { status: "idle" | "done" | "invalid" | "consent" | "rate" | "unknown" };

const Input = z.object({
  name: z.string().trim().min(1).max(120),
  company: z.string().trim().max(160).default(""),
  email: z.string().trim().max(254),
  phone: z.string().trim().max(40).default(""),
  companySize: z.enum(["", "small", "mid", "large"]).catch(""),
  plan: z.enum(["", "free", "basic", "pro", "business"]).catch(""),
  message: z.string().trim().max(2000).default(""),
  locale: z.enum(["es", "en"]).catch("es"),
});

export async function submitContact(_prev: ContactState, form: FormData): Promise<ContactState> {
  const str = (k: string) => String(form.get(k) ?? "");
  // Honeypot: real people never see or fill this field. Pretend success so bots learn nothing.
  if (str("website").trim()) return { status: "done" };
  const p = Input.safeParse({
    name: str("name"), company: str("company"), email: str("email"), phone: str("phone"),
    companySize: str("companySize"), plan: str("plan"), message: str("message"), locale: str("locale"),
  });
  if (!p.success) return { status: "invalid" };
  if (form.get("consent") !== "on") return { status: "consent" };

  const ip = clientIp(await headers());
  const limit = await hit(hashKey("contact-sales", ip), 5, 60 * 60 * 1000);
  if (!limit.ok) return { status: "rate" };

  try {
    await getData().salesLeads.create(p.data);
    return { status: "done" };
  } catch (e) {
    if (e instanceof DataValidationError) return { status: "invalid" };
    console.error("[contact] request not stored");
    return { status: "unknown" };
  }
}
