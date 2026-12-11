import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import {
  AccountRateLimiter,
  clampRateLimitSettings,
  QR_SAFETY_BOUNDS,
} from "../lib/qr/rateLimiter";
import {
  deleteAccountSessionDir,
  ensureAccountSessionDir,
  getAccountSessionDir,
  hasSavedSession,
  resolveQrMediaPath,
  saveQrMediaFile,
  deleteQrMediaFile,
} from "../lib/qr/sessionStore";
import {
  decryptSessionPayload,
  encryptSessionPayload,
} from "../lib/qr/supabaseAuthState";

test("clampRateLimitSettings strictly enforces conservative floors and ceilings", () => {
  const aggressive = clampRateLimitSettings({
    min_delay_ms: 10,
    max_delay_ms: 50,
    max_per_minute: 9999,
    max_per_hour: 99999,
    max_campaign_batch: 10000,
    max_retries: 99,
  });

  assert.equal(aggressive.min_delay_ms, QR_SAFETY_BOUNDS.MIN_DELAY_FLOOR_MS);
  assert.equal(aggressive.max_delay_ms, QR_SAFETY_BOUNDS.MAX_DELAY_FLOOR_MS);
  assert.equal(aggressive.max_per_minute, QR_SAFETY_BOUNDS.MAX_PER_MINUTE_CAP);
  assert.equal(aggressive.max_per_hour, QR_SAFETY_BOUNDS.MAX_PER_HOUR_CAP);
  assert.equal(aggressive.max_campaign_batch, QR_SAFETY_BOUNDS.MAX_BATCH_CAP);
  assert.equal(aggressive.max_retries, QR_SAFETY_BOUNDS.MAX_RETRIES_CAP);
});

test("AccountRateLimiter enforces inter-message spacing, per-minute, and per-hour limits", () => {
  const limiter = new AccountRateLimiter();
  const settings = {
    min_delay_ms: 4000,
    max_delay_ms: 4000,
    max_per_minute: 2,
    max_per_hour: 3,
  };

  let t = 1_000_000;
  assert.equal(limiter.check("acc-1", settings, t).allowed, true);
  limiter.recordSend("acc-1", settings, t, () => 0);

  // Too soon (2s < 4s min delay)
  assert.equal(limiter.check("acc-1", settings, t + 2000).allowed, false);

  // Allowed after 4s
  t += 4500;
  assert.equal(limiter.check("acc-1", settings, t).allowed, true);
  limiter.recordSend("acc-1", settings, t, () => 0);

  // Per-minute limit (2/min) hit
  t += 5000;
  const minuteBlocked = limiter.check("acc-1", settings, t);
  assert.equal(minuteBlocked.allowed, false);
  assert.match(minuteBlocked.reason || "", /Per-minute/);

  // After 1 minute passes, 3rd send allowed, then hourly limit (3/hr) kicks in
  t += 61_000;
  assert.equal(limiter.check("acc-1", settings, t).allowed, true);
  limiter.recordSend("acc-1", settings, t, () => 0);

  t += 61_000;
  const hourBlocked = limiter.check("acc-1", settings, t);
  assert.equal(hourBlocked.allowed, false);
  assert.match(hourBlocked.reason || "", /Hourly/);
});

test("sessionStore isolates account directories and blocks path traversal", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "hr-qr-test-"));
  const prev = process.env.WA_DATA_DIR;
  process.env.WA_DATA_DIR = tmpDir;

  try {
    assert.throws(() => getAccountSessionDir("../etc/passwd"), /Invalid WhatsApp account/);
    assert.throws(() => resolveQrMediaPath("../secret.json"), /Invalid media storage key/);

    const acc1 = crypto.randomUUID();
    const acc2 = crypto.randomUUID();
    const dir1 = await ensureAccountSessionDir(acc1);
    const dir2 = await ensureAccountSessionDir(acc2);
    assert.notEqual(dir1, dir2);

    assert.equal(await hasSavedSession(acc1), false);
    await fs.writeFile(path.join(dir1, "creds.json"), JSON.stringify({ me: {} }));
    assert.equal(await hasSavedSession(acc1), true);
    assert.equal(await hasSavedSession(acc2), false);

    await deleteAccountSessionDir(acc1);
    assert.equal(await hasSavedSession(acc1), false);

    const saved = await saveQrMediaFile(Buffer.from("hello-pdf"), "brochure.pdf", "application/pdf");
    assert.equal(saved.mediaType, "document");
    assert.equal(saved.filename, "brochure.pdf");
    await deleteQrMediaFile(saved.storageKey);
  } finally {
    process.env.WA_DATA_DIR = prev;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("supabaseAuthState encrypts and decrypts Baileys payloads with AES-256-GCM and detects tampering", () => {
  const prevKey = process.env.QR_SESSION_ENCRYPTION_KEY;
  process.env.QR_SESSION_ENCRYPTION_KEY = "test-super-secret-key-for-unit-test";
  try {
    const sample = JSON.stringify({ noiseKey: "secret-abc", registrationId: 42 });
    const encrypted = encryptSessionPayload(sample);
    assert.ok(encrypted.startsWith("v1:"));
    assert.equal(encrypted.includes("secret-abc"), false);
    assert.equal(decryptSessionPayload(encrypted), sample);

    // Tampering with ciphertext must fail GCM auth tag check
    const parts = encrypted.split(":");
    parts[3] = Buffer.from("tampered").toString("base64");
    assert.throws(() => decryptSessionPayload(parts.join(":")));
  } finally {
    if (prevKey === undefined) delete process.env.QR_SESSION_ENCRYPTION_KEY;
    else process.env.QR_SESSION_ENCRYPTION_KEY = prevKey;
  }
});
