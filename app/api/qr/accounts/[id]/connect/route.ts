import { NextRequest, NextResponse } from "next/server";
import { getBaileysManager } from "@/lib/qr/baileysManager";
import { ensureQrRuntimeBootstrapped } from "@/lib/qr/bootstrap";
import { formatDbError, requireDb } from "@/lib/qr/dbHelpers";
import { isRemoteWorkerMode } from "@/lib/qr/runtimeMode";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(
  _request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const remote = isRemoteWorkerMode();
    if (!remote) ensureQrRuntimeBootstrapped();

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

    if (remote) {
      const { error: upErr } = await (db.from("whatsapp_accounts") as any)
        .update({
          desired_action: "connect",
          status: "connecting",
          qr_data_url: null,
          qr_generated_at: null,
          last_error: null,
          updated_at: new Date().toISOString(),
        })
        .eq("id", id);

      if (upErr) {
        if (String(upErr.message || "").includes("desired_action")) {
          return NextResponse.json(
            {
              error:
                "Run supabase/qr_vercel_daemon_upgrade.sql in your Supabase SQL Editor to enable Vercel Daemon QR pairing.",
            },
            { status: 503 }
          );
        }
        return NextResponse.json({ error: upErr.message }, { status: 500 });
      }

      return NextResponse.json(
        { ok: true, queuedForWorker: true },
        { headers: { "Cache-Control": "no-store" } }
      );
    }

    const manager = getBaileysManager();
    await manager.connectAccount(id);
    const account = await manager.buildAccountView(row);

    return NextResponse.json({ ok: true, account }, { headers: { "Cache-Control": "no-store" } });
  } catch (error: any) {
    return NextResponse.json({ error: error?.message || "Failed to start WhatsApp connection" }, { status: error?.status || 500 });
  }
}
