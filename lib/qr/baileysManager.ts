import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  jidNormalizedUser,
  useMultiFileAuthState,
  type ConnectionState,
  type WASocket,
} from "@whiskeysockets/baileys";
import type { Boom } from "@hapi/boom";
import pino from "pino";
import QRCode from "qrcode";
import { supabaseAdmin } from "@/lib/supabase";
import { normalizePhone } from "@/lib/phone";
import {
  deleteAccountSessionDir,
  ensureAccountSessionDir,
  hasSavedSession,
  readQrMediaBuffer,
} from "./sessionStore";
import { recomputeQrCampaignStats } from "./dbHelpers";
import type { QrAccountStatus, QrAccountView, QrMediaType } from "./types";

const STOP_WORDS = new Set([
  "stop",
  "unsubscribe",
  "cancel",
  "opt out",
  "optout",
  "remove",
  "stop promotions",
]);

const MAX_RECONNECT_ATTEMPTS = 6;
const RECEIPT_RANK: Record<string, number> = {
  pending: 0,
  sending: 0,
  sent: 1,
  delivered: 2,
  read: 3,
};

// Silent logger for Baileys internals so auth credentials/keys are never printed to logs.
const silentBaileysLogger = pino({ level: "silent" });

export class QrSendError extends Error {
  readonly permanent: boolean;
  readonly disconnected: boolean;

  constructor(message: string, opts?: { permanent?: boolean; disconnected?: boolean }) {
    super(message);
    this.name = "QrSendError";
    this.permanent = Boolean(opts?.permanent);
    this.disconnected = Boolean(opts?.disconnected);
  }
}

export interface QrSendPayload {
  phone: string;
  text: string;
  media?: {
    type: QrMediaType;
    storageKey: string;
    filename?: string | null;
    mimeType?: string | null;
  } | null;
  ctaButton?: {
    text: string;
    url: string;
  } | null;
}

export interface QrSendResult {
  messageId: string;
  jid: string;
}

interface AccountRuntime {
  accountId: string;
  socket: WASocket | null;
  status: QrAccountStatus;
  phoneNumber: string | null;
  jid: string | null;
  pushName: string | null;
  qrDataUrl: string | null;
  qrGeneratedAt: string | null;
  lastConnectedAt: string | null;
  lastDisconnectedAt: string | null;
  lastError: string | null;
  manualDisconnect: boolean;
  reconnectAttempts: number;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  connectingPromise: Promise<void> | null;
  generation: number;
}

export type BaileysSocketFactory = (params: {
  accountId: string;
  sessionDir: string;
}) => Promise<{
  socket: WASocket;
  saveCreds: () => Promise<void>;
}>;

function logOp(level: "info" | "warn" | "error", msg: string, meta?: Record<string, unknown>) {
  // Never pass session paths, auth state, creds, or QR strings to meta.
  const payload = meta ? ` ${JSON.stringify(meta)}` : "";
  const line = `[QR-Baileys] ${msg}${payload}`;
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.info(line);
}

function extractPhoneFromJid(jid: string | null | undefined): string | null {
  if (!jid) return null;
  try {
    const normalized = jidNormalizedUser(jid);
    const local = normalized.split("@")[0]?.split(":")[0] || "";
    const digits = local.replace(/\D/g, "");
    return digits || null;
  } catch {
    const digits = String(jid).split("@")[0]?.split(":")[0]?.replace(/\D/g, "") || "";
    return digits || null;
  }
}

function extractIncomingText(message: any): string {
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

function mapBaileysReceiptStatus(statusCode: number | null | undefined): "sent" | "delivered" | "read" | null {
  // Baileys proto.WebMessageInfo.Status:
  // 0=ERROR, 1=PENDING, 2=SERVER_ACK, 3=DELIVERY_ACK, 4=READ, 5=PLAYED
  if (statusCode === 2) return "sent";
  if (statusCode === 3) return "delivered";
  if (statusCode === 4 || statusCode === 5) return "read";
  return null;
}

async function defaultSocketFactory(params: {
  accountId: string;
  sessionDir: string;
}): Promise<{ socket: WASocket; saveCreds: () => Promise<void> }> {
  const { state, saveCreds } = await useMultiFileAuthState(params.sessionDir);

  let version: [number, number, number] | undefined;
  try {
    const latest = await fetchLatestBaileysVersion();
    if (Array.isArray(latest?.version) && latest.version.length === 3) {
      version = latest.version;
    }
  } catch {
    // Fall back to Baileys built-in version if version fetch is temporarily unreachable.
  }

  const socket = makeWASocket({
    ...(version ? { version } : {}),
    auth: state,
    logger: silentBaileysLogger as any,
    browser: Browsers.ubuntu("HighReach Campaign Manager"),
    markOnlineOnConnect: false,
    syncFullHistory: false,
    generateHighQualityLinkPreview: false,
    connectTimeoutMs: 30_000,
    defaultQueryTimeoutMs: 30_000,
    keepAliveIntervalMs: 25_000,
  });

  return { socket, saveCreds };
}

export class BaileysManager {
  private readonly runtimes = new Map<string, AccountRuntime>();
  private readonly socketFactory: BaileysSocketFactory;
  private restored = false;

  constructor(opts?: { socketFactory?: BaileysSocketFactory }) {
    this.socketFactory = opts?.socketFactory || defaultSocketFactory;
  }

  private getOrCreateRuntime(accountId: string): AccountRuntime {
    let rt = this.runtimes.get(accountId);
    if (!rt) {
      rt = {
        accountId,
        socket: null,
        status: "disconnected",
        phoneNumber: null,
        jid: null,
        pushName: null,
        qrDataUrl: null,
        qrGeneratedAt: null,
        lastConnectedAt: null,
        lastDisconnectedAt: null,
        lastError: null,
        manualDisconnect: false,
        reconnectAttempts: 0,
        reconnectTimer: null,
        connectingPromise: null,
        generation: 0,
      };
      this.runtimes.set(accountId, rt);
    }
    return rt;
  }

  private clearReconnectTimer(rt: AccountRuntime) {
    if (rt.reconnectTimer) {
      clearTimeout(rt.reconnectTimer);
      rt.reconnectTimer = null;
    }
  }

  private async persistAccountRow(accountId: string, fields: Record<string, any>) {
    const db = supabaseAdmin();
    if (!db) return;
    try {
      await (db.from("whatsapp_accounts") as any)
        .update({
          ...fields,
          updated_at: new Date().toISOString(),
        })
        .eq("id", accountId);
    } catch (err: any) {
      logOp("warn", "Failed updating whatsapp_accounts row", {
        accountId,
        error: err?.message,
      });
    }
  }

  getRuntimeStatus(accountId: string): QrAccountStatus {
    return this.runtimes.get(accountId)?.status || "disconnected";
  }

  isAccountConnected(accountId: string): boolean {
    const rt = this.runtimes.get(accountId);
    return Boolean(rt && rt.status === "connected" && rt.socket);
  }

  /**
   * Returns a strictly sanitized view for the frontend (zero credentials or session paths).
   */
  async buildAccountView(dbRow: any): Promise<QrAccountView> {
    const rt = this.runtimes.get(dbRow.id);
    const sessionExists = await hasSavedSession(dbRow.id);
    const status: QrAccountStatus = rt ? rt.status : "disconnected";

    return {
      id: dbRow.id,
      label: dbRow.label,
      status,
      phoneNumber: rt?.phoneNumber ?? dbRow.phone_number ?? null,
      pushName: rt?.pushName ?? dbRow.push_name ?? null,
      sessionExists,
      qrDataUrl: status === "connecting" ? rt?.qrDataUrl ?? null : null,
      qrGeneratedAt: status === "connecting" ? rt?.qrGeneratedAt ?? null : null,
      lastConnectedAt: rt?.lastConnectedAt ?? dbRow.last_connected_at ?? null,
      lastDisconnectedAt: rt?.lastDisconnectedAt ?? dbRow.last_disconnected_at ?? null,
      lastError: rt?.lastError ?? dbRow.last_error ?? null,
      createdAt: dbRow.created_at,
    };
  }

  async connectAccount(accountId: string): Promise<void> {
    const rt = this.getOrCreateRuntime(accountId);
    if (rt.status === "connected" && rt.socket) {
      return;
    }
    if (rt.connectingPromise) {
      return rt.connectingPromise;
    }

    rt.manualDisconnect = false;
    this.clearReconnectTimer(rt);

    const run = async () => {
      const generation = ++rt.generation;

      // Close any stale socket before opening a new one.
      if (rt.socket) {
        try {
          rt.socket.end(undefined);
        } catch {
          // ignore
        }
        rt.socket = null;
      }

      rt.status = "connecting";
      rt.lastError = null;
      await this.persistAccountRow(accountId, {
        status: "connecting",
        last_error: null,
      });

      try {
        const sessionDir = await ensureAccountSessionDir(accountId);
        const { socket, saveCreds } = await this.socketFactory({
          accountId,
          sessionDir,
        });

        // If another disconnect/connect superseded us while awaiting auth/version, close quietly.
        if (rt.generation !== generation || rt.manualDisconnect) {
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
          } catch (err: any) {
            logOp("error", "Failed saving auth credentials", {
              accountId,
              error: err?.message,
            });
          }
        });

        socket.ev.on("connection.update", (update: Partial<ConnectionState>) => {
          void this.handleConnectionUpdate(accountId, generation, update);
        });

        socket.ev.on("messages.update", (updates: any[]) => {
          void this.handleMessageReceipts(accountId, updates);
        });

        socket.ev.on("messages.upsert", (event: any) => {
          void this.handleInboundMessages(accountId, event);
        });
      } catch (err: any) {
        if (rt.generation !== generation) return;
        rt.status = "disconnected";
        rt.qrDataUrl = null;
        rt.qrGeneratedAt = null;
        rt.lastError = err?.message || "Failed to initialize WhatsApp connection.";
        rt.lastDisconnectedAt = new Date().toISOString();
        logOp("error", "Account connection initialization failed", {
          accountId,
          error: rt.lastError,
        });
        await this.persistAccountRow(accountId, {
          status: "disconnected",
          last_disconnected_at: rt.lastDisconnectedAt,
          last_error: rt.lastError,
        });
        throw err;
      } finally {
        if (rt.generation === generation) {
          rt.connectingPromise = null;
        }
      }
    };

    rt.connectingPromise = run();
    return rt.connectingPromise;
  }

  private async handleConnectionUpdate(
    accountId: string,
    generation: number,
    update: Partial<ConnectionState>
  ) {
    const rt = this.runtimes.get(accountId);
    if (!rt || rt.generation !== generation) return;

    if (update.qr) {
      try {
        const dataUrl = await QRCode.toDataURL(update.qr, {
          width: 280,
          margin: 2,
          errorCorrectionLevel: "M",
        });
        if (rt.generation !== generation) return;
        rt.status = "connecting";
        rt.qrDataUrl = dataUrl;
        rt.qrGeneratedAt = new Date().toISOString();
        rt.lastError = null;
        logOp("info", "QR code generated awaiting Linked Devices scan", { accountId });
      } catch (err: any) {
        logOp("error", "QR rendering failed", { accountId, error: err?.message });
      }
    }

    if (update.connection === "connecting") {
      rt.status = "connecting";
      await this.persistAccountRow(accountId, { status: "connecting" });
    }

    if (update.connection === "open") {
      rt.status = "connected";
      rt.qrDataUrl = null;
      rt.qrGeneratedAt = null;
      rt.reconnectAttempts = 0;
      rt.lastError = null;
      rt.lastConnectedAt = new Date().toISOString();

      const rawJid = rt.socket?.user?.id || null;
      rt.jid = rawJid ? jidNormalizedUser(rawJid) : null;
      rt.phoneNumber = extractPhoneFromJid(rawJid);
      rt.pushName = rt.socket?.user?.name || null;

      logOp("info", "WhatsApp account connected", {
        accountId,
        phoneNumber: rt.phoneNumber,
      });

      await this.persistAccountRow(accountId, {
        status: "connected",
        phone_number: rt.phoneNumber,
        jid: rt.jid,
        push_name: rt.pushName,
        session_exists: true,
        last_connected_at: rt.lastConnectedAt,
        last_error: null,
      });
      return;
    }

    if (update.connection === "close") {
      const boomErr = update.lastDisconnect?.error as Boom | undefined;
      const statusCode = boomErr?.output?.statusCode;
      const errMsg = boomErr?.message || "Connection closed";

      rt.socket = null;
      rt.qrDataUrl = null;
      rt.qrGeneratedAt = null;
      rt.lastDisconnectedAt = new Date().toISOString();

      if (rt.manualDisconnect) {
        rt.status = "disconnected";
        rt.lastError = null;
        await this.persistAccountRow(accountId, {
          status: "disconnected",
          last_disconnected_at: rt.lastDisconnectedAt,
          last_error: null,
        });
        logOp("info", "Account manually disconnected", { accountId });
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
        rt.lastError = "Device was logged out. Scan a new QR code to reconnect.";
        await deleteAccountSessionDir(accountId);
        await this.persistAccountRow(accountId, {
          status: "disconnected",
          session_exists: false,
          last_disconnected_at: rt.lastDisconnectedAt,
          last_error: rt.lastError,
        });
        logOp("warn", "Account logged out by WhatsApp; isolated session purged", {
          accountId,
          statusCode,
        });
        return;
      }

      if (isReplaced) {
        rt.status = "disconnected";
        rt.reconnectAttempts = 0;
        rt.lastError = "Session replaced by another active client. Click Reconnect to take over.";
        await this.persistAccountRow(accountId, {
          status: "disconnected",
          last_disconnected_at: rt.lastDisconnectedAt,
          last_error: rt.lastError,
        });
        logOp("warn", "Account connection replaced; auto-reconnect halted", { accountId });
        return;
      }

      if (isForbidden) {
        rt.status = "disconnected";
        rt.reconnectAttempts = 0;
        rt.lastError = "Connection rejected (403 Forbidden). Check WhatsApp account health.";
        await this.persistAccountRow(accountId, {
          status: "disconnected",
          last_disconnected_at: rt.lastDisconnectedAt,
          last_error: rt.lastError,
        });
        logOp("error", "Account connection forbidden (403)", { accountId });
        return;
      }

      // Recoverable disconnect (restartRequired 515, connectionLost 408, connectionClosed 428, etc.)
      if (rt.reconnectAttempts < MAX_RECONNECT_ATTEMPTS) {
        const attempt = ++rt.reconnectAttempts;
        const delayMs =
          statusCode === DisconnectReason.restartRequired
            ? 1000
            : Math.min(30_000, 1500 * Math.pow(2, attempt - 1));

        rt.status = "connecting";
        rt.lastError = `Reconnecting (attempt ${attempt}/${MAX_RECONNECT_ATTEMPTS}): ${errMsg}`;
        await this.persistAccountRow(accountId, {
          status: "connecting",
          last_disconnected_at: rt.lastDisconnectedAt,
          last_error: rt.lastError,
        });

        logOp("info", "Scheduling safe reconnect", {
          accountId,
          statusCode,
          attempt,
          delayMs,
        });

        this.clearReconnectTimer(rt);
        rt.reconnectTimer = setTimeout(() => {
          rt.reconnectTimer = null;
          if (!rt.manualDisconnect) {
            void this.connectAccount(accountId).catch(() => {});
          }
        }, delayMs);
      } else {
        rt.status = "disconnected";
        rt.lastError = `Disconnected after ${MAX_RECONNECT_ATTEMPTS} reconnect attempts: ${errMsg}`;
        await this.persistAccountRow(accountId, {
          status: "disconnected",
          last_disconnected_at: rt.lastDisconnectedAt,
          last_error: rt.lastError,
        });
        logOp("warn", "Max reconnect attempts exhausted", { accountId, statusCode });
      }
    }
  }

  async disconnectAccount(accountId: string): Promise<void> {
    const rt = this.getOrCreateRuntime(accountId);
    rt.manualDisconnect = true;
    rt.generation++;
    this.clearReconnectTimer(rt);

    if (rt.socket) {
      try {
        rt.socket.end(undefined);
      } catch {
        // ignore
      }
      rt.socket = null;
    }

    rt.status = "disconnected";
    rt.qrDataUrl = null;
    rt.qrGeneratedAt = null;
    rt.lastError = null;
    rt.lastDisconnectedAt = new Date().toISOString();
    rt.reconnectAttempts = 0;

    await this.persistAccountRow(accountId, {
      status: "disconnected",
      last_disconnected_at: rt.lastDisconnectedAt,
      last_error: null,
    });
  }

  async logoutAccount(accountId: string): Promise<void> {
    const rt = this.getOrCreateRuntime(accountId);
    rt.manualDisconnect = true;
    rt.generation++;
    this.clearReconnectTimer(rt);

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

    await deleteAccountSessionDir(accountId);

    rt.status = "disconnected";
    rt.phoneNumber = null;
    rt.jid = null;
    rt.pushName = null;
    rt.qrDataUrl = null;
    rt.qrGeneratedAt = null;
    rt.lastError = null;
    rt.lastDisconnectedAt = new Date().toISOString();
    rt.reconnectAttempts = 0;

    await this.persistAccountRow(accountId, {
      status: "disconnected",
      phone_number: null,
      jid: null,
      push_name: null,
      session_exists: false,
      last_disconnected_at: rt.lastDisconnectedAt,
      last_error: null,
    });

    logOp("info", "Account logged out and session cleared", { accountId });
  }

  async removeAccountRuntime(accountId: string): Promise<void> {
    await this.logoutAccount(accountId);
    this.runtimes.delete(accountId);
  }

  /**
   * Sends a text or media message through the explicitly chosen connected account.
   * Never rotates accounts. Verifies connection & WhatsApp registration first.
   */
  async sendMessage(accountId: string, payload: QrSendPayload): Promise<QrSendResult> {
    const rt = this.runtimes.get(accountId);
    if (!rt || rt.status !== "connected" || !rt.socket) {
      throw new QrSendError("Selected WhatsApp account is not connected.", {
        disconnected: true,
      });
    }

    const normalized = normalizePhone(payload.phone);
    if (!/^\d{10,15}$/.test(normalized)) {
      throw new QrSendError(`Invalid phone number: ${payload.phone}`, { permanent: true });
    }

    let targetJid = `${normalized}@s.whatsapp.net`;

    // Verify the recipient exists on WhatsApp before sending to prevent wasted retries.
    if (typeof rt.socket.onWhatsApp === "function") {
      try {
        const lookup = await rt.socket.onWhatsApp(normalized);
        const match = Array.isArray(lookup) ? lookup[0] : null;
        if (match && match.exists === false) {
          throw new QrSendError(`Recipient +${normalized} is not registered on WhatsApp.`, {
            permanent: true,
          });
        }
        if (match?.jid) {
          targetJid = match.jid;
        }
      } catch (err: any) {
        if (err instanceof QrSendError) throw err;
        // Transient lookup error — continue to send attempt or let send surface connection state.
      }
    }

    let content: any;
    const hasCtaButton = Boolean(payload.ctaButton?.text?.trim() && payload.ctaButton?.url?.trim());

    if (hasCtaButton) {
      let header: Record<string, any> | undefined;
      if (payload.media?.storageKey && payload.media?.type) {
        const buffer = await readQrMediaBuffer(payload.media.storageKey);
        if (payload.media.type === "image") {
          header = { image: buffer };
        } else if (payload.media.type === "video") {
          header = { video: buffer };
        } else {
          header = {
            document: buffer,
            mimetype: payload.media.mimeType || "application/pdf",
            fileName: payload.media.filename || "attachment",
          };
        }
      }

      content = {
        interactive: {
          ...(header ? { header } : {}),
          body: payload.text,
          nativeFlow: {
            buttons: [
              {
                type: "cta_url",
                text: payload.ctaButton!.text.trim(),
                url: payload.ctaButton!.url.trim(),
              },
            ],
          },
        },
      };
    } else if (payload.media?.storageKey && payload.media?.type) {
      const buffer = await readQrMediaBuffer(payload.media.storageKey);
      if (payload.media.type === "image") {
        content = {
          image: buffer,
          caption: payload.text || undefined,
          mimetype: payload.media.mimeType || "image/jpeg",
        };
      } else if (payload.media.type === "video") {
        content = {
          video: buffer,
          caption: payload.text || undefined,
          mimetype: payload.media.mimeType || "video/mp4",
        };
      } else {
        content = {
          document: buffer,
          mimetype: payload.media.mimeType || "application/pdf",
          fileName: payload.media.filename || "attachment",
          caption: payload.text || undefined,
        };
      }
    } else {
      content = { text: payload.text };
    }

    try {
      const sent = await rt.socket.sendMessage(targetJid, content);
      const messageId = sent?.key?.id;
      if (!messageId) {
        throw new QrSendError("WhatsApp did not return a message ID.");
      }
      return { messageId, jid: targetJid };
    } catch (err: any) {
      if (err instanceof QrSendError) throw err;
      const msg = String(err?.message || "Failed to send WhatsApp message");
      const disconnected =
        rt.status !== "connected" ||
        /connection closed|not open|disconnected|socket/i.test(msg);
      throw new QrSendError(msg, { disconnected });
    }
  }

  /**
   * Handles verified receipt updates from Baileys (`SERVER_ACK`, `DELIVERY_ACK`, `READ`, `PLAYED`).
   * Delivery/Read are ONLY marked when Baileys emits actual receipt confirmation.
   */
  private async handleMessageReceipts(accountId: string, updates: any[]) {
    const db = supabaseAdmin();
    if (!db || !Array.isArray(updates) || !updates.length) return;

    const touchedCampaigns = new Set<string>();

    for (const item of updates) {
      const messageId = item?.key?.id;
      const mapped = mapBaileysReceiptStatus(item?.update?.status);
      if (!messageId || !mapped) continue;

      const { data: job } = await (db.from("qr_campaign_jobs") as any)
        .select("id, campaign_id, status")
        .eq("baileys_message_id", messageId)
        .maybeSingle();

      if (!job) continue;

      const currentRank = RECEIPT_RANK[job.status] ?? 0;
      const nextRank = RECEIPT_RANK[mapped] ?? 0;
      if (nextRank <= currentRank) continue;

      const nowIso = new Date().toISOString();
      const patch: Record<string, any> = {
        status: mapped,
        updated_at: nowIso,
      };
      if (mapped === "sent") {
        patch.sent_at = nowIso;
      } else if (mapped === "delivered") {
        patch.delivery_verified = true;
        patch.delivered_at = nowIso;
      } else if (mapped === "read") {
        patch.delivery_verified = true;
        patch.read_at = nowIso;
      }

      await (db.from("qr_campaign_jobs") as any).update(patch).eq("id", job.id);
      if (job.campaign_id) touchedCampaigns.add(job.campaign_id);
    }

    for (const campaignId of touchedCampaigns) {
      await recomputeQrCampaignStats(campaignId);
    }

    if (touchedCampaigns.size) {
      logOp("info", "Updated verified message receipt statuses", {
        accountId,
        campaignsUpdated: touchedCampaigns.size,
      });
    }
  }

  /**
   * Records inbound replies and enforces automatic STOP opt-out on QR-connected accounts.
   */
  private async handleInboundMessages(accountId: string, event: any) {
    const db = supabaseAdmin();
    if (!db || event?.type !== "notify" || !Array.isArray(event?.messages)) return;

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

      const rawPhone = extractPhoneFromJid(rawJid);
      const phone = rawPhone ? normalizePhone(rawPhone) : "";
      if (!phone) continue;

      const text = extractIncomingText(msg.message);
      const messageId = msg.key.id || `qr_${accountId}_${Date.now()}_${phone}`;
      const tsSeconds = Number(msg.messageTimestamp);
      const receivedAt =
        Number.isFinite(tsSeconds) && tsSeconds > 0
          ? new Date(tsSeconds * 1000).toISOString()
          : new Date().toISOString();

      try {
        await (db.from("inbound_messages") as any).upsert(
          {
            meta_message_id: messageId,
            phone,
            profile_name: msg.pushName || null,
            type: "qr_inbound",
            text: text || null,
            received_at: receivedAt,
          },
          { onConflict: "meta_message_id" }
        );
      } catch {
        // Ignore non-fatal inbound log errors
      }

      if (text && STOP_WORDS.has(text.toLowerCase())) {
        await (db.from("contacts") as any)
          .update({
            opt_in: false,
            opted_out_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          })
          .eq("phone", phone);

        logOp("info", "Processed automatic STOP opt-out from QR inbound message", {
          accountId,
          phone,
        });
      }
    }
  }

  /**
   * Safely restores accounts that have persisted local sessions on server restart.
   */
  async restoreSavedSessionsOnce(): Promise<void> {
    if (this.restored) return;
    this.restored = true;

    const db = supabaseAdmin();
    if (!db) return;

    const { data: accounts, error } = await (db.from("whatsapp_accounts") as any)
      .select("id, status, session_exists")
      .order("created_at", { ascending: true });

    if (error || !Array.isArray(accounts)) return;

    for (const acc of accounts) {
      const exists = await hasSavedSession(acc.id);
      if (exists && (acc.status === "connected" || acc.status === "connecting" || acc.session_exists)) {
        logOp("info", "Restoring persisted WhatsApp session after server startup", {
          accountId: acc.id,
        });
        void this.connectAccount(acc.id).catch((err) => {
          logOp("warn", "Auto-restore failed for account", {
            accountId: acc.id,
            error: err?.message,
          });
        });
      } else if (!exists && acc.status !== "disconnected") {
        await this.persistAccountRow(acc.id, {
          status: "disconnected",
          session_exists: false,
        });
      }
    }
  }
}

const globalForBaileys = globalThis as unknown as {
  __hrBaileysManager?: BaileysManager;
};

export function getBaileysManager(): BaileysManager {
  if (!globalForBaileys.__hrBaileysManager) {
    globalForBaileys.__hrBaileysManager = new BaileysManager();
  }
  return globalForBaileys.__hrBaileysManager;
}
