import { supabaseAdmin } from "@/lib/supabase";
import { clampRateLimitSettings, defaultRateLimitSettings } from "./rateLimiter";
import type { QrRateLimitSettings } from "./types";

export async function getQrRateLimitSettings(): Promise<QrRateLimitSettings> {
  const defaults = defaultRateLimitSettings();
  const db = supabaseAdmin();
  if (!db) return defaults;

  const { data, error } = await (db.from("qr_settings") as any)
    .select("min_delay_ms,max_delay_ms,max_per_minute,max_per_hour,max_campaign_batch,max_retries")
    .eq("id", "default")
    .maybeSingle();

  if (error || !data) return defaults;
  return clampRateLimitSettings(data);
}

export async function saveQrRateLimitSettings(
  input: Partial<QrRateLimitSettings>
): Promise<QrRateLimitSettings> {
  const clamped = clampRateLimitSettings(input);
  const db = supabaseAdmin();
  if (!db) {
    throw new Error("Supabase database connection is not configured.");
  }

  const { error } = await (db.from("qr_settings") as any).upsert(
    {
      id: "default",
      ...clamped,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "id" }
  );

  if (error) throw error;
  return clamped;
}
