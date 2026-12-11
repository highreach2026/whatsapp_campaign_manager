import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { DisconnectReason } from "@whiskeysockets/baileys";
import { BaileysManager, QrSendError } from "../lib/qr/baileysManager";
import { hasSavedSession } from "../lib/qr/sessionStore";

class MockBaileysSocket {
  ev = new EventEmitter();
  user: { id?: string; name?: string } | undefined = undefined;
  ended = false;
  loggedOut = false;
  onWhatsAppResult: Array<{ exists: boolean; jid: string }> = [
    { exists: true, jid: "919876543210@s.whatsapp.net" },
  ];
  sentMessages: Array<{ jid: string; content: any }> = [];

  async onWhatsApp(phone: string) {
    return this.onWhatsAppResult.map((r) => ({ ...r, jid: r.jid || `${phone}@s.whatsapp.net` }));
  }

  async sendMessage(jid: string, content: any) {
    this.sentMessages.push({ jid, content });
    return { key: { id: `baileys_msg_${this.sentMessages.length}` } };
  }

  async logout() {
    this.loggedOut = true;
    this.ended = true;
  }

  end() {
    this.ended = true;
  }
}

test("BaileysManager handles QR emission, connection open, redaction, logout, and multi-account isolation", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "hr-baileys-test-"));
  const prev = process.env.WA_DATA_DIR;
  process.env.WA_DATA_DIR = tmpDir;

  const socketsByAccount = new Map<string, MockBaileysSocket[]>();

  const manager = new BaileysManager({
    socketFactory: async ({ accountId, sessionDir }) => {
      const sock = new MockBaileysSocket();
      const list = socketsByAccount.get(accountId) || [];
      list.push(sock);
      socketsByAccount.set(accountId, list);
      return {
        socket: sock as any,
        saveCreds: async () => {
          await fs.writeFile(path.join(sessionDir, "creds.json"), '{"secret":"never_expose"}');
        },
      };
    },
  });

  try {
    const acc1 = crypto.randomUUID();
    const acc2 = crypto.randomUUID();

    await manager.connectAccount(acc1);
    const sock1 = socketsByAccount.get(acc1)![0];

    // Emit QR code
    sock1.ev.emit("connection.update", { qr: "2@sample-qr-token-string" });
    await new Promise((r) => setTimeout(r, 80));

    const viewQr = await manager.buildAccountView({
      id: acc1,
      label: "Line 1",
      created_at: new Date().toISOString(),
    });
    assert.equal(viewQr.status, "connecting");
    assert.ok(viewQr.qrDataUrl?.startsWith("data:image/png;base64,"));
    // Ensure no secret/session paths exist on view
    assert.equal("secret" in (viewQr as any), false);
    assert.equal("sessionDir" in (viewQr as any), false);

    // Emit creds.update + connection open
    sock1.user = { id: "919876543210:12@s.whatsapp.net", name: "High Reach Ops" };
    sock1.ev.emit("creds.update", {});
    sock1.ev.emit("connection.update", { connection: "open" });
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(manager.isAccountConnected(acc1), true);
    assert.equal(manager.isAccountConnected(acc2), false); // isolated!
    assert.equal(await hasSavedSession(acc1), true);

    const viewOpen = await manager.buildAccountView({
      id: acc1,
      label: "Line 1",
      created_at: new Date().toISOString(),
    });
    assert.equal(viewOpen.status, "connected");
    assert.equal(viewOpen.phoneNumber, "919876543210");
    assert.equal(viewOpen.pushName, "High Reach Ops");
    assert.equal(viewOpen.qrDataUrl, null); // cleared after connect

    // Send message on connected account
    const sent = await manager.sendMessage(acc1, {
      phone: "9876543210",
      text: "Hello world 👋",
    });
    assert.equal(sent.messageId, "baileys_msg_1");
    assert.equal(sock1.sentMessages.length, 1);

    // Send message with hidden Website CTA URL button via interactive nativeFlow
    const sentCta = await manager.sendMessage(acc1, {
      phone: "9876543210",
      text: "Tap below to explore our services!",
      ctaButton: { text: "Visit Website", url: "https://highreach.media" },
    });
    assert.equal(sentCta.messageId, "baileys_msg_2");
    const ctaPayload = sock1.sentMessages[1].content;
    assert.equal(ctaPayload.interactive.body, "Tap below to explore our services!");
    assert.equal(ctaPayload.interactive.body.includes("https://"), false);
    assert.deepEqual(ctaPayload.interactive.nativeFlow.buttons, [
      { type: "cta_url", text: "Visit Website", url: "https://highreach.media" },
    ]);

    // Unregistered WhatsApp recipient throws permanent QrSendError
    sock1.onWhatsAppResult = [{ exists: false, jid: "919999999999@s.whatsapp.net" }];
    await assert.rejects(
      () => manager.sendMessage(acc1, { phone: "9999999999", text: "Hi" }),
      (err: any) => err instanceof QrSendError && err.permanent === true
    );

    // Disconnected account cannot send
    await assert.rejects(
      () => manager.sendMessage(acc2, { phone: "9876543210", text: "Hi" }),
      (err: any) => err instanceof QrSendError && err.disconnected === true
    );

    // Logout revokes socket and deletes isolated session folder
    await manager.logoutAccount(acc1);
    assert.equal(sock1.loggedOut, true);
    assert.equal(manager.isAccountConnected(acc1), false);
    assert.equal(await hasSavedSession(acc1), false);
  } finally {
    process.env.WA_DATA_DIR = prev;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("BaileysManager handles loggedOut without reconnect loop and reconnects on restartRequired", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "hr-baileys-reconn-"));
  const prev = process.env.WA_DATA_DIR;
  process.env.WA_DATA_DIR = tmpDir;

  let connectCalls = 0;
  let lastSocket: MockBaileysSocket | null = null;

  const manager = new BaileysManager({
    socketFactory: async ({ sessionDir }) => {
      connectCalls++;
      const sock = new MockBaileysSocket();
      lastSocket = sock;
      await fs.writeFile(path.join(sessionDir, "creds.json"), "{}");
      return { socket: sock as any, saveCreds: async () => {} };
    },
  });

  try {
    const acc = crypto.randomUUID();
    await manager.connectAccount(acc);
    assert.equal(connectCalls, 1);

    // Emit restartRequired (515) -> should trigger reconnect after 1000ms
    lastSocket!.ev.emit("connection.update", {
      connection: "close",
      lastDisconnect: {
        error: { output: { statusCode: DisconnectReason.restartRequired }, message: "Stream Errored" },
      },
    });
    assert.equal(manager.getRuntimeStatus(acc), "connecting");

    await new Promise((r) => setTimeout(r, 1150));
    assert.equal(connectCalls, 2);

    // Emit loggedOut (401) -> should wipe session and NOT reconnect
    lastSocket!.ev.emit("connection.update", {
      connection: "close",
      lastDisconnect: {
        error: { output: { statusCode: DisconnectReason.loggedOut }, message: "Logged out" },
      },
    });
    await new Promise((r) => setTimeout(r, 60));

    assert.equal(manager.getRuntimeStatus(acc), "disconnected");
    assert.equal(await hasSavedSession(acc), false);

    // Verify no extra reconnect happened
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(connectCalls, 2);
  } finally {
    process.env.WA_DATA_DIR = prev;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
