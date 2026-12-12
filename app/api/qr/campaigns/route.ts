import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { supabaseAdmin } from "@/lib/supabase";
import { normalizePhone, looksLikePhone } from "@/lib/phone";
import { getBaileysManager } from "@/lib/qr/baileysManager";
import { ensureQrRuntimeBootstrapped } from "@/lib/qr/bootstrap";
import { formatDbError, recomputeQrCampaignStats, requireDb } from "@/lib/qr/dbHelpers";
import { clampBatchBreakSettings, clampRateLimitSettings } from "@/lib/qr/rateLimiter";
import { isRemoteWorkerMode } from "@/lib/qr/runtimeMode";
import { getQrScheduler } from "@/lib/qr/scheduler";
import { getQrRateLimitSettings } from "@/lib/qr/settingsStore";
import { renderQrTemplate } from "@/lib/qr/templateEngine";
import type { QrDashboardSummary } from "@/lib/qr/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const createCampaignSchema = z.object({
  name: z.string().trim().min(2, "Campaign name must be at least 2 characters").max(120),
  accountId: z.string().uuid("Select a WhatsApp QR account"),
  templateId: z.string().uuid("Select a saved template"),
  contactIds: z.array(z.string().uuid()).optional().default([]),
  groupIds: z.array(z.string().uuid()).optional().default([]),
  scheduledAt: z.string().datetime({ offset: true }).nullable().optional(),
  missingVariableMode: z.enum(["skip", "blank"]).optional().default("skip"),
  delayMinMs: z.number().int().optional(),
  delayMaxMs: z.number().int().optional(),
  maxPerMinute: z.number().int().optional(),
  maxRetries: z.number().int().optional(),
  batchBreakEvery: z.number().int().min(0).max(100).nullable().optional(),
  batchBreakMinSec: z.number().int().min(30).max(1800).nullable().optional(),
  batchBreakMaxSec: z.number().int().min(30).max(3600).nullable().optional(),
});

export async function GET() {
  try {
    ensureQrRuntimeBootstrapped();
    const db = supabaseAdmin();
    if (!db) {
      return NextResponse.json({
        campaigns: [],
        summary: null,
        unconfigured: true,
      });
    }

    const [campaignsRes, accountsRes, contactsRes] = await Promise.all([
      (db.from("qr_campaigns") as any)
        .select("*")
        .order("created_at", { ascending: false })
        .limit(100),
      (db.from("whatsapp_accounts") as any).select("id,label,status"),
      (db.from("contacts") as any).select("id,opt_in,opted_out_at"),
    ]);

    if (campaignsRes.error) {
      const formatted = formatDbError(campaignsRes.error);
      return NextResponse.json(
        {
          campaigns: [],
          summary: null,
          error: formatted.message,
          migrationRequired: formatted.migrationRequired,
        },
        { status: formatted.status }
      );
    }

    const remote = isRemoteWorkerMode();
    const manager = remote ? null : getBaileysManager();
    const accountMap = new Map<string, { label: string; status: string }>();
    for (const acc of accountsRes.data || []) {
      accountMap.set(acc.id, {
        label: acc.label,
        status: remote ? acc.status || "disconnected" : manager!.getRuntimeStatus(acc.id),
      });
    }

    const campaigns = (campaignsRes.data || []).map((c: any) => {
      const acc = c.account_id ? accountMap.get(c.account_id) : null;
      return {
        ...c,
        account_label: acc?.label || null,
        account_status: acc?.status || null,
      };
    });

    const allContacts = contactsRes.data || [];
    const summary: QrDashboardSummary = {
      totalContacts: allContacts.length,
      optedInContacts: allContacts.filter((c: any) => c.opt_in === true && !c.opted_out_at).length,
      totalCampaigns: campaigns.length,
      activeCampaigns: campaigns.filter((c: any) =>
        c.status === "running" || c.status === "waiting_connection"
      ).length,
      scheduledCampaigns: campaigns.filter((c: any) => c.status === "scheduled").length,
      messagesSent: campaigns.reduce((sum: number, c: any) => sum + (c.sent_count || 0), 0),
      verifiedDelivered: campaigns.reduce((sum: number, c: any) => sum + (c.delivered_count || 0), 0),
      verifiedRead: campaigns.reduce((sum: number, c: any) => sum + (c.read_count || 0), 0),
      failedMessages: campaigns.reduce((sum: number, c: any) => sum + (c.failed_count || 0), 0),
      pendingMessages: campaigns.reduce((sum: number, c: any) => sum + (c.pending_count || 0), 0),
      skippedMessages: campaigns.reduce((sum: number, c: any) => sum + (c.skipped_count || 0), 0),
    };

    return NextResponse.json(
      { campaigns, summary },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (error: any) {
    return NextResponse.json({ error: error?.message || "Failed to load QR campaigns" }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    ensureQrRuntimeBootstrapped();
    const input = createCampaignSchema.parse(await request.json());

    if (!input.contactIds.length && !input.groupIds.length) {
      return NextResponse.json(
        { error: "Select at least one opted-in contact or contact group." },
        { status: 400 }
      );
    }

    const db = requireDb();
    const manager = getBaileysManager();
    const globalSettings = await getQrRateLimitSettings();

    // 1. Validate account exists and check connection for immediate sends.
    const { data: account, error: accErr } = await (db.from("whatsapp_accounts") as any)
      .select("id,label,status")
      .eq("id", input.accountId)
      .maybeSingle();

    if (accErr) {
      const formatted = formatDbError(accErr);
      return NextResponse.json({ error: formatted.message }, { status: formatted.status });
    }
    if (!account) {
      return NextResponse.json({ error: "Selected WhatsApp account was not found." }, { status: 404 });
    }

    const isScheduledForFuture = Boolean(
      input.scheduledAt && Date.parse(input.scheduledAt) > Date.now() + 10_000
    );

    const remote = isRemoteWorkerMode();
    const isConnected = remote
      ? account.status === "connected"
      : manager.isAccountConnected(account.id);

    if (!isScheduledForFuture && !isConnected) {
      return NextResponse.json(
        {
          error: `WhatsApp account "${account.label}" is not connected. Scan its QR code first, or schedule the campaign for later.`,
        },
        { status: 400 }
      );
    }

    // 2. Load CRM template snapshot.
    const { data: template, error: tplErr } = await (db.from("qr_templates") as any)
      .select("*")
      .eq("id", input.templateId)
      .maybeSingle();

    if (tplErr) {
      const formatted = formatDbError(tplErr);
      return NextResponse.json({ error: formatted.message }, { status: formatted.status });
    }
    if (!template) {
      return NextResponse.json({ error: "Selected template was not found." }, { status: 404 });
    }

    // 3. Resolve deduplicated contact IDs from explicit contacts + selected groups.
    const mergedContactIds = new Set<string>(input.contactIds);
    if (input.groupIds.length) {
      const { data: members, error: memErr } = await (db.from("contact_group_members") as any)
        .select("contact_id")
        .in("group_id", input.groupIds);
      if (memErr) {
        const formatted = formatDbError(memErr);
        return NextResponse.json({ error: formatted.message }, { status: formatted.status });
      }
      for (const m of members || []) {
        if (m.contact_id) mergedContactIds.add(m.contact_id);
      }
    }

    if (!mergedContactIds.size) {
      return NextResponse.json(
        { error: "No contacts found in the selected audience or groups." },
        { status: 400 }
      );
    }

    // Chunk .in("id", ...) into 100-UUID batches so PostgREST/Warp URL headers never overflow.
    const allIds = Array.from(mergedContactIds);
    const rawContacts: any[] = [];
    for (let i = 0; i < allIds.length; i += 100) {
      const idChunk = allIds.slice(i, i + 100);
      const { data: chunkData, error: cErr } = await (db.from("contacts") as any)
        .select("id,phone,name,company,city,custom_fields,opt_in,opted_out_at")
        .in("id", idChunk);
      if (cErr) throw new Error(cErr.message);
      if (Array.isArray(chunkData)) rawContacts.push(...chunkData);
    }

    // Hard compliance gate + strict phone deduplication (prevents duplicate sends).
    const dedupedEligible: any[] = [];
    const seenPhones = new Set<string>();
    let excludedOptOut = 0;

    for (const c of rawContacts || []) {
      if (c.opt_in !== true || c.opted_out_at) {
        excludedOptOut++;
        continue;
      }
      const phone = normalizePhone(c.phone);
      if (!looksLikePhone(phone) || seenPhones.has(phone)) continue;
      seenPhones.add(phone);
      dedupedEligible.push({ ...c, normalizedPhone: phone });
    }

    if (!dedupedEligible.length) {
      return NextResponse.json(
        { error: "No eligible opted-in contacts in this selection." },
        { status: 400 }
      );
    }

    if (dedupedEligible.length > globalSettings.max_campaign_batch) {
      return NextResponse.json(
        {
          error: `Conservative safety limit allows up to ${globalSettings.max_campaign_batch} recipients per campaign (selected ${dedupedEligible.length}). Split into smaller batches or adjust limits within safe bounds in Rate Limits.`,
        },
        { status: 400 }
      );
    }

    // Clamp campaign-level rate limits inside server safety bounds.
    const clampedLimits = clampRateLimitSettings({
      min_delay_ms: input.delayMinMs ?? globalSettings.min_delay_ms,
      max_delay_ms: input.delayMaxMs ?? globalSettings.max_delay_ms,
      max_per_minute: input.maxPerMinute ?? globalSettings.max_per_minute,
      max_per_hour: globalSettings.max_per_hour,
      max_campaign_batch: globalSettings.max_campaign_batch,
      max_retries: input.maxRetries ?? globalSettings.max_retries,
    });

    const clampedBatchBreak = clampBatchBreakSettings({
      batch_break_every: input.batchBreakEvery,
      batch_break_min_sec: input.batchBreakMinSec,
      batch_break_max_sec: input.batchBreakMaxSec,
    });

    const maxAttempts = clampedLimits.max_retries + 1;
    const preparedJobs: any[] = [];
    let pendingCount = 0;
    let skippedCount = 0;

    for (const contact of dedupedEligible) {
      const rendered = renderQrTemplate(template.body, contact, {
        fallbackForMissing: input.missingVariableMode === "blank" ? "" : undefined,
      });

      if (input.missingVariableMode === "skip" && rendered.missingVariables.length > 0) {
        skippedCount++;
        preparedJobs.push({
          contact_id: contact.id,
          account_id: account.id,
          phone: contact.normalizedPhone,
          contact_name: contact.name || null,
          rendered_body: rendered.rendered,
          status: "skipped",
          max_attempts: maxAttempts,
          last_error: `Skipped: missing template variable(s) ${rendered.missingVariables.join(", ")}`,
        });
      } else {
        pendingCount++;
        preparedJobs.push({
          contact_id: contact.id,
          account_id: account.id,
          phone: contact.normalizedPhone,
          contact_name: contact.name || null,
          rendered_body: rendered.rendered,
          status: "pending",
          max_attempts: maxAttempts,
        });
      }
    }

    if (pendingCount === 0) {
      return NextResponse.json(
        {
          error:
            "All selected contacts are missing required template variables. Fill the missing contact fields or choose blank fallback.",
        },
        { status: 400 }
      );
    }

    const nowIso = new Date().toISOString();
    const initialCampaignStatus = isScheduledForFuture ? "scheduled" : "running";

    const campaignInsertPayload: Record<string, any> = {
      name: input.name,
      account_id: account.id,
      template_id: template.id,
      template_name: template.name,
      message_body: template.body,
      media_type: template.media_type || null,
      media_storage_key: template.media_storage_key || null,
      media_filename: template.media_filename || null,
      media_mime: template.media_mime || null,
      button_text: template.button_text || null,
      button_url: template.button_url || null,
      status: initialCampaignStatus,
      scheduled_at: isScheduledForFuture ? input.scheduledAt : null,
      delay_min_ms: clampedLimits.min_delay_ms,
      delay_max_ms: clampedLimits.max_delay_ms,
      max_per_minute: clampedLimits.max_per_minute,
      max_retries: clampedLimits.max_retries,
      batch_break_every: clampedBatchBreak.batch_break_every,
      batch_break_min_sec: clampedBatchBreak.batch_break_min_sec,
      batch_break_max_sec: clampedBatchBreak.batch_break_max_sec,
      total_count: preparedJobs.length,
      pending_count: pendingCount,
      skipped_count: skippedCount,
      started_at: initialCampaignStatus === "running" ? nowIso : null,
    };

    let { data: campaign, error: campErr } = await (db.from("qr_campaigns") as any)
      .insert(campaignInsertPayload)
      .select("*")
      .single();

    if (
      campErr &&
      /batch_break_/i.test(String(campErr.message || ""))
    ) {
      const {
        batch_break_every: _e,
        batch_break_min_sec: _min,
        batch_break_max_sec: _max,
        ...fallbackPayload
      } = campaignInsertPayload;
      const retry = await (db.from("qr_campaigns") as any)
        .insert(fallbackPayload)
        .select("*")
        .single();
      campaign = retry.data;
      campErr = retry.error;
    }

    if (campErr) {
      const formatted = formatDbError(campErr);
      return NextResponse.json({ error: formatted.message }, { status: formatted.status });
    }

    const jobRows = preparedJobs.map((j) => ({
      ...j,
      campaign_id: campaign.id,
    }));

    for (let i = 0; i < jobRows.length; i += 250) {
      const { error: jobsErr } = await (db.from("qr_campaign_jobs") as any).upsert(
        jobRows.slice(i, i + 250),
        {
          onConflict: "campaign_id,phone",
          ignoreDuplicates: true,
        }
      );

      if (jobsErr) {
        await (db.from("qr_campaigns") as any).delete().eq("id", campaign.id);
        throw new Error(jobsErr.message);
      }
    }

    await recomputeQrCampaignStats(campaign.id);

    if (!isScheduledForFuture && !remote) {
      getQrScheduler().triggerNow();
    }

    return NextResponse.json(
      {
        campaign,
        queued: pendingCount,
        skipped: skippedCount,
        excludedOptOut,
      },
      { status: 201 }
    );
  } catch (error: any) {
    if (error?.name === "ZodError") {
      return NextResponse.json(
        { error: error.issues?.[0]?.message || "Invalid campaign configuration" },
        { status: 400 }
      );
    }
    return NextResponse.json(
      { error: error?.message || "Failed to create QR campaign" },
      { status: error?.status || 500 }
    );
  }
}
