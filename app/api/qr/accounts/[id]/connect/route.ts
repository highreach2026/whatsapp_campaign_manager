import { NextRequest, NextResponse } from "next/server";
import { getBaileysManager } from "@/lib/qr/baileysManager";
import { ensureQrRuntimeBootstrapped } from "@/lib/qr/bootstrap";
import { formatDbError, requireDb } from "@/lib/qr/dbHelpers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(
  _request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    ensureQrRuntimeBootstrapped();
    const { id } = await context.params;
    const db = requireDb();

    const { data: row, error } = await (db.from("whatsapp_accounts") as any)
      .select("*")
      .eq("id", id)
      .maybeSingle();

    if (error) {
      const formatted = formatDbError(error);
      return NextResponse.json({ error: formatted.message }, { status: formatted.status });
    }
    if (!row) {
      return NextResponse.json({ error: "WhatsApp account not found." }, { status: 404 });
    }

    const manager = getBaileysManager();
    await manager.connectAccount(id);
    const account = await manager.buildAccountView(row);

    return NextResponse.json({ ok: true, account }, { headers: { "Cache-Control": "no-store" } });
  } catch (error: any) {
    return NextResponse.json({ error: error?.message || "Failed to start WhatsApp connection" }, { status: error?.status || 500 });
  }
}
