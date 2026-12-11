import { NextRequest, NextResponse } from "next/server";
import { getBaileysManager } from "@/lib/qr/baileysManager";
import { formatDbError, requireDb } from "@/lib/qr/dbHelpers";
import { isRemoteWorkerMode } from "@/lib/qr/runtimeMode";
import { deleteSupabaseSession } from "@/lib/qr/supabaseAuthState";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function DELETE(
  _request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params;
    const db = requireDb();

    if (isRemoteWorkerMode()) {
      await deleteSupabaseSession(id).catch(() => {});
    } else {
      await getBaileysManager().removeAccountRuntime(id);
    }

    const { error } = await (db.from("whatsapp_accounts") as any).delete().eq("id", id);
    if (error) {
      const formatted = formatDbError(error);
      return NextResponse.json({ error: formatted.message }, { status: formatted.status });
    }

    return NextResponse.json({ ok: true });
  } catch (error: any) {
    return NextResponse.json({ error: error?.message || "Failed to delete account" }, { status: error?.status || 500 });
  }
}
