import test from "node:test";
import assert from "node:assert/strict";
import { QrSendError } from "../lib/qr/baileysManager";
import { AccountRateLimiter, clampBatchBreakSettings } from "../lib/qr/rateLimiter";
import {
  QrCampaignScheduler,
  type SchedulerSender,
  type SchedulerStore,
} from "../lib/qr/scheduler";
import type { QrCampaign, QrCampaignJob, QrRateLimitSettings } from "../lib/qr/types";

class InMemorySchedulerStore implements SchedulerStore {
  campaigns: QrCampaign[] = [];
  jobs: QrCampaignJob[] = [];
  eligiblePhones = new Set<string>();
  settings: QrRateLimitSettings = {
    min_delay_ms: 4000,
    max_delay_ms: 4000,
    max_per_minute: 10,
    max_per_hour: 100,
    max_campaign_batch: 50,
    max_retries: 2,
  };

  async recoverStaleSendingJobs(staleBeforeIso: string) {
    let reconciledSent = 0;
    let requeued = 0;
    for (const j of this.jobs) {
      if (j.status === "sending" && j.updated_at < staleBeforeIso) {
        if (j.baileys_message_id) {
          j.status = "sent";
          reconciledSent++;
        } else {
          j.status = "pending";
          requeued++;
        }
      }
    }
    return { reconciledSent, requeued };
  }

  async activateDueScheduledCampaigns(nowIso: string) {
    let count = 0;
    for (const c of this.campaigns) {
      if (c.status === "scheduled" && (!c.scheduled_at || c.scheduled_at <= nowIso)) {
        c.status = "running";
        count++;
      }
    }
    return count;
  }

  async getActiveCampaigns() {
    return this.campaigns.filter((c) => c.status === "running" || c.status === "waiting_connection");
  }

  async updateCampaign(id: string, fields: Record<string, any>) {
    const c = this.campaigns.find((x) => x.id === id);
    if (c) Object.assign(c, fields);
  }

  async claimNextPendingJob(campaignId: string, nowIso: string) {
    const job = this.jobs.find(
      (j) =>
        j.campaign_id === campaignId &&
        j.status === "pending" &&
        (!j.next_retry_at || j.next_retry_at <= nowIso)
    );
    if (!job) return null;
    job.status = "sending";
    job.attempts += 1;
    return job;
  }

  async isContactEligible(_contactId: string | null, phone: string) {
    if (this.eligiblePhones.has(phone)) return { eligible: true };
    return { eligible: false, reason: "Skipped: opted out" };
  }

  async getRecentAccountSendTimestamps() {
    return [];
  }

  async updateJob(jobId: string, fields: Record<string, any>) {
    const j = this.jobs.find((x) => x.id === jobId);
    if (j) Object.assign(j, fields);
  }

  async recomputeCampaign(campaignId: string) {
    const c = this.campaigns.find((x) => x.id === campaignId);
    if (!c) return;
    const jobs = this.jobs.filter((j) => j.campaign_id === campaignId);
    c.total_count = jobs.length;
    c.pending_count = jobs.filter((j) => j.status === "pending" || j.status === "sending").length;
    c.sent_count = jobs.filter((j) => ["sent", "delivered", "read"].includes(j.status)).length;
    c.delivered_count = jobs.filter((j) => ["delivered", "read"].includes(j.status)).length;
    c.read_count = jobs.filter((j) => j.status === "read").length;
    c.failed_count = jobs.filter((j) => j.status === "failed").length;
    c.skipped_count = jobs.filter((j) => j.status === "skipped").length;
    if (c.status === "running" && c.pending_count === 0) {
      c.status =
        c.sent_count === 0 && c.failed_count > 0
          ? "failed"
          : c.failed_count > 0
          ? "completed_with_errors"
          : "completed";
    }
  }

  async getSettings() {
    return this.settings;
  }
}

function makeCampaign(overrides: Partial<QrCampaign> = {}): QrCampaign {
  return {
    id: "camp-1",
    name: "Test Campaign",
    account_id: "acc-1",
    template_id: "tpl-1",
    template_name: "Welcome",
    message_body: "Hi {{name}}",
    media_type: null,
    media_storage_key: null,
    media_filename: null,
    media_mime: null,
    status: "scheduled",
    scheduled_at: null,
    pause_reason: null,
    delay_min_ms: 4000,
    delay_max_ms: 4000,
    max_per_minute: 10,
    max_retries: 1,
    total_count: 1,
    pending_count: 1,
    sent_count: 0,
    delivered_count: 0,
    read_count: 0,
    failed_count: 0,
    skipped_count: 0,
    started_at: null,
    completed_at: null,
    created_at: new Date(1_000_000).toISOString(),
    updated_at: new Date(1_000_000).toISOString(),
    ...overrides,
  };
}

function makeJob(overrides: Partial<QrCampaignJob> = {}): QrCampaignJob {
  return {
    id: "job-1",
    campaign_id: "camp-1",
    contact_id: "c-1",
    account_id: "acc-1",
    phone: "919876543210",
    contact_name: "Lead 1",
    rendered_body: "Hi Lead 1",
    status: "pending",
    delivery_verified: false,
    baileys_message_id: null,
    attempts: 0,
    max_attempts: 2,
    next_retry_at: null,
    last_error: null,
    sent_at: null,
    delivered_at: null,
    read_at: null,
    failed_at: null,
    created_at: new Date(1_000_000).toISOString(),
    updated_at: new Date(1_000_000).toISOString(),
    ...overrides,
  };
}

test("Scheduler activates scheduled campaign when due, waits if disconnected, resumes when connected, and never fakes delivered", async () => {
  const store = new InMemorySchedulerStore();
  let nowMs = 2_000_000;
  let connected = false;
  const sentPhones: string[] = [];

  const sender: SchedulerSender = {
    isAccountConnected: () => connected,
    sendMessage: async (_accId, payload) => {
      sentPhones.push(payload.phone);
      return { messageId: `msg_${sentPhones.length}`, jid: `${payload.phone}@s.whatsapp.net` };
    },
  };

  store.eligiblePhones.add("919876543210");
  store.campaigns.push(
    makeCampaign({
      status: "scheduled",
      scheduled_at: new Date(2_010_000).toISOString(),
    })
  );
  store.jobs.push(makeJob());

  const scheduler = new QrCampaignScheduler({
    store,
    sender,
    rateLimiter: new AccountRateLimiter(),
    now: () => nowMs,
  });

  // Before scheduled_at -> stays scheduled
  await scheduler.runTick();
  assert.equal(store.campaigns[0].status, "scheduled");
  assert.equal(sentPhones.length, 0);

  // At scheduled_at while account is disconnected -> transitions to waiting_connection without failing job
  nowMs = 2_015_000;
  await scheduler.runTick();
  assert.equal(store.campaigns[0].status, "waiting_connection");
  assert.equal(store.jobs[0].status, "pending");
  assert.equal(sentPhones.length, 0);

  // Account reconnects -> auto-resumes and sends message
  connected = true;
  await scheduler.runTick();
  assert.equal(sentPhones.length, 1);
  assert.equal(store.jobs[0].status, "sent");
  assert.equal(store.jobs[0].delivery_verified, false); // NOT falsely marked delivered!
  assert.equal(store.campaigns[0].status, "completed");
  assert.equal(store.campaigns[0].sent_count, 1);
  assert.equal(store.campaigns[0].delivered_count, 0);
});

test("Scheduler recovers crashed jobs safely without duplicates, skips mid-campaign opt-outs, and handles retries", async () => {
  const store = new InMemorySchedulerStore();
  let nowMs = 5_000_000;
  let failOnce = true;

  const sender: SchedulerSender = {
    isAccountConnected: () => true,
    sendMessage: async (_accId, payload) => {
      if (payload.phone === "919800000003" && failOnce) {
        failOnce = false;
        throw new QrSendError("Temporary network hiccup");
      }
      if (payload.phone === "919800000004") {
        throw new QrSendError("Not registered on WhatsApp", { permanent: true });
      }
      return { messageId: `msg_${payload.phone}`, jid: `${payload.phone}@s.whatsapp.net` };
    },
  };

  store.eligiblePhones.add("919800000002");
  store.eligiblePhones.add("919800000003");
  store.eligiblePhones.add("919800000004");
  // Notice 919800000005 is NOT in eligiblePhones (opted out mid-campaign!)

  store.campaigns.push(makeCampaign({ status: "running", total_count: 5, pending_count: 5 }));
  store.jobs.push(
    // Job 1: crashed AFTER WhatsApp returned messageId -> must reconcile to sent, NEVER re-send
    makeJob({
      id: "j1",
      phone: "919800000001",
      status: "sending",
      baileys_message_id: "already_sent_id",
      updated_at: new Date(1_000_000).toISOString(),
    }),
    // Job 2: crashed BEFORE send -> must recover to pending and send once
    makeJob({
      id: "j2",
      phone: "919800000002",
      status: "sending",
      baileys_message_id: null,
      updated_at: new Date(1_000_000).toISOString(),
    }),
    // Job 3: fails transiently once, succeeds on retry
    makeJob({ id: "j3", phone: "919800000003", max_attempts: 2 }),
    // Job 4: permanent failure (not on WhatsApp) -> fails immediately without retry
    makeJob({ id: "j4", phone: "919800000004", max_attempts: 2 }),
    // Job 5: opted out before send -> skipped
    makeJob({ id: "j5", phone: "919800000005", max_attempts: 2 })
  );

  const scheduler = new QrCampaignScheduler({
    store,
    sender,
    rateLimiter: new AccountRateLimiter(),
    now: () => nowMs,
  });

  // Tick 1: recovers j1->sent & j2->pending, then sends j2
  await scheduler.runTick();
  assert.equal(store.jobs[0].status, "sent");
  assert.equal(store.jobs[0].baileys_message_id, "already_sent_id");
  assert.equal(store.jobs[1].status, "sent");

  // Tick 2 (after spacing): tries j3 -> transient fail -> schedules retry
  nowMs += 5000;
  await scheduler.runTick();
  assert.equal(store.jobs[2].status, "pending");
  assert.ok(store.jobs[2].next_retry_at);

  // Tick 3: j4 permanently fails immediately (attempts=1, status=failed)
  nowMs += 5000;
  await scheduler.runTick();
  assert.equal(store.jobs[3].status, "failed");
  assert.equal(store.jobs[3].attempts, 1);

  // Tick 4: j5 skipped due to opt-out
  nowMs += 5000;
  await scheduler.runTick();
  assert.equal(store.jobs[4].status, "skipped");

  // Tick 5 (after 30s retry backoff): j3 retries and succeeds!
  nowMs += 35_000;
  await scheduler.runTick();
  assert.equal(store.jobs[2].status, "sent");
  assert.equal(store.campaigns[0].status, "completed_with_errors");
  assert.equal(store.campaigns[0].sent_count, 3);
  assert.equal(store.campaigns[0].failed_count, 1);
  assert.equal(store.campaigns[0].skipped_count, 1);
});

test("Scheduler triggers automated random batch break after N sends and resumes automatically", async () => {
  // Verify clamping helper first
  const disabled = clampBatchBreakSettings({ batch_break_every: 0, batch_break_min_sec: 120, batch_break_max_sec: 300 });
  assert.equal(disabled.batch_break_every, null);
  const clamped = clampBatchBreakSettings({ batch_break_every: 30, batch_break_min_sec: 10, batch_break_max_sec: 9999 });
  assert.equal(clamped.batch_break_every, 30);
  assert.equal(clamped.batch_break_min_sec, 30);
  assert.equal(clamped.batch_break_max_sec, 3600);

  const store = new InMemorySchedulerStore();
  let nowMs = 5_000_000;
  let sendSeq = 0;

  const sender: SchedulerSender = {
    isAccountConnected: () => true,
    sendMessage: async (_accountId, payload) => ({
      messageId: `break_msg_${++sendSeq}`,
      jid: `${payload.phone}@s.whatsapp.net`,
    }),
  };

  store.eligiblePhones.add("919800000101");
  store.eligiblePhones.add("919800000102");
  store.eligiblePhones.add("919800000103");

  store.campaigns.push(
    makeCampaign({
      id: "camp-break",
      status: "running",
      total_count: 3,
      pending_count: 3,
      batch_break_every: 2,
      batch_break_min_sec: 120,
      batch_break_max_sec: 180,
    })
  );
  store.jobs.push(
    makeJob({ id: "jb1", campaign_id: "camp-break", phone: "919800000101" }),
    makeJob({ id: "jb2", campaign_id: "camp-break", phone: "919800000102" }),
    makeJob({ id: "jb3", campaign_id: "camp-break", phone: "919800000103" })
  );

  const scheduler = new QrCampaignScheduler({
    store,
    sender,
    rateLimiter: new AccountRateLimiter(),
    now: () => nowMs,
    rng: () => 0.5, // midpoint of 120s..180s = 150s
  });

  // Send #1 -> no break yet
  await scheduler.runTick();
  assert.equal(store.jobs[0].status, "sent");
  assert.equal(store.campaigns[0].cooldown_until ?? null, null);

  // Send #2 -> hits batch_break_every=2 with 1 pending remaining -> triggers 150s break
  nowMs += 5000;
  await scheduler.runTick();
  assert.equal(store.jobs[1].status, "sent");
  assert.ok(store.campaigns[0].cooldown_until);
  assert.ok((store.campaigns[0].pause_reason || "").startsWith("Batch break:"));

  // 60s later (still inside 150s break) -> must NOT send #3
  nowMs += 60_000;
  const duringBreak = await scheduler.runTick();
  assert.equal(duringBreak.processedJobs, 0);
  assert.equal(store.jobs[2].status, "pending");

  // 100s later (total 160s > 150s) -> resumes automatically and sends #3
  nowMs += 100_000;
  const afterBreak = await scheduler.runTick();
  assert.equal(afterBreak.processedJobs, 1);
  assert.equal(store.jobs[2].status, "sent");
  assert.equal(store.campaigns[0].status, "completed");
  assert.equal(store.campaigns[0].cooldown_until, null);
  assert.equal(store.campaigns[0].pause_reason, null);
});
