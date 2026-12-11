import { supabaseAdmin } from "@/lib/supabase";

/**
 * Checks whether a Supabase/PostgREST error indicates the QR upgrade migration
 * (`supabase/qr_baileys_upgrade.sql`) has not been applied yet.
 */
export function isMissingQrTableError(error: any): boolean {
  const msg = String(error?.message || error || "").toLowerCase();
  const code = String(error?.code || "");
  return (
    code === "42P01" ||
    code === "PGRST205" ||
    msg.includes("does not exist") ||
    msg.includes("could not find the table") ||
    msg.includes("schema cache")
  );
}

export function formatDbError(error: any): { message: string; status: number; migrationRequired?: boolean } {
  if (isMissingQrTableError(error)) {
    return {
      message:
        "QR upgrade database tables are not created yet. Run supabase/qr_baileys_upgrade.sql in your Supabase SQL Editor.",
      status: 503,
      migrationRequired: true,
    };
  }
  return {
    message: error?.message || "Database error",
    status: 500,
  };
}

export function requireDb() {
  const db = supabaseAdmin();
  if (!db) {
    throw Object.assign(
      new Error(
        "Supabase database connection is not configured. Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in .env.local."
      ),
      { status: 400 }
    );
  }
  return db;
}

/**
 * Recomputes accurate aggregate counts on a `qr_campaigns` row directly from `qr_campaign_jobs`.
 */
export async function recomputeQrCampaignStats(campaignId: string): Promise<void> {
  const db = supabaseAdmin();
  if (!db) return;

  const { data: jobs, error } = await (db.from("qr_campaign_jobs") as any)
    .select("status")
    .eq("campaign_id", campaignId);

  if (error || !Array.isArray(jobs)) return;

  const totalCount = jobs.length;
  const pendingCount = jobs.filter((j: any) => j.status === "pending" || j.status === "sending").length;
  const deliveredCount = jobs.filter((j: any) => j.status === "delivered" || j.status === "read").length;
  const readCount = jobs.filter((j: any) => j.status === "read").length;
  const sentCount = jobs.filter((j: any) =>
    j.status === "sent" || j.status === "delivered" || j.status === "read"
  ).length;
  const failedCount = jobs.filter((j: any) => j.status === "failed").length;
  const skippedCount = jobs.filter((j: any) => j.status === "skipped").length;

  const { data: campaign } = await (db.from("qr_campaigns") as any)
    .select("status, started_at")
    .eq("id", campaignId)
    .maybeSingle();

  const update: Record<string, any> = {
    total_count: totalCount,
    pending_count: pendingCount,
    sent_count: sentCount,
    delivered_count: deliveredCount,
    read_count: readCount,
    failed_count: failedCount,
    skipped_count: skippedCount,
    updated_at: new Date().toISOString(),
  };

  if (campaign && campaign.status === "running" && pendingCount === 0) {
    if (sentCount === 0 && failedCount > 0) {
      update.status = "failed";
    } else if (failedCount > 0) {
      update.status = "completed_with_errors";
    } else {
      update.status = "completed";
    }
    update.completed_at = new Date().toISOString();
    update.pause_reason = null;
  }

  await (db.from("qr_campaigns") as any).update(update).eq("id", campaignId);
}
