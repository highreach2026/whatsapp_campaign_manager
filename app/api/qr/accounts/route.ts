import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { supabaseAdmin } from "@/lib/supabase";
import { getBaileysManager } from "@/lib/qr/baileysManager";
import { ensureQrRuntimeBootstrapped } from "@/lib/qr/bootstrap";
import { formatDbError, requireDb } from "@/lib/qr/dbHelpers";
import { isRemoteWorkerMode } from "@/lib/qr/runtimeMode";
import type { QrAccountView } from "@/lib/qr/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const createAccountSchema = z.object({
  label: z.string().trim().min(2, "Account label must be at least 2 characters").max(60),
});

function buildRemoteAccountView(row: any): QrAccountView {
  const status = row.status === "connected" || row.status === "connecting" ? row.status : "disconnected";
  return {
    id: row.id,
    label: row.label,
    status,
    phoneNumber: row.phone_number ?? null,
    pushName: row.push_name ?? null,
    sessionExists: Boolean(row.session_exists),
    qrDataUrl: status === "connecting" ? row.qr_data_url ?? null : null,
    qrGeneratedAt: status === "connecting" ? row.qr_generated_at ?? null : null,
    lastConnectedAt: row.last_connected_at ?? null,
    lastDisconnectedAt: row.last_disconnected_at ?? null,
    lastError: row.last_error ?? null,
    createdAt: row.created_at,
  };
}

export async function GET() {
  try {
    const remote = isRemoteWorkerMode();
    if (!remote) ensureQrRuntimeBootstrapped();

    const db = supabaseAdmin();
    if (!db) {
      return NextResponse.json({
        accounts: [],
        unconfigured: true,
        workerMode: remote ? "remote" : "local",
        workerOnline: !remote,
      });
    }

    const { data, error } = await (db.from("whatsapp_accounts") as any)
      .select("*")
      .order("created_at", { ascending: true });

    if (error) {
      const formatted = formatDbError(error);
      return NextResponse.json(
        {
          accounts: [],
          error: formatted.message,
          migrationRequired: formatted.migrationRequired,
          workerMode: remote ? "remote" : "local",
          workerOnline: !remote,
        },
        { status: formatted.status }
      );
    }

    let workerOnline = !remote;
    let workerLastHeartbeat: string | null = null;
    if (remote) {
      const { data: hb } = await (db.from("qr_worker_status") as any)
        .select("last_heartbeat_at")
        .eq("id", "default")
        .maybeSingle();
      if (hb?.last_heartbeat_at) {
        workerLastHeartbeat = hb.last_heartbeat_at;
        const ageMs = Date.now() - Date.parse(hb.last_heartbeat_at);
        workerOnline = Number.isFinite(ageMs) && ageMs < 45_000;
      }
    }

    const accounts = remote
      ? (data || []).map((row: any) => buildRemoteAccountView(row))
      : await Promise.all((data || []).map((row: any) => getBaileysManager().buildAccountView(row)));

    return NextResponse.json(
      {
        accounts,
        workerMode: remote ? "remote" : "local",
        workerOnline,
        workerLastHeartbeat,
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (error: any) {
    return NextResponse.json({ error: error?.message || "Failed to load WhatsApp accounts" }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const remote = isRemoteWorkerMode();
    if (!remote) ensureQrRuntimeBootstrapped();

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

    const account = remote
      ? buildRemoteAccountView(data)
      : await getBaileysManager().buildAccountView(data);
    return NextResponse.json({ account }, { status: 201 });
  } catch (error: any) {
    if (error?.name === "ZodError") {
      return NextResponse.json({ error: error.issues?.[0]?.message || "Invalid account data" }, { status: 400 });
    }
    return NextResponse.json({ error: error?.message || "Failed to create WhatsApp account" }, { status: error?.status || 500 });
  }
}
