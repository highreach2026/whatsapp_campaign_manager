import { NextRequest, NextResponse } from "next/server";
import { getBaileysManager } from "@/lib/qr/baileysManager";
import { requireDb } from "@/lib/qr/dbHelpers";
import { isRemoteWorkerMode } from "@/lib/qr/runtimeMode";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(
  _request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params;
    const db = requireDb();
    const { data: row } = await (db.from("whatsapp_accounts") as any)
      .select("*")
      .eq("id", id)
      .maybeSingle();

    if (!row) {
      return NextResponse.json({ error: "WhatsApp account not found." }, { status: 404 });
    }

    if (isRemoteWorkerMode()) {
      const { error: upErr } = await (db.from("whatsapp_accounts") as any)
        .update({
          desired_action: "logout",
          status: "disconnected",
          qr_data_url: null,
          qr_generated_at: null,
          last_error: null,
          updated_at: new Date().toISOString(),
        })
        .eq("id", id);

      if (upErr) return NextResponse.json({ error: upErr.message }, { status: 500 });
      return NextResponse.json({ ok: true, queuedForWorker: true });
    }

    const manager = getBaileysManager();
    await manager.logoutAccount(id);
    const account = await manager.buildAccountView({
      ...row,
      phone_number: null,
      push_name: null,
      session_exists: false,
    });

    return NextResponse.json({ ok: true, account });
  } catch (error: any) {
    return NextResponse.json({ error: error?.message || "Failed to log out account" }, { status: error?.status || 500 });
  }
}
