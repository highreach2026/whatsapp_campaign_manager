import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { supabaseAdmin } from "@/lib/supabase";
import { getBaileysManager } from "@/lib/qr/baileysManager";
import { ensureQrRuntimeBootstrapped } from "@/lib/qr/bootstrap";
import { formatDbError, requireDb } from "@/lib/qr/dbHelpers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const createAccountSchema = z.object({
  label: z.string().trim().min(2, "Account label must be at least 2 characters").max(60),
});

export async function GET() {
  try {
    ensureQrRuntimeBootstrapped();
    const db = supabaseAdmin();
    if (!db) {
      return NextResponse.json({ accounts: [], unconfigured: true });
    }

    const { data, error } = await (db.from("whatsapp_accounts") as any)
      .select("*")
      .order("created_at", { ascending: true });

    if (error) {
      const formatted = formatDbError(error);
      return NextResponse.json(
        { accounts: [], error: formatted.message, migrationRequired: formatted.migrationRequired },
        { status: formatted.status }
      );
    }

    const manager = getBaileysManager();
    const accounts = await Promise.all((data || []).map((row: any) => manager.buildAccountView(row)));

    return NextResponse.json({ accounts }, { headers: { "Cache-Control": "no-store" } });
  } catch (error: any) {
    return NextResponse.json({ error: error?.message || "Failed to load WhatsApp accounts" }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    ensureQrRuntimeBootstrapped();
    const input = createAccountSchema.parse(await request.json());
    const db = requireDb();

    const { data, error } = await (db.from("whatsapp_accounts") as any)
      .insert({
        label: input.label,
        status: "disconnected",
      })
      .select("*")
      .single();

    if (error) {
      const formatted = formatDbError(error);
      return NextResponse.json({ error: formatted.message }, { status: formatted.status });
    }

    const account = await getBaileysManager().buildAccountView(data);
    return NextResponse.json({ account }, { status: 201 });
  } catch (error: any) {
    if (error?.name === "ZodError") {
      return NextResponse.json({ error: error.issues?.[0]?.message || "Invalid account data" }, { status: 400 });
    }
    return NextResponse.json({ error: error?.message || "Failed to create WhatsApp account" }, { status: error?.status || 500 });
  }
}
