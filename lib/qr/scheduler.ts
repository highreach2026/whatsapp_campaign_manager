import { supabaseAdmin } from "@/lib/supabase";
import { getBaileysManager, QrSendError, type QrSendPayload, type QrSendResult } from "./baileysManager";
import { recomputeQrCampaignStats } from "./dbHelpers";
import { AccountRateLimiter, computeBatchBreakMs } from "./rateLimiter";
import { getQrRateLimitSettings } from "./settingsStore";
import type { QrCampaign, QrCampaignJob, QrRateLimitSettings } from "./types";

const STALE_LOCK_MS = 2 * 60 * 1000;
const TICK_INTERVAL_MS = 3000;

export interface SchedulerStore {
  recoverStaleSendingJobs(staleBeforeIso: string): Promise<{ reconciledSent: number; requeued: number }>;
  activateDueScheduledCampaigns(nowIso: string): Promise<number>;
  getActiveCampaigns(): Promise<QrCampaign[]>;
  updateCampaign(id: string, fields: Record<string, any>): Promise<void>;
  claimNextPendingJob(campaignId: string, nowIso: string): Promise<QrCampaignJob | null>;
  isContactEligible(contactId: string | null, phone: string): Promise<{ eligible: boolean; reason?: string }>;
  getRecentAccountSendTimestamps(accountId: string, sinceIso: string): Promise<number[]>;
  updateJob(jobId: string, fields: Record<string, any>): Promise<void>;
  recomputeCampaign(campaignId: string): Promise<void>;
  getSettings(): Promise<QrRateLimitSettings>;
}

export interface SchedulerSender {
  isAccountConnected(accountId: string): boolean;
  sendMessage(accountId: string, payload: QrSendPayload): Promise<QrSendResult>;
}

class SupabaseSchedulerStore implements SchedulerStore {
  async recoverStaleSendingJobs(staleBeforeIso: string) {
    const db = supabaseAdmin();
    if (!db) return { reconciledSent: 0, requeued: 0 };

    const { data: staleJobs, error } = await (db.from("qr_campaign_jobs") as any)
      .select("id, campaign_id, baileys_message_id")
      .eq("status", "sending")
      .lt("locked_at", staleBeforeIso);

    if (error || !Array.isArray(staleJobs) || !staleJobs.length) {
      return { reconciledSent: 0, requeued: 0 };
    }

    let reconciledSent = 0;
    let requeued = 0;
    const touched = new Set<string>();
    const nowIso = new Date().toISOString();

    for (const job of staleJobs) {
      if (job.baileys_message_id) {
        // Message was already sent before crash — mark sent so it is NEVER duplicated!
        await (db.from("qr_campaign_jobs") as any)
          .update({
            status: "sent",
            sent_at: nowIso,
            locked_at: null,
            updated_at: nowIso,
          })
          .eq("id", job.id);
        reconciledSent++;
      } else {
        // Crash occurred before WhatsApp accepted the message — safely return to pending.
        await (db.from("qr_campaign_jobs") as any)
          .update({
            status: "pending",
            locked_at: null,
            updated_at: nowIso,
          })
          .eq("id", job.id);
        requeued++;
      }
      if (job.campaign_id) touched.add(job.campaign_id);
    }

    for (const campaignId of touched) {
      await recomputeQrCampaignStats(campaignId);
    }

    return { reconciledSent, requeued };
  }

  async activateDueScheduledCampaigns(nowIso: string): Promise<number> {
    const db = supabaseAdmin();
    if (!db) return 0;

    const { data: due, error } = await (db.from("qr_campaigns") as any)
      .select("id")
      .eq("status", "scheduled")
      .or(`scheduled_at.is.null,scheduled_at.lte.${nowIso}`);

    if (error || !Array.isArray(due) || !due.length) return 0;

    let count = 0;
    for (const row of due) {
      const { error: upErr } = await (db.from("qr_campaigns") as any)
        .update({
          status: "running",
          started_at: nowIso,
          pause_reason: null,
          updated_at: nowIso,
        })
        .eq("id", row.id)
        .eq("status", "scheduled");

      if (!upErr) count++;
    }
    return count;
  }

  async getActiveCampaigns(): Promise<QrCampaign[]> {
    const db = supabaseAdmin();
    if (!db) return [];

    const { data, error } = await (db.from("qr_campaigns") as any)
      .select("*")
      .in("status", ["running", "waiting_connection"])
      .order("created_at", { ascending: true })
      .limit(50);

    if (error || !Array.isArray(data)) return [];
    return data as QrCampaign[];
  }

  async updateCampaign(id: string, fields: Record<string, any>): Promise<void> {
    const db = supabaseAdmin();
    if (!db) return;
    const payload = {
      ...fields,
      updated_at: new Date().toISOString(),
    };
    const { error } = await (db.from("qr_campaigns") as any).update(payload).eq("id", id);
    if (error && "cooldown_until" in payload && /cooldown_until/i.test(String(error.message || ""))) {
      const { cooldown_until: _ignored, ...fallbackPayload } = payload;
      await (db.from("qr_campaigns") as any).update(fallbackPayload).eq("id", id);
    }
  }

  async claimNextPendingJob(campaignId: string, nowIso: string): Promise<QrCampaignJob | null> {
    const db = supabaseAdmin();
    if (!db) return null;

    const { data: candidate, error } = await (db.from("qr_campaign_jobs") as any)
      .select("*")
      .eq("campaign_id", campaignId)
      .eq("status", "pending")
      .or(`next_retry_at.is.null,next_retry_at.lte.${nowIso}`)
      .order("created_at", { ascending: true })
      .limit(1)
      .maybeSingle();

    if (error || !candidate) return null;

    // Atomic optimistic lock: only succeeds if row is STILL `pending`.
    const { data: claimed, error: claimErr } = await (db.from("qr_campaign_jobs") as any)
      .update({
        status: "sending",
        locked_at: nowIso,
        attempts: (candidate.attempts || 0) + 1,
        updated_at: nowIso,
      })
      .eq("id", candidate.id)
      .eq("status", "pending")
      .select("*")
      .maybeSingle();

    if (claimErr || !claimed) return null;
    return claimed as QrCampaignJob;
  }

  async isContactEligible(contactId: string | null, phone: string): Promise<{ eligible: boolean; reason?: string }> {
    const db = supabaseAdmin();
    if (!db) return { eligible: false, reason: "Database unconfigured" };

    let query = (db.from("contacts") as any).select("id, opt_in, opted_out_at");
    if (contactId) {
      query = query.eq("id", contactId);
    } else {
      query = query.eq("phone", phone);
    }

    const { data, error } = await query.maybeSingle();
    if (error) return { eligible: false, reason: `Opt-in lookup failed: ${error.message}` };
    if (!data) return { eligible: false, reason: "Contact no longer exists in database." };
    if (!data.opt_in || data.opted_out_at) {
      return { eligible: false, reason: "Skipped: contact opted out or lacks opt-in consent." };
    }
    return { eligible: true };
  }

  async getRecentAccountSendTimestamps(accountId: string, sinceIso: string): Promise<number[]> {
    const db = supabaseAdmin();
    if (!db) return [];

    const { data, error } = await (db.from("qr_campaign_jobs") as any)
      .select("sent_at")
      .eq("account_id", accountId)
      .gte("sent_at", sinceIso)
      .not("sent_at", "is", null)
      .limit(250);

    if (error || !Array.isArray(data)) return [];
    return data
      .map((row: any) => Date.parse(row.sent_at))
      .filter((ts: number) => Number.isFinite(ts));
  }

  async updateJob(jobId: string, fields: Record<string, any>): Promise<void> {
    const db = supabaseAdmin();
    if (!db) return;
    await (db.from("qr_campaign_jobs") as any)
      .update({
        ...fields,
        updated_at: new Date().toISOString(),
      })
      .eq("id", jobId);
  }

  async recomputeCampaign(campaignId: string): Promise<void> {
    await recomputeQrCampaignStats(campaignId);
  }

  async getSettings(): Promise<QrRateLimitSettings> {
    return getQrRateLimitSettings();
  }
}

export class QrCampaignScheduler {
  private readonly store: SchedulerStore;
  private readonly sender: SchedulerSender;
  private readonly rateLimiter: AccountRateLimiter;
  private readonly now: () => number;
  private readonly rng: () => number;
  private readonly seededAccounts = new Set<string>();
  private readonly campaignCooldownUntil = new Map<string, number>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private tickInProgress = false;
  private recovered = false;

  constructor(opts?: {
    store?: SchedulerStore;
    sender?: SchedulerSender;
    rateLimiter?: AccountRateLimiter;
    now?: () => number;
    rng?: () => number;
  }) {
    this.store = opts?.store || new SupabaseSchedulerStore();
    this.sender = opts?.sender || getBaileysManager();
    this.rateLimiter = opts?.rateLimiter || new AccountRateLimiter();
    this.now = opts?.now || (() => Date.now());
    this.rng = opts?.rng || Math.random;
  }

  start() {
    if (this.running) return;
    this.running = true;
    console.info("[QR-Scheduler] Background campaign worker started.");
    this.scheduleNextTick(500);
  }

  stop() {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  triggerNow() {
    if (!this.running) this.start();
    if (this.tickInProgress) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.scheduleNextTick(100);
  }

  private scheduleNextTick(delayMs: number) {
    if (!this.running) return;
    this.timer = setTimeout(async () => {
      this.timer = null;
      try {
        await this.runTick();
      } catch (err: any) {
        console.error("[QR-Scheduler] Tick error:", err?.message || err);
      } finally {
        if (this.running) {
          this.scheduleNextTick(TICK_INTERVAL_MS);
        }
      }
    }, delayMs);
    if (typeof (this.timer as any).unref === "function") {
      (this.timer as any).unref();
    }
  }

  async runTick(): Promise<{ processedJobs: number; activatedCampaigns: number }> {
    if (this.tickInProgress) return { processedJobs: 0, activatedCampaigns: 0 };
    this.tickInProgress = true;

    let processedJobs = 0;
    let activatedCampaigns = 0;

    try {
      const nowMs = this.now();
      const nowIso = new Date(nowMs).toISOString();

      // 1. Recover stale jobs once after server boot (and periodically check stale locks).
      if (!this.recovered) {
        const staleBeforeIso = new Date(nowMs - STALE_LOCK_MS).toISOString();
        const recovery = await this.store.recoverStaleSendingJobs(staleBeforeIso);
        if (recovery.reconciledSent || recovery.requeued) {
          console.info("[QR-Scheduler] Startup recovery completed:", recovery);
        }
        this.recovered = true;
      }

      // 2. Promote any due scheduled campaigns into running state.
      activatedCampaigns = await this.store.activateDueScheduledCampaigns(nowIso);

      // 3. Process active & connection-waiting campaigns (at most 1 message per connected account per tick).
      const campaigns = await this.store.getActiveCampaigns();
      if (!campaigns.length) {
        return { processedJobs, activatedCampaigns };
      }

      const globalSettings = await this.store.getSettings();
      const handledAccountsThisTick = new Set<string>();

      for (const campaign of campaigns) {
        const accountId = campaign.account_id;
        if (!accountId) {
          await this.store.updateCampaign(campaign.id, {
            status: "paused",
            pause_reason: "No WhatsApp account assigned to this campaign.",
          });
          continue;
        }

        // Connection check BEFORE claiming or sending any message.
        const isConnected = this.sender.isAccountConnected(accountId);
        if (!isConnected) {
          if (campaign.status !== "waiting_connection") {
            await this.store.updateCampaign(campaign.id, {
              status: "waiting_connection",
              pause_reason: "WhatsApp account is disconnected. Reconnect the account to resume automatically.",
            });
          }
          continue;
        }

        // Automatically resume campaigns that were waiting on account reconnection.
        if (campaign.status === "waiting_connection") {
          await this.store.updateCampaign(campaign.id, {
            status: "running",
            pause_reason: null,
          });
        }

        // Honor automated batch cooldown breaks (persisted via cooldown_until + in-memory).
        const dbCooldownMs = campaign.cooldown_until ? Date.parse(campaign.cooldown_until) : 0;
        const memCooldownMs = this.campaignCooldownUntil.get(campaign.id) || 0;
        const cooldownUntilMs = Math.max(
          Number.isFinite(dbCooldownMs) ? dbCooldownMs : 0,
          memCooldownMs
        );
        if (cooldownUntilMs > nowMs) {
          continue;
        }
        if (cooldownUntilMs > 0 || (campaign.pause_reason || "").startsWith("Batch break:")) {
          this.campaignCooldownUntil.delete(campaign.id);
          await this.store.updateCampaign(campaign.id, {
            cooldown_until: null,
            pause_reason: null,
          });
        }

        if (handledAccountsThisTick.has(accountId)) continue;

        // Seed recent send history for this account once after boot so hourly/minute limits survive restarts.
        if (!this.seededAccounts.has(accountId)) {
          const oneHourAgoIso = new Date(nowMs - 60 * 60 * 1000).toISOString();
          const recent = await this.store.getRecentAccountSendTimestamps(accountId, oneHourAgoIso);
          this.rateLimiter.seedRecentSends(accountId, recent);
          this.seededAccounts.add(accountId);
        }

        const effectiveLimits = {
          min_delay_ms: Math.max(globalSettings.min_delay_ms, campaign.delay_min_ms || globalSettings.min_delay_ms),
          max_delay_ms: Math.max(globalSettings.max_delay_ms, campaign.delay_max_ms || globalSettings.max_delay_ms),
          max_per_minute: Math.min(globalSettings.max_per_minute, campaign.max_per_minute || globalSettings.max_per_minute),
          max_per_hour: globalSettings.max_per_hour,
        };

        const rateCheck = this.rateLimiter.check(accountId, effectiveLimits, nowMs);
        if (!rateCheck.allowed) {
          continue;
        }

        const job = await this.store.claimNextPendingJob(campaign.id, nowIso);
        if (!job) {
          // No due pending jobs right now — recompute in case all jobs are done.
          await this.store.recomputeCampaign(campaign.id);
          continue;
        }

        handledAccountsThisTick.add(accountId);
        processedJobs++;

        // Re-verify opt-in consent right before sending (catches mid-campaign STOP opt-outs).
        const eligibility = await this.store.isContactEligible(job.contact_id, job.phone);
        if (!eligibility.eligible) {
          await this.store.updateJob(job.id, {
            status: "skipped",
            locked_at: null,
            last_error: eligibility.reason || "Contact is not opted-in.",
          });
          await this.store.recomputeCampaign(campaign.id);
          continue;
        }

        try {
          const media =
            campaign.media_storage_key && campaign.media_type
              ? {
                  type: campaign.media_type,
                  storageKey: campaign.media_storage_key,
                  filename: campaign.media_filename,
                  mimeType: campaign.media_mime,
                }
              : null;

          const ctaButton =
            campaign.button_text && campaign.button_url
              ? {
                  text: campaign.button_text,
                  url: campaign.button_url,
                }
              : null;

          const result = await this.sender.sendMessage(accountId, {
            phone: job.phone,
            text: job.rendered_body,
            media,
            ctaButton,
          });

          const sentIso = new Date(this.now()).toISOString();
          this.rateLimiter.recordSend(accountId, effectiveLimits, this.now());

          // Record as "sent" with delivery_verified=false until Baileys confirms DELIVERY_ACK/READ.
          await this.store.updateJob(job.id, {
            status: "sent",
            delivery_verified: false,
            baileys_message_id: result.messageId,
            sent_at: sentIso,
            locked_at: null,
            last_error: null,
          });

          // Trigger an automated random batch break after every N sent messages (if more remain).
          const breakEvery = campaign.batch_break_every || 0;
          const newSentCount = (campaign.sent_count || 0) + 1;
          const remainingPending = Math.max(0, (campaign.pending_count || 0) - 1);
          if (breakEvery > 0 && newSentCount % breakEvery === 0 && remainingPending > 0) {
            const breakMs = computeBatchBreakMs(
              campaign.batch_break_min_sec ?? 120,
              campaign.batch_break_max_sec ?? 300,
              this.rng
            );
            const untilMs = this.now() + breakMs;
            const untilIso = new Date(untilMs).toISOString();
            this.campaignCooldownUntil.set(campaign.id, untilMs);

            const totalSec = Math.round(breakMs / 1000);
            const mins = Math.floor(totalSec / 60);
            const secs = totalSec % 60;
            const durLabel = mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
            await this.store.updateCampaign(campaign.id, {
              cooldown_until: untilIso,
              pause_reason: `Batch break: pausing ${durLabel} after ${newSentCount} sent (resumes automatically).`,
            });
            console.info(
              `[QR-Scheduler] Batch break triggered for campaign ${campaign.id}: ${durLabel} after ${newSentCount} sent.`
            );
          }
        } catch (err: any) {
          const isQrErr = err instanceof QrSendError;
          const errorMessage = err?.message || "Failed to send message.";

          if (isQrErr && err.disconnected) {
            // Requeue job without burning an attempt and pause campaign awaiting reconnection.
            await this.store.updateJob(job.id, {
              status: "pending",
              attempts: Math.max(0, (job.attempts || 1) - 1),
              locked_at: null,
              last_error: errorMessage,
            });
            await this.store.updateCampaign(campaign.id, {
              status: "waiting_connection",
              pause_reason: "WhatsApp account disconnected mid-campaign. Reconnect to resume.",
            });
          } else {
            const permanent = isQrErr && err.permanent;
            const maxAttempts = Math.max(1, job.max_attempts || (campaign.max_retries ?? 2) + 1);
            if (!permanent && (job.attempts || 1) < maxAttempts) {
              const backoffMs = 30_000 * Math.pow(2, Math.max(0, (job.attempts || 1) - 1));
              const retryIso = new Date(this.now() + backoffMs).toISOString();
              await this.store.updateJob(job.id, {
                status: "pending",
                locked_at: null,
                next_retry_at: retryIso,
                last_error: `Retry scheduled (${job.attempts}/${maxAttempts}): ${errorMessage}`,
              });
            } else {
              await this.store.updateJob(job.id, {
                status: "failed",
                locked_at: null,
                failed_at: new Date(this.now()).toISOString(),
                last_error: errorMessage,
              });
            }
          }
        }

        await this.store.recomputeCampaign(campaign.id);
      }
    } finally {
      this.tickInProgress = false;
    }

    return { processedJobs, activatedCampaigns };
  }
}

const globalForScheduler = globalThis as unknown as {
  __hrQrScheduler?: QrCampaignScheduler;
};

export function getQrScheduler(): QrCampaignScheduler {
  if (!globalForScheduler.__hrQrScheduler) {
    globalForScheduler.__hrQrScheduler = new QrCampaignScheduler();
  }
  return globalForScheduler.__hrQrScheduler;
}
