import type { QrContact } from "./types";

const VARIABLE_REGEX = /\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g;

export const STANDARD_TEMPLATE_VARIABLES = ["name", "phone", "company", "city"] as const;

/**
 * Extracts unique variable names in order of first appearance (lowercased).
 * Example: "Hi {{name}}, welcome to {{company}}!" -> ["name", "company"]
 */
export function extractTemplateVariables(body: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const text = String(body || "");
  let match: RegExpExecArray | null;
  const regex = new RegExp(VARIABLE_REGEX.source, "g");
  while ((match = regex.exec(text)) !== null) {
    const key = match[1].trim().toLowerCase();
    if (key && !seen.has(key)) {
      seen.add(key);
      found.push(key);
    }
  }
  return found;
}

/**
 * Resolves a single variable key from a contact record (standard fields + custom_fields).
 */
export function resolveContactVariable(
  contact: Partial<QrContact> | Record<string, any> | null | undefined,
  rawKey: string
): string {
  if (!contact) return "";
  const key = rawKey.trim().toLowerCase();

  if (key === "name") return String(contact.name ?? "").trim();
  if (key === "phone") return String(contact.phone ?? "").trim();
  if (key === "company") return String(contact.company ?? "").trim();
  if (key === "city") return String(contact.city ?? "").trim();

  const custom = (contact as any).custom_fields;
  if (custom && typeof custom === "object") {
    if (custom[rawKey] !== undefined && custom[rawKey] !== null) {
      return String(custom[rawKey]).trim();
    }
    for (const [k, v] of Object.entries(custom)) {
      if (k.toLowerCase() === key && v !== undefined && v !== null) {
        return String(v).trim();
      }
    }
  }

  return "";
}

export interface RenderTemplateResult {
  rendered: string;
  missingVariables: string[];
}

/**
 * Renders a CRM WhatsApp template against a contact.
 * Preserves emojis, formatting (*bold*, _italic_), newlines, and links verbatim.
 */
export function renderQrTemplate(
  body: string,
  contact: Partial<QrContact> | Record<string, any> | null | undefined,
  options?: { fallbackForMissing?: string }
): RenderTemplateResult {
  const missingSet = new Set<string>();
  const fallback = options?.fallbackForMissing;

  const rendered = String(body || "").replace(VARIABLE_REGEX, (fullMatch, rawKey: string) => {
    const val = resolveContactVariable(contact, rawKey);
    if (val) return val;
    const normalizedKey = rawKey.trim().toLowerCase();
    missingSet.add(normalizedKey);
    return fallback !== undefined ? fallback : fullMatch;
  });

  return {
    rendered,
    missingVariables: Array.from(missingSet),
  };
}

export const SAMPLE_PREVIEW_CONTACT: Partial<QrContact> = {
  name: "Aarav Sharma",
  phone: "919876543210",
  company: "Acme Digital",
  city: "Bengaluru",
  custom_fields: {
    offer: "SAVE20",
    plan: "Growth",
  },
};
