import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import makeWASocket, {
  Browsers,
  BufferJSON,
  DisconnectReason,
  fetchLatestBaileysVersion,
  initAuthCreds,
  jidNormalizedUser,
  proto,
} from "@whiskeysockets/baileys";
import { createClient } from "@supabase/supabase-js";
import pino from "pino";
import QRCode from "qrcode";

// Auto-load .env.local / .env when running locally with `npm run worker` (no extra deps).
for (const envFile of [".env.local", ".env"]) {
  const fullPath = path.resolve(process.cwd(), envFile);
  if (fs.existsSync(fullPath)) {
    const lines = fs.readFileSync(fullPath, "utf8").split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (!(key in process.env)) process.env[key] = val;
    }
  }
}

const SUPABASE_URL = process.env.SUPABASE_URL?.trim();
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.error(
    "[QR-Worker] Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY. Exiting."
  );
  process.exit(1);
}

const db = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const silentLogger = pino({ level: "silent" });
const STOP_WORDS = new Set([
  "stop",
  "unsubscribe",
  "cancel",
  "opt out",
  "optout",
  "remove",
  "stop promotions",
]);
const RECEIPT_RANK = { pending: 0, sending: 0, sent: 1, delivered: 2, read: 3 };
const MAX_RECONNECT_ATTEMPTS = 6;
const STALE_LOCK_MS = 2 * 60 * 1000;

const BOUNDS = {
  MIN_DELAY_FLOOR_MS: 3000,
  MIN_DELAY_CEIL_MS: 60000,
  MAX_DELAY_FLOOR_MS: 4000,
  MAX_DELAY_CEIL_MS: 120000,
  MAX_PER_MINUTE_CAP: 20,
  MAX_PER_HOUR_CAP: 200,
  MAX_RETRIES_CAP: 3,
};

function log(level, msg, meta) {
  const suffix = meta ? ` ${JSON.stringify(meta)}` : "";
  const line = `[QR-Worker] ${msg}${suffix}`;
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.info(line);
}

function normalizePhone(input) {
  const digits = String(input || "").replace(/\D/g, "");
  if (!digits) return "";
  if (digits.length === 10) return `91${digits}`;
  if (digits.length === 11 && digits.startsWith("0")) return `91${digits.slice(1)}`;
  return digits;
}

function extractPhoneFromJid(jid) {
  if (!jid) return null;
  try {
    const normalized = jidNormalizedUser(jid);
    const digits = (normalized.split("@")[0]?.split(":")[0] || "").replace(/\D/g, "");
    return digits || null;
  } catch {
    const digits = (String(jid).split("@")[0]?.split(":")[0] || "").replace(/\D/g, "");
    return digits || null;
  }
}

function extractIncomingText(message) {
  if (!message) return "";
  const content =
    message.ephemeralMessage?.message ||
    message.viewOnceMessage?.message ||
    message.viewOnceMessageV2?.message ||
    message;
  return String(
    content?.conversation ??
      content?.extendedTextMessage?.text ??
      content?.imageMessage?.caption ??
      content?.videoMessage?.caption ??
      content?.buttonsResponseMessage?.selectedDisplayText ??
      content?.listResponseMessage?.title ??
      content?.templateButtonReplyMessage?.selectedDisplayText ??
      ""
  ).trim();
}

function mapReceiptStatus(code) {
  if (code === 2) return "sent";
  if (code === 3) return "delivered";
  if (code === 4 || code === 5) return "read";
  return null;
}

function deriveEncryptionKey() {
  const secret =
    process.env.QR_SESSION_ENCRYPTION_KEY?.trim() || SUPABASE_SERVICE_ROLE_KEY;
  return crypto.createHash("sha256").update(secret).digest();
}

function encryptPayload(plaintext) {
  const key = deriveEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString("base64")}:${tag.toString("base64")}:${enc.toString("base64")}`;
}

function decryptPayload(encoded) {
  const parts = String(encoded || "").split(":");
  if (parts.length !== 4 || parts[0] !== "v1") {
    throw new Error("Invalid encrypted session format");
  }
  const key = deriveEncryptionKey();
  const iv = Buffer.from(parts[1], "base64");
  const tag = Buffer.from(parts[2], "base64");
  const ciphertext = Buffer.from(parts[3], "base64");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

async function useSupabaseAuthState(accountId) {
  async function readData(keyId) {
    const { data, error } = await db
      .from("whatsapp_session_state")
      .select("encrypted_data")
      .eq("account_id", accountId)
      .eq("key_id", keyId)
      .maybeSingle();
    if (error || !data?.encrypted_data) return null;
    try {
      return JSON.parse(decryptPayload(data.encrypted_data), BufferJSON.reviver);
    } catch {
      return null;
    }
  }

  async function writeData(keyId, value) {
    const encrypted = encryptPayload(JSON.stringify(value, BufferJSON.replacer));
    const { error } = await db.from("whatsapp_session_state").upsert(
      {
        account_id: accountId,
        key_id: keyId,
        encrypted_data: encrypted,
        updated_at: new Date().toISOString(),
      },
      { onConflict: "account_id,key_id" }
    );
    if (error) throw new Error(error.message);
  }

  const creds = (await readData("creds")) || initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const result = {};
          if (!ids.length) return result;
          const keyIds = ids.map((id) => `${type}-${id}`);
          const { data } = await db
            .from("whatsapp_session_state")
            .select("key_id, encrypted_data")
            .eq("account_id", accountId)
            .in("key_id", keyIds);

          const byKey = new Map();
          for (const row of data || []) byKey.set(row.key_id, row.encrypted_data);

          for (const id of ids) {
            const raw = byKey.get(`${type}-${id}`);
            if (!raw) continue;
            try {
              let value = JSON.parse(decryptPayload(raw), BufferJSON.reviver);
              if (type === "app-state-sync-key" && value) {
                value = proto.Message.AppStateSyncKeyData.fromObject(value);
              }
              result[id] = value;
            } catch {
              // ignore corrupt key
            }
          }
          return result;
        },
        set: async (data) => {
          const upserts = [];
          const deletes = [];
          const nowIso = new Date().toISOString();

          for (const category of Object.keys(data)) {
            const entries = data[category];
            if (!entries) continue;
            for (const [id, value] of Object.entries(entries)) {
              const keyId = `${category}-${id}`;
              if (value) {
                upserts.push({
                  account_id: accountId,
                  key_id: keyId,
                  encrypted_data: encryptPayload(JSON.stringify(value, BufferJSON.replacer)),
                  updated_at: nowIso,
                });
              } else {
                deletes.push(keyId);
              }
            }
          }

          if (upserts.length) {
            const { error } = await db
              .from("whatsapp_session_state")
              .upsert(upserts, { onConflict: "account_id,key_id" });
            if (error) throw new Error(error.message);
          }
          if (deletes.length) {
            await db
              .from("whatsapp_session_state")
              .delete()
              .eq("account_id", accountId)
              .in("key_id", deletes);
          }
        },
      },
    },
    saveCreds: async () => writeData("creds", creds),
  };
}

async function deleteSupabaseSession(accountId) {
  await db.from("whatsapp_session_state").delete().eq("account_id", accountId);
}

async function recomputeCampaignStats(campaignId) {
  const { data: jobs, error } = await db
    .from("qr_campaign_jobs")
    .select("status")
    .eq("campaign_id", campaignId);
  if (error || !Array.isArray(jobs)) return;

  const totalCount = jobs.length;
  const pendingCount = jobs.filter((j) => j.status === "pending" || j.status === "sending").length;
  const deliveredCount = jobs.filter((j) => j.status === "delivered" || j.status === "read").length;
  const readCount = jobs.filter((j) => j.status === "read").length;
  const sentCount = jobs.filter((j) =>
    j.status === "sent" || j.status === "delivered" || j.status === "read"
  ).length;
  const failedCount = jobs.filter((j) => j.status === "failed").length;
  const skippedCount = jobs.filter((j) => j.status === "skipped").length;

  const { data: campaign } = await db
    .from("qr_campaigns")
    .select("status")
    .eq("id", campaignId)
    .maybeSingle();

  const update = {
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
    update.status =
      sentCount === 0 && failedCount > 0
        ? "failed"
        : failedCount > 0
        ? "completed_with_errors"
        : "completed";
    update.completed_at = new Date().toISOString();
    update.pause_reason = null;
  }

  await db.from("qr_campaigns").update(update).eq("id", campaignId);
}

// =========================================================================
// Multi-Account Baileys Runtime
// =========================================================================
const runtimes = new Map();
let shuttingDown = false;
let cachedBaileysVersion = undefined;

async function resolveBaileysVersion() {
  if (cachedBaileysVersion) return cachedBaileysVersion;
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3000);
    const latest = await fetchLatestBaileysVersion({ signal: controller.signal }).finally(() =>
      clearTimeout(timeout)
    );
    if (Array.isArray(latest?.version) && latest.version.length === 3) {
      cachedBaileysVersion = latest.version;
    }
  } catch {
    // Fall back to Baileys built-in version immediately so QR generation is never delayed.
  }
  return cachedBaileysVersion;
}

function getRuntime(accountId) {
  let rt = runtimes.get(accountId);
  if (!rt) {
    rt = {
      accountId,
      socket: null,
      status: "disconnected",
      manualDisconnect: false,
      reconnectAttempts: 0,
      reconnectTimer: null,
      generation: 0,
    };
    runtimes.set(accountId, rt);
  }
  return rt;
}

function clearReconnectTimer(rt) {
  if (rt.reconnectTimer) {
    clearTimeout(rt.reconnectTimer);
    rt.reconnectTimer = null;
  }
}

async function updateAccountRow(accountId, fields) {
  const { error } = await db
    .from("whatsapp_accounts")
    .update({ ...fields, updated_at: new Date().toISOString() })
    .eq("id", accountId);
  if (error) {
    log("warn", "Failed updating whatsapp_accounts", { accountId, error: error.message });
  }
}

async function connectAccount(accountId) {
  if (shuttingDown) return;
  const rt = getRuntime(accountId);
  if (rt.status === "connected" && rt.socket) {
    await updateAccountRow(accountId, { desired_action: null });
    return;
  }

  rt.manualDisconnect = false;
  clearReconnectTimer(rt);
  const generation = ++rt.generation;

  if (rt.socket) {
    try {
      rt.socket.end(undefined);
    } catch {
      // ignore
    }
    rt.socket = null;
  }

  rt.status = "connecting";
  await updateAccountRow(accountId, {
    status: "connecting",
    desired_action: null,
    last_error: null,
  });

  try {
    const { state, saveCreds } = await useSupabaseAuthState(accountId);
    const version = await resolveBaileysVersion();

    const socket = makeWASocket({
      ...(version ? { version } : {}),
      auth: state,
      logger: silentLogger,
      browser: Browsers.ubuntu("HighReach Campaign Manager"),
      markOnlineOnConnect: false,
      syncFullHistory: false,
      generateHighQualityLinkPreview: false,
      connectTimeoutMs: 30_000,
      defaultQueryTimeoutMs: 30_000,
      keepAliveIntervalMs: 25_000,
    });

    if (rt.generation !== generation || rt.manualDisconnect || shuttingDown) {
      try {
        socket.end(undefined);
      } catch {
        // ignore
      }
      return;
    }

    rt.socket = socket;

    socket.ev.on("creds.update", async () => {
      try {
        await saveCreds();
      } catch (err) {
        log("error", "Failed saving encrypted creds", { accountId, error: err?.message });
      }
    });

    socket.ev.on("connection.update", async (update) => {
      if (rt.generation !== generation) return;

      if (update.qr) {
        try {
          const qrDataUrl = await QRCode.toDataURL(update.qr, {
            width: 280,
            margin: 2,
            errorCorrectionLevel: "M",
          });
          rt.status = "connecting";
          await updateAccountRow(accountId, {
            status: "connecting",
            qr_data_url: qrDataUrl,
            qr_generated_at: new Date().toISOString(),
            last_error: null,
          });
          log("info", "QR code generated and saved for frontend display", { accountId });
        } catch (err) {
          log("error", "QR generation failed", { accountId, error: err?.message });
        }
      }

      if (update.connection === "open") {
        rt.status = "connected";
        rt.reconnectAttempts = 0;
        const rawJid = socket.user?.id || null;
        const jid = rawJid ? jidNormalizedUser(rawJid) : null;
        const phoneNumber = extractPhoneFromJid(rawJid);
        const pushName = socket.user?.name || null;

        await updateAccountRow(accountId, {
          status: "connected",
          phone_number: phoneNumber,
          jid,
          push_name: pushName,
          session_exists: true,
          qr_data_url: null,
          qr_generated_at: null,
          last_connected_at: new Date().toISOString(),
          last_error: null,
        });
        log("info", "WhatsApp account connected", { accountId, phoneNumber });
        return;
      }

      if (update.connection === "close") {
        const statusCode = update.lastDisconnect?.error?.output?.statusCode;
        const errMsg = update.lastDisconnect?.error?.message || "Connection closed";
        rt.socket = null;

        if (rt.manualDisconnect || shuttingDown) {
          rt.status = "disconnected";
          if (!shuttingDown) {
            await updateAccountRow(accountId, {
              status: "disconnected",
              qr_data_url: null,
              qr_generated_at: null,
              last_disconnected_at: new Date().toISOString(),
              last_error: null,
            });
          }
          return;
        }

        const isLoggedOut =
          statusCode === DisconnectReason.loggedOut ||
          statusCode === DisconnectReason.multideviceMismatch;
        const isReplaced = statusCode === DisconnectReason.connectionReplaced;
        const isForbidden = statusCode === DisconnectReason.forbidden;

        if (isLoggedOut) {
          rt.status = "disconnected";
          rt.reconnectAttempts = 0;
          await deleteSupabaseSession(accountId);
          await updateAccountRow(accountId, {
            status: "disconnected",
            session_exists: false,
            qr_data_url: null,
            qr_generated_at: null,
            last_disconnected_at: new Date().toISOString(),
            last_error: "Device logged out. Click Connect & Show QR to pair again.",
          });
          log("warn", "Account logged out; encrypted session purged", { accountId, statusCode });
          return;
        }

        if (isReplaced || isForbidden) {
          rt.status = "disconnected";
          rt.reconnectAttempts = 0;
          await updateAccountRow(accountId, {
            status: "disconnected",
            qr_data_url: null,
            qr_generated_at: null,
            last_disconnected_at: new Date().toISOString(),
            last_error: isReplaced
              ? "Session replaced by another client. Click Reconnect to take over."
              : "Connection rejected (403 Forbidden). Check account status.",
          });
          return;
        }

        if (rt.reconnectAttempts < MAX_RECONNECT_ATTEMPTS) {
          const attempt = ++rt.reconnectAttempts;
          const delayMs =
            statusCode === DisconnectReason.restartRequired
              ? 1000
              : Math.min(30_000, 1500 * Math.pow(2, attempt - 1));
          rt.status = "connecting";
          await updateAccountRow(accountId, {
            status: "connecting",
            qr_data_url: null,
            qr_generated_at: null,
            last_disconnected_at: new Date().toISOString(),
            last_error: `Reconnecting (attempt ${attempt}/${MAX_RECONNECT_ATTEMPTS}): ${errMsg}`,
          });
          clearReconnectTimer(rt);
          rt.reconnectTimer = setTimeout(() => {
            rt.reconnectTimer = null;
            if (!rt.manualDisconnect && !shuttingDown) {
              void connectAccount(accountId);
            }
          }, delayMs);
        } else {
          rt.status = "disconnected";
          await updateAccountRow(accountId, {
            status: "disconnected",
            qr_data_url: null,
            qr_generated_at: null,
            last_disconnected_at: new Date().toISOString(),
            last_error: `Disconnected after ${MAX_RECONNECT_ATTEMPTS} reconnect attempts: ${errMsg}`,
          });
        }
      }
    });

    socket.ev.on("messages.update", async (updates) => {
      if (!Array.isArray(updates) || !updates.length) return;
      const touched = new Set();
      for (const item of updates) {
        const messageId = item?.key?.id;
        const mapped = mapReceiptStatus(item?.update?.status);
        if (!messageId || !mapped) continue;

        const { data: job } = await db
          .from("qr_campaign_jobs")
          .select("id, campaign_id, status")
          .eq("baileys_message_id", messageId)
          .maybeSingle();
        if (!job) continue;

        if ((RECEIPT_RANK[mapped] ?? 0) <= (RECEIPT_RANK[job.status] ?? 0)) continue;

        const nowIso = new Date().toISOString();
        const patch = { status: mapped, updated_at: nowIso };
        if (mapped === "sent") patch.sent_at = nowIso;
        if (mapped === "delivered") {
          patch.delivery_verified = true;
          patch.delivered_at = nowIso;
        }
        if (mapped === "read") {
          patch.delivery_verified = true;
          patch.read_at = nowIso;
        }

        await db.from("qr_campaign_jobs").update(patch).eq("id", job.id);
        if (job.campaign_id) touched.add(job.campaign_id);
      }
      for (const cid of touched) await recomputeCampaignStats(cid);
    });

    socket.ev.on("messages.upsert", async (event) => {
      if (event?.type !== "notify" || !Array.isArray(event?.messages)) return;
      for (const msg of event.messages) {
        if (!msg?.key || msg.key.fromMe) continue;
        const rawJid = String(msg.key.remoteJidAlt || msg.key.remoteJid || "");
        if (
          !rawJid ||
          rawJid.endsWith("@g.us") ||
          rawJid.endsWith("@broadcast") ||
          rawJid.endsWith("@newsletter") ||
          rawJid === "status@broadcast"
        ) {
          continue;
        }
        const phone = normalizePhone(extractPhoneFromJid(rawJid) || "");
        if (!phone) continue;
        const text = extractIncomingText(msg.message);
        const tsSeconds = Number(msg.messageTimestamp);
        const receivedAt =
          Number.isFinite(tsSeconds) && tsSeconds > 0
            ? new Date(tsSeconds * 1000).toISOString()
            : new Date().toISOString();

        await db.from("inbound_messages").upsert(
          {
            meta_message_id: msg.key.id || `qr_${accountId}_${Date.now()}_${phone}`,
            phone,
            profile_name: msg.pushName || null,
            type: "qr_inbound",
            text: text || null,
            received_at: receivedAt,
          },
          { onConflict: "meta_message_id" }
        );

        if (text && STOP_WORDS.has(text.toLowerCase())) {
          await db
            .from("contacts")
            .update({
              opt_in: false,
              opted_out_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            })
            .eq("phone", phone);
          log("info", "Processed automatic STOP opt-out", { accountId, phone });
        }
      }
    });
  } catch (err) {
    rt.status = "disconnected";
    await updateAccountRow(accountId, {
      status: "disconnected",
      qr_data_url: null,
      qr_generated_at: null,
      last_disconnected_at: new Date().toISOString(),
      last_error: err?.message || "Failed to initialize Baileys connection",
    });
    log("error", "Connection init failed", { accountId, error: err?.message });
  }
}

async function disconnectAccount(accountId) {
  const rt = getRuntime(accountId);
  rt.manualDisconnect = true;
  rt.generation++;
  clearReconnectTimer(rt);
  if (rt.socket) {
    try {
      rt.socket.end(undefined);
    } catch {
      // ignore
    }
    rt.socket = null;
  }
  rt.status = "disconnected";
  await updateAccountRow(accountId, {
    status: "disconnected",
    desired_action: null,
    qr_data_url: null,
    qr_generated_at: null,
    last_disconnected_at: new Date().toISOString(),
    last_error: null,
  });
}

async function logoutAccount(accountId) {
  const rt = getRuntime(accountId);
  rt.manualDisconnect = true;
  rt.generation++;
  clearReconnectTimer(rt);
  if (rt.socket) {
    try {
      await rt.socket.logout();
    } catch {
      try {
        rt.socket.end(undefined);
      } catch {
        // ignore
      }
    }
    rt.socket = null;
  }
  await deleteSupabaseSession(accountId);
  rt.status = "disconnected";
  await updateAccountRow(accountId, {
    status: "disconnected",
    desired_action: null,
    phone_number: null,
    jid: null,
    push_name: null,
    session_exists: false,
    qr_data_url: null,
    qr_generated_at: null,
    last_disconnected_at: new Date().toISOString(),
    last_error: null,
  });
  log("info", "Account logged out and encrypted session deleted", { accountId });
}

// =========================================================================
// Rate Limiter & Campaign Scheduler
// =========================================================================
const sendHistory = new Map();
const nextAllowedAt = new Map();
const seededAccounts = new Set();
const campaignCooldownUntil = new Map();

function clampInt(val, min, max) {
  const n = Number(val);
  if (!Number.isFinite(n)) return min;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

async function getRateSettings() {
  const { data } = await db
    .from("qr_settings")
    .select("*")
    .eq("id", "default")
    .maybeSingle();

  const minDelay = clampInt(data?.min_delay_ms ?? 4000, BOUNDS.MIN_DELAY_FLOOR_MS, BOUNDS.MIN_DELAY_CEIL_MS);
  const maxDelay = Math.max(
    minDelay,
    clampInt(data?.max_delay_ms ?? 8000, BOUNDS.MAX_DELAY_FLOOR_MS, BOUNDS.MAX_DELAY_CEIL_MS)
  );
  return {
    min_delay_ms: minDelay,
    max_delay_ms: maxDelay,
    max_per_minute: clampInt(data?.max_per_minute ?? 10, 1, BOUNDS.MAX_PER_MINUTE_CAP),
    max_per_hour: clampInt(data?.max_per_hour ?? 100, 5, BOUNDS.MAX_PER_HOUR_CAP),
    max_retries: clampInt(data?.max_retries ?? 2, 0, BOUNDS.MAX_RETRIES_CAP),
  };
}

function checkRateLimit(accountId, limits, nowMs) {
  if (nowMs < (nextAllowedAt.get(accountId) || 0)) return false;
  const oneHourAgo = nowMs - 3_600_000;
  const oneMinAgo = nowMs - 60_000;
  const pruned = (sendHistory.get(accountId) || []).filter((ts) => ts > oneHourAgo);
  sendHistory.set(accountId, pruned);
  if (pruned.length >= limits.max_per_hour) return false;
  if (pruned.filter((ts) => ts > oneMinAgo).length >= limits.max_per_minute) return false;
  return true;
}

function recordSend(accountId, limits, nowMs) {
  const list = sendHistory.get(accountId) || [];
  list.push(nowMs);
  sendHistory.set(accountId, list);
  const low = Math.max(BOUNDS.MIN_DELAY_FLOOR_MS, limits.min_delay_ms);
  const high = Math.max(low, limits.max_delay_ms);
  const delay = low + Math.floor(Math.random() * (high - low + 1));
  nextAllowedAt.set(accountId, nowMs + delay);
}

async function sendViaAccount(accountId, campaign, job) {
  const rt = runtimes.get(accountId);
  if (!rt || rt.status !== "connected" || !rt.socket) {
    throw Object.assign(new Error("Selected WhatsApp account is not connected."), {
      disconnected: true,
    });
  }

  const normalized = normalizePhone(job.phone);
  if (!/^\d{10,15}$/.test(normalized)) {
    throw Object.assign(new Error(`Invalid phone number: ${job.phone}`), { permanent: true });
  }

  let targetJid = `${normalized}@s.whatsapp.net`;
  if (typeof rt.socket.onWhatsApp === "function") {
    try {
      const lookup = await rt.socket.onWhatsApp(normalized);
      const match = Array.isArray(lookup) ? lookup[0] : null;
      if (match && match.exists === false) {
        throw Object.assign(new Error(`Recipient +${normalized} is not registered on WhatsApp.`), {
          permanent: true,
        });
      }
      if (match?.jid) targetJid = match.jid;
    } catch (err) {
      if (err?.permanent) throw err;
    }
  }

  let content;
  const hasCtaButton = Boolean(campaign.button_text?.trim() && campaign.button_url?.trim());

  if (hasCtaButton) {
    let header;
    if (campaign.media_storage_key && campaign.media_type) {
      const { data: asset } = await db
        .from("qr_media_assets")
        .select("data_base64")
        .eq("storage_key", campaign.media_storage_key)
        .maybeSingle();
      if (!asset?.data_base64) {
        throw Object.assign(new Error("Template media attachment could not be found in database."), {
          permanent: true,
        });
      }
      const buffer = Buffer.from(asset.data_base64, "base64");
      if (campaign.media_type === "image") {
        header = { image: buffer };
      } else if (campaign.media_type === "video") {
        header = { video: buffer };
      } else {
        header = {
          document: buffer,
          mimetype: campaign.media_mime || "application/pdf",
          fileName: campaign.media_filename || "attachment",
        };
      }
    }

    content = {
      interactive: {
        ...(header ? { header } : {}),
        body: job.rendered_body,
        nativeFlow: {
          buttons: [
            {
              type: "cta_url",
              text: campaign.button_text.trim(),
              url: campaign.button_url.trim(),
            },
          ],
        },
      },
    };
  } else if (campaign.media_storage_key && campaign.media_type) {
    const { data: asset } = await db
      .from("qr_media_assets")
      .select("data_base64")
      .eq("storage_key", campaign.media_storage_key)
      .maybeSingle();
    if (!asset?.data_base64) {
      throw Object.assign(new Error("Template media attachment could not be found in database."), {
        permanent: true,
      });
    }
    const buffer = Buffer.from(asset.data_base64, "base64");
    if (campaign.media_type === "image") {
      content = {
        image: buffer,
        caption: job.rendered_body || undefined,
        mimetype: campaign.media_mime || "image/jpeg",
      };
    } else if (campaign.media_type === "video") {
      content = {
        video: buffer,
        caption: job.rendered_body || undefined,
        mimetype: campaign.media_mime || "video/mp4",
      };
    } else {
      content = {
        document: buffer,
        mimetype: campaign.media_mime || "application/pdf",
        fileName: campaign.media_filename || "attachment",
        caption: job.rendered_body || undefined,
      };
    }
  } else {
    content = { text: job.rendered_body };
  }

  const sent = await rt.socket.sendMessage(targetJid, content);
  const messageId = sent?.key?.id;
  if (!messageId) throw new Error("WhatsApp did not return a message ID.");
  return messageId;
}

async function recoverStaleJobs() {
  const staleBefore = new Date(Date.now() - STALE_LOCK_MS).toISOString();
  const { data: stale } = await db
    .from("qr_campaign_jobs")
    .select("id, campaign_id, baileys_message_id")
    .eq("status", "sending")
    .lt("locked_at", staleBefore);

  if (!Array.isArray(stale) || !stale.length) return;
  const nowIso = new Date().toISOString();
  const touched = new Set();

  for (const job of stale) {
    if (job.baileys_message_id) {
      await db
        .from("qr_campaign_jobs")
        .update({ status: "sent", sent_at: nowIso, locked_at: null, updated_at: nowIso })
        .eq("id", job.id);
    } else {
      await db
        .from("qr_campaign_jobs")
        .update({ status: "pending", locked_at: null, updated_at: nowIso })
        .eq("id", job.id);
    }
    if (job.campaign_id) touched.add(job.campaign_id);
  }
  for (const cid of touched) await recomputeCampaignStats(cid);
  log("info", "Recovered stale sending jobs after startup", { count: stale.length });
}

async function pollCommands() {
  const { data: rows, error } = await db
    .from("whatsapp_accounts")
    .select("id, desired_action")
    .not("desired_action", "is", null);

  if (error || !Array.isArray(rows)) return;

  for (const row of rows) {
    if (row.desired_action === "connect") {
      await connectAccount(row.id);
    } else if (row.desired_action === "disconnect") {
      await disconnectAccount(row.id);
    } else if (row.desired_action === "logout") {
      await logoutAccount(row.id);
    }
  }
}

async function restoreSavedAccounts() {
  const { data: accounts } = await db
    .from("whatsapp_accounts")
    .select("id, status, session_exists");
  if (!Array.isArray(accounts)) return;

  for (const acc of accounts) {
    if (acc.session_exists && (acc.status === "connected" || acc.status === "connecting")) {
      log("info", "Restoring saved encrypted WhatsApp session", { accountId: acc.id });
      void connectAccount(acc.id);
    }
  }
}

async function schedulerTick() {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  // Promote due scheduled campaigns
  const { data: due } = await db
    .from("qr_campaigns")
    .select("id")
    .eq("status", "scheduled")
    .or(`scheduled_at.is.null,scheduled_at.lte.${nowIso}`);

  for (const row of due || []) {
    await db
      .from("qr_campaigns")
      .update({ status: "running", started_at: nowIso, pause_reason: null, updated_at: nowIso })
      .eq("id", row.id)
      .eq("status", "scheduled");
  }

  const { data: campaigns } = await db
    .from("qr_campaigns")
    .select("*")
    .in("status", ["running", "waiting_connection"])
    .order("created_at", { ascending: true })
    .limit(50);

  if (!Array.isArray(campaigns) || !campaigns.length) return;

  const settings = await getRateSettings();
  const handledAccounts = new Set();

  for (const campaign of campaigns) {
    if (shuttingDown) return;
    const accountId = campaign.account_id;
    if (!accountId) {
      await db
        .from("qr_campaigns")
        .update({
          status: "paused",
          pause_reason: "No WhatsApp account assigned to this campaign (account may have been deleted).",
          updated_at: nowIso,
        })
        .eq("id", campaign.id);
      continue;
    }

    const rt = runtimes.get(accountId);
    const connected = Boolean(rt && rt.status === "connected" && rt.socket);

    if (!connected) {
      if (campaign.status !== "waiting_connection") {
        await db
          .from("qr_campaigns")
          .update({
            status: "waiting_connection",
            pause_reason: "WhatsApp account disconnected. Reconnect to resume automatically.",
            updated_at: nowIso,
          })
          .eq("id", campaign.id);
      }
      continue;
    }

    if (campaign.status === "waiting_connection") {
      await db
        .from("qr_campaigns")
        .update({ status: "running", pause_reason: null, updated_at: nowIso })
        .eq("id", campaign.id);
    }

    // Honor automated batch cooldown breaks (persisted via cooldown_until + in-memory).
    const dbCooldownMs = campaign.cooldown_until ? Date.parse(campaign.cooldown_until) : 0;
    const memCooldownMs = campaignCooldownUntil.get(campaign.id) || 0;
    const cooldownUntilMs = Math.max(
      Number.isFinite(dbCooldownMs) ? dbCooldownMs : 0,
      memCooldownMs
    );
    if (cooldownUntilMs > nowMs) {
      continue;
    }
    if (cooldownUntilMs > 0 || (campaign.pause_reason || "").startsWith("Batch break:")) {
      campaignCooldownUntil.delete(campaign.id);
      await db
        .from("qr_campaigns")
        .update({ cooldown_until: null, pause_reason: null, updated_at: nowIso })
        .eq("id", campaign.id);
    }

    if (handledAccounts.has(accountId)) continue;

    if (!seededAccounts.has(accountId)) {
      const oneHourAgoIso = new Date(nowMs - 3_600_000).toISOString();
      const { data: recent } = await db
        .from("qr_campaign_jobs")
        .select("sent_at")
        .eq("account_id", accountId)
        .gte("sent_at", oneHourAgoIso)
        .not("sent_at", "is", null)
        .limit(250);
      const timestamps = (recent || [])
        .map((r) => Date.parse(r.sent_at))
        .filter((t) => Number.isFinite(t));
      sendHistory.set(accountId, timestamps);
      seededAccounts.add(accountId);
    }

    const limits = {
      min_delay_ms: Math.max(settings.min_delay_ms, campaign.delay_min_ms || settings.min_delay_ms),
      max_delay_ms: Math.max(settings.max_delay_ms, campaign.delay_max_ms || settings.max_delay_ms),
      max_per_minute: Math.min(settings.max_per_minute, campaign.max_per_minute || settings.max_per_minute),
      max_per_hour: settings.max_per_hour,
    };

    if (!checkRateLimit(accountId, limits, nowMs)) continue;

    const { data: candidate } = await db
      .from("qr_campaign_jobs")
      .select("*")
      .eq("campaign_id", campaign.id)
      .eq("status", "pending")
      .or(`next_retry_at.is.null,next_retry_at.lte.${nowIso}`)
      .order("created_at", { ascending: true })
      .limit(1)
      .maybeSingle();

    if (!candidate) {
      await recomputeCampaignStats(campaign.id);
      continue;
    }

    const { data: job } = await db
      .from("qr_campaign_jobs")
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

    if (!job) continue;
    handledAccounts.add(accountId);

    // Re-check opt-in right before send
    let contactQuery = db.from("contacts").select("id, opt_in, opted_out_at");
    contactQuery = job.contact_id ? contactQuery.eq("id", job.contact_id) : contactQuery.eq("phone", job.phone);
    const { data: contact } = await contactQuery.maybeSingle();

    if (!contact || !contact.opt_in || contact.opted_out_at) {
      await db
        .from("qr_campaign_jobs")
        .update({
          status: "skipped",
          locked_at: null,
          last_error: "Skipped: contact opted out or lacks consent.",
          updated_at: new Date().toISOString(),
        })
        .eq("id", job.id);
      await recomputeCampaignStats(campaign.id);
      continue;
    }

    try {
      const messageId = await sendViaAccount(accountId, campaign, job);
      const sentIso = new Date().toISOString();
      recordSend(accountId, limits, Date.now());
      await db
        .from("qr_campaign_jobs")
        .update({
          status: "sent",
          delivery_verified: false,
          baileys_message_id: messageId,
          sent_at: sentIso,
          locked_at: null,
          last_error: null,
          updated_at: sentIso,
        })
        .eq("id", job.id);

      // Trigger an automated random batch break after every N sent messages (if more remain).
      const breakEvery = campaign.batch_break_every || 0;
      const newSentCount = (campaign.sent_count || 0) + 1;
      const remainingPending = Math.max(0, (campaign.pending_count || 0) - 1);
      if (breakEvery > 0 && newSentCount % breakEvery === 0 && remainingPending > 0) {
        const lowSec = Math.max(30, Math.floor(campaign.batch_break_min_sec ?? 120));
        const highSec = Math.max(lowSec, Math.floor(campaign.batch_break_max_sec ?? 300));
        const lowMs = lowSec * 1000;
        const highMs = highSec * 1000;
        const breakMs = lowMs + Math.floor(Math.random() * (highMs - lowMs + 1));
        const untilMs = Date.now() + breakMs;
        const untilIso = new Date(untilMs).toISOString();
        campaignCooldownUntil.set(campaign.id, untilMs);

        const totalSec = Math.round(breakMs / 1000);
        const mins = Math.floor(totalSec / 60);
        const secs = totalSec % 60;
        const durLabel = mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
        await db
          .from("qr_campaigns")
          .update({
            cooldown_until: untilIso,
            pause_reason: `Batch break: pausing ${durLabel} after ${newSentCount} sent (resumes automatically).`,
            updated_at: new Date().toISOString(),
          })
          .eq("id", campaign.id);
        log("info", "Batch break triggered", {
          campaignId: campaign.id,
          duration: durLabel,
          sentCount: newSentCount,
        });
      }
    } catch (err) {
      const errMsg = err?.message || "Send failed";
      if (err?.disconnected) {
        await db
          .from("qr_campaign_jobs")
          .update({
            status: "pending",
            attempts: Math.max(0, (job.attempts || 1) - 1),
            locked_at: null,
            last_error: errMsg,
            updated_at: new Date().toISOString(),
          })
          .eq("id", job.id);
        await db
          .from("qr_campaigns")
          .update({
            status: "waiting_connection",
            pause_reason: "WhatsApp account disconnected mid-campaign. Reconnect to resume.",
            updated_at: new Date().toISOString(),
          })
          .eq("id", campaign.id);
      } else {
        const maxAttempts = Math.max(1, job.max_attempts || (campaign.max_retries ?? 2) + 1);
        if (!err?.permanent && (job.attempts || 1) < maxAttempts) {
          const backoffMs = 30_000 * Math.pow(2, Math.max(0, (job.attempts || 1) - 1));
          await db
            .from("qr_campaign_jobs")
            .update({
              status: "pending",
              locked_at: null,
              next_retry_at: new Date(Date.now() + backoffMs).toISOString(),
              last_error: `Retry scheduled (${job.attempts}/${maxAttempts}): ${errMsg}`,
              updated_at: new Date().toISOString(),
            })
            .eq("id", job.id);
        } else {
          await db
            .from("qr_campaign_jobs")
            .update({
              status: "failed",
              locked_at: null,
              failed_at: new Date().toISOString(),
              last_error: errMsg,
              updated_at: new Date().toISOString(),
            })
            .eq("id", job.id);
        }
      }
    }

    await recomputeCampaignStats(campaign.id);
  }
}

async function writeHeartbeat() {
  const connected = Array.from(runtimes.values()).filter((r) => r.status === "connected").length;
  const nowIso = new Date().toISOString();
  await db.from("qr_worker_status").upsert(
    {
      id: "default",
      last_heartbeat_at: nowIso,
      hostname: os.hostname(),
      active_accounts: connected,
      updated_at: nowIso,
    },
    { onConflict: "id" }
  );
}

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log("info", `Received ${signal}, closing WhatsApp sockets gracefully (preserving sessions)...`);
  for (const rt of runtimes.values()) {
    clearReconnectTimer(rt);
    if (rt.socket) {
      try {
        rt.socket.end(undefined);
      } catch {
        // ignore
      }
      rt.socket = null;
    }
  }
  process.exit(0);
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function main() {
  log("info", "Starting High Reach WhatsApp QR Worker...");
  void resolveBaileysVersion();
  await writeHeartbeat().catch((e) =>
    log("warn", "Heartbeat write failed (have you run supabase/qr_vercel_daemon_upgrade.sql?)", {
      error: e?.message,
    })
  );
  await recoverStaleJobs().catch((e) => log("warn", "Startup recovery warning", { error: e?.message }));
  await restoreSavedAccounts().catch((e) => log("warn", "Session restore warning", { error: e?.message }));

  let lastSchedulerRun = 0;
  let lastHeartbeatRun = 0;

  while (!shuttingDown) {
    const now = Date.now();
    try {
      await pollCommands();
      if (now - lastSchedulerRun >= 3000) {
        lastSchedulerRun = now;
        await schedulerTick();
      }
      if (now - lastHeartbeatRun >= 10_000) {
        lastHeartbeatRun = now;
        await writeHeartbeat();
      }
    } catch (err) {
      log("error", "Worker loop error", { error: err?.message || String(err) });
    }
    await sleep(800);
  }
}

void main();
