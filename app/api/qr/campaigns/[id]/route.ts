import { NextRequest, NextResponse } from "next/server";
import { getBaileysManager } from "@/lib/qr/baileysManager";
import { formatDbError, requireDb } from "@/lib/qr/dbHelpers";
import { isRemoteWorkerMode } from "@/lib/qr/runtimeMode";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  _request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params;
    const db = requireDb();

    const [campRes, jobsRes] = await Promise.all([
      (db.from("qr_campaigns") as any).select("*").eq("id", id).maybeSingle(),
      (db.from("qr_campaign_jobs") as any)
        .select("*")
        .eq("campaign_id", id)
        .order("created_at", { ascending: true }),
    ]);

    if (campRes.error) {
      const formatted = formatDbError(campRes.error);
      return NextResponse.json({ error: formatted.message }, { status: formatted.status });
    }
    if (!campRes.data) {
      return NextResponse.json({ error: "Campaign not found." }, { status: 404 });
    }

    let accountLabel: string | null = null;
    let accountStatus: string | null = null;
    if (campRes.data.account_id) {
      const { data: acc } = await (db.from("whatsapp_accounts") as any)
        .select("label,status")
        .eq("id", campRes.data.account_id)
        .maybeSingle();
      accountLabel = acc?.label || null;
      accountStatus = isRemoteWorkerMode()
        ? acc?.status || "disconnected"
        : getBaileysManager().getRuntimeStatus(campRes.data.account_id);
    }

    return NextResponse.json(
      {
        campaign: {
          ...campRes.data,
          account_label: accountLabel,
          account_status: accountStatus,
        },
        jobs: jobsRes.data || [],
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (error: any) {
    return NextResponse.json(
      { error: error?.message || "Failed to load campaign details" },
      { status: error?.status || 500 }
    );
  }
}
