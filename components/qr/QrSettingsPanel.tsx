"use client";

import { FormEvent, useEffect, useState } from "react";
import type { QrRateLimitSettings } from "@/lib/qr/types";

interface Props {
  settings: QrRateLimitSettings;
  onRefresh: () => Promise<void>;
  onNotice: (msg: string) => void;
}

export default function QrSettingsPanel({ settings, onRefresh, onNotice }: Props) {
  const [form, setForm] = useState<QrRateLimitSettings>(settings);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setForm(settings);
  }, [settings]);

  async function save(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    try {
      const res = await fetch("/api/qr/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(form),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        onNotice(data.error || "Failed to update conservative rate limits.");
      } else {
        setForm(data.settings);
        onNotice("Saved conservative rate-limit settings.");
        await onRefresh();
      }
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="panel">
      <div className="panelTitle">
        <span>RL</span>
        <h3>Conservative Rate Limits &amp; Safety Bounds</h3>
      </div>
      <p className="muted">
        To reduce the risk of WhatsApp restrictions on unofficial QR-linked accounts, High Reach enforces hard conservative ceilings server-side. Unlimited bulk sending and account-rotation tricks are intentionally prohibited.
      </p>

      <form onSubmit={save} className="stack" style={{ maxWidth: 680 }}>
        <div className="grid two">
          <label>
            Minimum delay between messages (ms)
            <input
              type="number"
              min={3000}
              max={60000}
              step={500}
              value={form.min_delay_ms}
              onChange={(e) => setForm({ ...form, min_delay_ms: Number(e.target.value) })}
              required
            />
            <small className="muted">Safety floor: ≥ 3,000 ms (3s)</small>
          </label>

          <label>
            Maximum delay between messages (ms)
            <input
              type="number"
              min={4000}
              max={120000}
              step={500}
              value={form.max_delay_ms}
              onChange={(e) => setForm({ ...form, max_delay_ms: Number(e.target.value) })}
              required
            />
            <small className="muted">Randomized spacing up to 120,000 ms</small>
          </label>

          <label>
            Max messages per minute (per account)
            <input
              type="number"
              min={1}
              max={20}
              value={form.max_per_minute}
              onChange={(e) => setForm({ ...form, max_per_minute: Number(e.target.value) })}
              required
            />
            <small className="muted">Hard ceiling: 20 messages / min</small>
          </label>

          <label>
            Max messages per hour (per account)
            <input
              type="number"
              min={5}
              max={200}
              value={form.max_per_hour}
              onChange={(e) => setForm({ ...form, max_per_hour: Number(e.target.value) })}
              required
            />
            <small className="muted">Hard ceiling: 200 messages / hour</small>
          </label>

          <label>
            Max recipients per campaign batch
            <input
              type="number"
              min={1}
              max={1000}
              value={form.max_campaign_batch}
              onChange={(e) => setForm({ ...form, max_campaign_batch: Number(e.target.value) })}
              required
            />
            <small className="muted">Hard ceiling: 1,000 recipients per campaign (still paced by hourly/minute &amp; batch-break limits)</small>
          </label>

          <label>
            Max automatic retries on transient errors
            <input
              type="number"
              min={0}
              max={3}
              value={form.max_retries}
              onChange={(e) => setForm({ ...form, max_retries: Number(e.target.value) })}
              required
            />
            <small className="muted">0 to 3 retries with exponential backoff</small>
          </label>
        </div>

        <div>
          <button type="submit" disabled={saving}>
            {saving ? "Saving…" : "Save Rate Limits"}
          </button>
        </div>
      </form>
    </section>
  );
}
