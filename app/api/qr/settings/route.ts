import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { QR_SAFETY_BOUNDS } from "@/lib/qr/rateLimiter";
import { getQrRateLimitSettings, saveQrRateLimitSettings } from "@/lib/qr/settingsStore";
import { formatDbError } from "@/lib/qr/dbHelpers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const settingsSchema = z.object({
  min_delay_ms: z.number().int(),
  max_delay_ms: z.number().int(),
  max_per_minute: z.number().int(),
  max_per_hour: z.number().int(),
  max_campaign_batch: z.number().int(),
  max_retries: z.number().int(),
});

export async function GET() {
  try {
    const settings = await getQrRateLimitSettings();
    return NextResponse.json(
      { settings, bounds: QR_SAFETY_BOUNDS },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (error: any) {
    return NextResponse.json({ error: error?.message || "Failed to load settings" }, { status: 500 });
  }
}

export async function PATCH(request: NextRequest) {
  try {
    const input = settingsSchema.parse(await request.json());
    const saved = await saveQrRateLimitSettings(input);
    return NextResponse.json({ settings: saved, bounds: QR_SAFETY_BOUNDS });
  } catch (error: any) {
    if (error?.name === "ZodError") {
      return NextResponse.json({ error: error.issues?.[0]?.message || "Invalid settings" }, { status: 400 });
    }
    const formatted = formatDbError(error);
    return NextResponse.json({ error: formatted.message }, { status: formatted.status });
  }
}
