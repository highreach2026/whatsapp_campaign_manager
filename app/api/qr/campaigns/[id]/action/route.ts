import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getBaileysManager } from "@/lib/qr/baileysManager";
import { ensureQrRuntimeBootstrapped } from "@/lib/qr/bootstrap";
import { formatDbError, recomputeQrCampaignStats, requireDb } from "@/lib/qr/dbHelpers";
import { isRemoteWorkerMode } from "@/lib/qr/runtimeMode";
import { getQrScheduler } from "@/lib/qr/scheduler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const actionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("pause") }),
  z.object({ action: z.literal("resume") }),
  z.object({ action: z.literal("cancel") }),
  z.object({
    action: z.literal("reschedule"),
    scheduledAt: z.string().datetime({ offset: true }),
  }),
  z.object({ action: z.literal("retry_failed") }),
]);

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    ensureQrRuntimeBootstrapped();
    const { id } = await context.params;
    const input = actionSchema.parse(await request.json());
    const db = requireDb();

    const { data: campaign, error } = await (db.from("qr_campaigns") as any)
      .select("*")
      .eq("id", id)
      .maybeSingle();

    if (error) {
      const formatted = formatDbError(error);
      return NextResponse.json({ error: formatted.message }, { status: formatted.status });
    }
    if (!campaign) {
      return NextResponse.json({ error: "Campaign not found." }, { status: 404 });
    }

    const nowIso = new Date().toISOString();
    const remote = isRemoteWorkerMode();
    const manager = remote ? null : getBaileysManager();

    async function checkAccountConnected(accountId: string | null): Promise<boolean> {
      if (!accountId) return false;
      if (!remote) return manager!.isAccountConnected(accountId);
      const { data: acc } = await (db.from("whatsapp_accounts") as any)
        .select("status")
        .eq("id", accountId)
        .maybeSingle();
      return acc?.status === "connected";
    }

    if (input.action === "pause") {
      if (!["scheduled", "running", "waiting_connection"].includes(campaign.status)) {
        return NextResponse.json(
          { error: `Cannot pause a campaign in "${campaign.status}" state.` },
          { status: 400 }
        );
      }
      await (db.from("qr_campaigns") as any)
        .update({
          status: "paused",
          pause_reason: "Paused by operator.",
          updated_at: nowIso,
        })
        .eq("id", id);
      return NextResponse.json({ ok: true, status: "paused" });
    }

    if (input.action === "resume") {
      if (!["paused", "waiting_connection"].includes(campaign.status)) {
        return NextResponse.json(
          { error: `Cannot resume a campaign in "${campaign.status}" state.` },
          { status: 400 }
        );
      }

      const isFuture = Boolean(
        campaign.scheduled_at && Date.parse(campaign.scheduled_at) > Date.now() + 10_000
      );

      if (isFuture) {
        await (db.from("qr_campaigns") as any)
          .update({
            status: "scheduled",
            pause_reason: null,
            updated_at: nowIso,
          })
          .eq("id", id);
        return NextResponse.json({ ok: true, status: "scheduled" });
      }

      const connected = await checkAccountConnected(campaign.account_id);
      if (!connected) {
        return NextResponse.json(
          { error: "Cannot resume immediately while the WhatsApp account is disconnected. Reconnect the account first." },
          { status: 400 }
        );
      }

      await (db.from("qr_campaigns") as any)
        .update({
          status: "running",
          pause_reason: null,
          started_at: campaign.started_at || nowIso,
          updated_at: nowIso,
        })
        .eq("id", id);

      if (!remote) getQrScheduler().triggerNow();
      return NextResponse.json({ ok: true, status: "running" });
    }

    if (input.action === "cancel") {
      if (["completed", "cancelled"].includes(campaign.status)) {
        return NextResponse.json(
          { error: `Campaign is already ${campaign.status}.` },
          { status: 400 }
        );
      }

      await (db.from("qr_campaign_jobs") as any)
        .update({
          status: "cancelled",
          locked_at: null,
          updated_at: nowIso,
        })
        .eq("campaign_id", id)
        .eq("status", "pending");

      await (db.from("qr_campaigns") as any)
        .update({
          status: "cancelled",
          pause_reason: "Cancelled by operator.",
          completed_at: nowIso,
          updated_at: nowIso,
        })
        .eq("id", id);

      await recomputeQrCampaignStats(id);
      return NextResponse.json({ ok: true, status: "cancelled" });
    }

    if (input.action === "reschedule") {
      if (!["scheduled", "paused", "waiting_connection"].includes(campaign.status)) {
        return NextResponse.json(
          { error: `Only scheduled, paused, or waiting campaigns can be rescheduled (current: ${campaign.status}).` },
          { status: 400 }
        );
      }
      if (Date.parse(input.scheduledAt) <= Date.now()) {
        return NextResponse.json(
          { error: "Scheduled date and time must be in the future." },
          { status: 400 }
        );
      }

      await (db.from("qr_campaigns") as any)
        .update({
          status: "scheduled",
          scheduled_at: input.scheduledAt,
          pause_reason: null,
          updated_at: nowIso,
        })
        .eq("id", id);

      return NextResponse.json({ ok: true, status: "scheduled", scheduledAt: input.scheduledAt });
    }

    // retry_failed
    const { data: failedJobs } = await (db.from("qr_campaign_jobs") as any)
      .select("id")
      .eq("campaign_id", id)
      .eq("status", "failed");

    if (!failedJobs?.length) {
      return NextResponse.json({ error: "There are no failed messages to retry." }, { status: 400 });
    }

    await (db.from("qr_campaign_jobs") as any)
      .update({
        status: "pending",
        attempts: 0,
        next_retry_at: null,
        locked_at: null,
        failed_at: null,
        last_error: null,
        updated_at: nowIso,
      })
      .eq("campaign_id", id)
      .eq("status", "failed");

    const connected = await checkAccountConnected(campaign.account_id);
    const nextStatus = connected ? "running" : "waiting_connection";

    await (db.from("qr_campaigns") as any)
      .update({
        status: nextStatus,
        completed_at: null,
        pause_reason: connected
          ? null
          : "Waiting for WhatsApp account to reconnect before retrying failed messages.",
        updated_at: nowIso,
      })
      .eq("id", id);

    await recomputeQrCampaignStats(id);
    if (connected && !remote) {
      getQrScheduler().triggerNow();
    }

    return NextResponse.json({ ok: true, status: nextStatus, retried: failedJobs.length });
  } catch (error: any) {
    if (error?.name === "ZodError") {
      return NextResponse.json({ error: error.issues?.[0]?.message || "Invalid campaign action" }, { status: 400 });
    }
    return NextResponse.json({ error: error?.message || "Campaign action failed" }, { status: error?.status || 500 });
  }
}
