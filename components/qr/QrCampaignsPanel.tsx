"use client";

import { FormEvent, useMemo, useState } from "react";
import { renderQrTemplate, SAMPLE_PREVIEW_CONTACT } from "@/lib/qr/templateEngine";
import type {
  ContactGroup,
  QrAccountView,
  QrCampaign,
  QrContact,
  QrRateLimitSettings,
  QrTemplate,
} from "@/lib/qr/types";

interface Props {
  accounts: QrAccountView[];
  templates: QrTemplate[];
  contacts: QrContact[];
  groups: ContactGroup[];
  campaigns: QrCampaign[];
  settings: QrRateLimitSettings;
  onRefresh: () => Promise<void>;
  onNotice: (msg: string) => void;
  onInspectCampaign: (campaignId: string) => void;
}

export default function QrCampaignsPanel({
  accounts,
  templates,
  contacts,
  groups,
  campaigns,
  settings,
  onRefresh,
  onNotice,
  onInspectCampaign,
}: Props) {
  const [name, setName] = useState("");
  const [accountId, setAccountId] = useState("");
  const [templateId, setTemplateId] = useState("");
  const [selectedGroups, setSelectedGroups] = useState<string[]>([]);
  const [selectedContacts, setSelectedContacts] = useState<string[]>([]);
  const [scheduleMode, setScheduleMode] = useState<"now" | "scheduled">("now");
  const [scheduledLocal, setScheduledLocal] = useState("");
  const [missingVariableMode, setMissingVariableMode] = useState<"skip" | "blank">("skip");
  const [enableBatchBreak, setEnableBatchBreak] = useState(true);
  const [batchBreakEvery, setBatchBreakEvery] = useState(30);
  const [batchBreakMinSec, setBatchBreakMinSec] = useState(120);
  const [batchBreakMaxSec, setBatchBreakMaxSec] = useState(300);
  const [submitting, setSubmitting] = useState(false);

  const [rescheduleId, setRescheduleId] = useState<string | null>(null);
  const [rescheduleValue, setRescheduleValue] = useState("");
  const [actionBusyId, setActionBusyId] = useState<string | null>(null);

  const eligibleContacts = useMemo(
    () => contacts.filter((c) => c.opt_in && !c.opted_out_at),
    [contacts]
  );

  const selectedTemplate = useMemo(
    () => templates.find((t) => t.id === templateId) || null,
    [templates, templateId]
  );

  const selectedAccount = useMemo(
    () => accounts.find((a) => a.id === accountId) || null,
    [accounts, accountId]
  );

  // Deduplicated unique opted-in recipient count across selected groups + contacts.
  const deduplicatedEligibleCount = useMemo(() => {
    const eligibleById = new Map<string, QrContact>();
    for (const c of eligibleContacts) eligibleById.set(c.id, c);

    const phones = new Set<string>();
    for (const id of selectedContacts) {
      const c = eligibleById.get(id);
      if (c) phones.add(c.phone);
    }
    for (const gId of selectedGroups) {
      const grp = groups.find((g) => g.id === gId);
      for (const mId of grp?.memberIds || []) {
        const c = eligibleById.get(mId);
        if (c) phones.add(c.phone);
      }
    }
    return phones.size;
  }, [eligibleContacts, selectedContacts, selectedGroups, groups]);

  const previewSampleContact = useMemo(() => {
    const firstId = selectedContacts[0];
    if (firstId) {
      const match = eligibleContacts.find((c) => c.id === firstId);
      if (match) return match;
    }
    return eligibleContacts[0] || SAMPLE_PREVIEW_CONTACT;
  }, [selectedContacts, eligibleContacts]);

  const renderedPreview = useMemo(() => {
    if (!selectedTemplate) return null;
    return renderQrTemplate(selectedTemplate.body, previewSampleContact, {
      fallbackForMissing: missingVariableMode === "blank" ? "" : undefined,
    });
  }, [selectedTemplate, previewSampleContact, missingVariableMode]);

  function toggleGroup(id: string) {
    setSelectedGroups((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  }

  function toggleContact(id: string) {
    setSelectedContacts((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  }

  function toggleAllContacts() {
    if (selectedContacts.length > 0) setSelectedContacts([]);
    else setSelectedContacts(eligibleContacts.slice(0, settings.max_campaign_batch).map((c) => c.id));
  }

  function trimToBatchLimit() {
    setSelectedGroups([]);
    setSelectedContacts((prev) => {
      if (prev.length > settings.max_campaign_batch) {
        return prev.slice(0, settings.max_campaign_batch);
      }
      return eligibleContacts.slice(0, settings.max_campaign_batch).map((c) => c.id);
    });
  }

  async function raiseBatchLimitTo1000() {
    try {
      const res = await fetch("/api/qr/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...settings, max_campaign_batch: 1000 }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        onNotice(data.error || "Failed to update batch limit.");
      } else {
        onNotice("Updated max campaign batch limit to 1,000 recipients.");
        await onRefresh();
      }
    } catch (err: any) {
      onNotice(err?.message || "Failed to update batch limit.");
    }
  }

  async function launchCampaign(e: FormEvent) {
    e.preventDefault();
    if (!accountId) return onNotice("Select a WhatsApp QR account first.");
    if (!templateId) return onNotice("Select a saved CRM template first.");
    if (!deduplicatedEligibleCount) return onNotice("Select at least one opted-in contact or group.");

    let scheduledAtIso: string | null = null;
    if (scheduleMode === "scheduled") {
      if (!scheduledLocal) return onNotice("Choose a date and time for the scheduled campaign.");
      const parsed = new Date(scheduledLocal);
      if (Number.isNaN(parsed.getTime()) || parsed.getTime() <= Date.now()) {
        return onNotice("Scheduled date and time must be in the future.");
      }
      scheduledAtIso = parsed.toISOString();
    }

    setSubmitting(true);
    try {
      const res = await fetch("/api/qr/campaigns", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: name.trim(),
          accountId,
          templateId,
          contactIds: selectedContacts,
          groupIds: selectedGroups,
          scheduledAt: scheduledAtIso,
          missingVariableMode,
          batchBreakEvery: enableBatchBreak ? batchBreakEvery : 0,
          batchBreakMinSec: enableBatchBreak ? batchBreakMinSec : null,
          batchBreakMaxSec: enableBatchBreak ? Math.max(batchBreakMinSec, batchBreakMaxSec) : null,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        onNotice(data.error || "Failed to create campaign.");
      } else {
        const modeLabel = scheduledAtIso ? "scheduled" : "queued for sending";
        onNotice(
          `Campaign "${name.trim()}" ${modeLabel}: ${data.queued} recipient(s) queued${
            data.skipped ? `, ${data.skipped} skipped for missing variables` : ""
          }.`
        );
        setName("");
        setSelectedContacts([]);
        setSelectedGroups([]);
        setScheduledLocal("");
        await onRefresh();
      }
    } finally {
      setSubmitting(false);
    }
  }

  async function runAction(
    campaignId: string,
    action: "pause" | "resume" | "cancel" | "reschedule" | "retry_failed",
    scheduledAt?: string
  ) {
    if (
      action === "cancel" &&
      !window.confirm("Cancel this campaign? Remaining pending messages will not be sent.")
    ) {
      return;
    }
    setActionBusyId(campaignId);
    try {
      const res = await fetch(`/api/qr/campaigns/${campaignId}/action`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          action === "reschedule" ? { action, scheduledAt } : { action }
        ),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        onNotice(data.error || `Failed to ${action} campaign.`);
      } else {
        onNotice(`Campaign action "${action.replace("_", " ")}" succeeded.`);
        setRescheduleId(null);
        setRescheduleValue("");
        await onRefresh();
      }
    } finally {
      setActionBusyId(null);
    }
  }

  const activeOrScheduled = useMemo(
    () =>
      campaigns.filter((c) =>
        ["scheduled", "running", "paused", "waiting_connection"].includes(c.status)
      ),
    [campaigns]
  );

  return (
    <div className="qrStackLg">
      <section className="grid campaignGrid">
        <div className="panel">
          <div className="panelTitle">
            <span>01</span>
            <h3>Select Audience (Groups &amp; Opted-In Contacts)</h3>
          </div>

          {groups.length > 0 && (
            <div className="qrAudienceBlock">
              <strong className="qrSmallLabel">Contact Groups</strong>
              <div className="qrGroupPickGrid">
                {groups.map((g) => (
                  <label className="qrGroupPickCard" key={g.id}>
                    <input
                      type="checkbox"
                      checked={selectedGroups.includes(g.id)}
                      onChange={() => toggleGroup(g.id)}
                    />
                    <div>
                      <b>{g.name}</b>
                      <small className="muted">{g.optedInCount} opted-in</small>
                    </div>
                  </label>
                ))}
              </div>
            </div>
          )}

          <div className="audienceTools" style={{ marginTop: 14 }}>
            <button type="button" className="secondary" onClick={toggleAllContacts}>
              {selectedContacts.length > 0
                ? "Clear individual selection"
                : eligibleContacts.length > settings.max_campaign_batch
                ? `Select first ${settings.max_campaign_batch} (batch limit)`
                : "Select all opted-in"}
            </button>
            <b>
              {deduplicatedEligibleCount} unique opted-in recipient(s) (max {settings.max_campaign_batch})
            </b>
            {settings.max_campaign_batch < 1000 && (
              <button type="button" className="secondary" onClick={raiseBatchLimitTo1000}>
                Set max to 1,000
              </button>
            )}
          </div>

          <div className="contactList">
            {eligibleContacts.map((c) => (
              <label className="contact" key={c.id}>
                <input
                  type="checkbox"
                  checked={selectedContacts.includes(c.id)}
                  onChange={() => toggleContact(c.id)}
                />
                <div>
                  <b>{c.name || "Unnamed contact"}</b>
                  <small>
                    {c.company || ""} {c.city ? `• ${c.city}` : ""}
                  </small>
                </div>
                <code>+{c.phone}</code>
              </label>
            ))}
            {!eligibleContacts.length && (
              <p className="muted">
                No opted-in contacts available. Import contacts in the Contacts &amp; Groups tab first.
              </p>
            )}
          </div>
        </div>

        <div className="panel">
          <div className="panelTitle">
            <span>02</span>
            <h3>Configure Bulk / Scheduled QR Campaign</h3>
          </div>

          <form onSubmit={launchCampaign} className="stack">
            <label>
              Campaign Name
              <input
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. December Follow-up — Bengaluru"
                required
              />
            </label>

            <label>
              Sending WhatsApp Account (QR-Connected)
              <select
                className="qrSelect"
                value={accountId}
                onChange={(e) => setAccountId(e.target.value)}
                required
              >
                <option value="">Choose WhatsApp account…</option>
                {accounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.label} {a.phoneNumber ? `(+${a.phoneNumber})` : ""} — [{a.status.toUpperCase()}]
                  </option>
                ))}
              </select>
              {selectedAccount && selectedAccount.status !== "connected" && (
                <small className="qrTextWarn">
                  This account is currently {selectedAccount.status}. Immediate sends require a Connected account; scheduled sends verify connection at send time.
                </small>
              )}
            </label>

            <label>
              Saved CRM Template
              <select
                className="qrSelect"
                value={templateId}
                onChange={(e) => setTemplateId(e.target.value)}
                required
              >
                <option value="">Choose reusable template…</option>
                {templates.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name} {t.media_type ? `[${t.media_type}]` : ""}
                  </option>
                ))}
              </select>
            </label>

            {selectedTemplate && renderedPreview && (
              <div className="qrMiniPreview">
                <div className="qrSmallLabel">
                  Personalized preview ({previewSampleContact?.name || "Sample"})
                </div>
                {selectedTemplate.media_filename && (
                  <div className="qrAttachedBadge" style={{ marginBottom: 6 }}>
                    <b>{selectedTemplate.media_type?.toUpperCase()}</b>
                    <span>{selectedTemplate.media_filename}</span>
                  </div>
                )}
                <div className="qrMiniPreviewText">{renderedPreview.rendered}</div>
                {selectedTemplate.button_text && selectedTemplate.button_url && (
                  <div className="qrWaCtaBtn" style={{ marginTop: 8 }}>
                    ↗ {selectedTemplate.button_text}
                  </div>
                )}
              </div>
            )}

            <label>
              If a contact is missing a template variable
              <select
                className="qrSelect"
                value={missingVariableMode}
                onChange={(e) => setMissingVariableMode(e.target.value as "skip" | "blank")}
              >
                <option value="skip">Skip contact safely (recommended)</option>
                <option value="blank">Replace missing variable with blank text</option>
              </select>
            </label>

            <div className="qrScheduleToggle">
              <button
                type="button"
                className={scheduleMode === "now" ? "" : "secondary"}
                onClick={() => setScheduleMode("now")}
              >
                Send Immediately
              </button>
              <button
                type="button"
                className={scheduleMode === "scheduled" ? "" : "secondary"}
                onClick={() => setScheduleMode("scheduled")}
              >
                Schedule Date &amp; Time
              </button>
            </div>

            {scheduleMode === "scheduled" && (
              <label>
                Scheduled Send Time (Your Local Timezone)
                <input
                  type="datetime-local"
                  className="qrDatetimeInput"
                  value={scheduledLocal}
                  onChange={(e) => setScheduledLocal(e.target.value)}
                  required
                />
                <small className="muted">
                  Stored durably in Supabase and automatically recovered if the server restarts.
                </small>
              </label>
            )}

            <div
              style={{
                border: "1px solid var(--border, #2a2f3a)",
                borderRadius: 10,
                padding: 12,
                background: "rgba(255,255,255,0.02)",
              }}
            >
              <label
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 8,
                  cursor: "pointer",
                  marginBottom: enableBatchBreak ? 10 : 0,
                }}
              >
                <input
                  type="checkbox"
                  checked={enableBatchBreak}
                  onChange={(e) => setEnableBatchBreak(e.target.checked)}
                />
                <b>Automated Random Break Between Batches</b>
              </label>

              {enableBatchBreak && (
                <>
                  <div className="grid two" style={{ gap: 10 }}>
                    <label>
                      Break after every (contacts)
                      <input
                        type="number"
                        min={5}
                        max={100}
                        value={batchBreakEvery}
                        onChange={(e) => setBatchBreakEvery(Number(e.target.value) || 30)}
                        required
                      />
                    </label>
                    <label>
                      Min break (seconds)
                      <input
                        type="number"
                        min={30}
                        max={1800}
                        step={10}
                        value={batchBreakMinSec}
                        onChange={(e) => setBatchBreakMinSec(Number(e.target.value) || 120)}
                        required
                      />
                    </label>
                    <label>
                      Max break (seconds)
                      <input
                        type="number"
                        min={30}
                        max={3600}
                        step={10}
                        value={batchBreakMaxSec}
                        onChange={(e) => setBatchBreakMaxSec(Number(e.target.value) || 300)}
                        required
                      />
                    </label>
                  </div>
                  <small className="muted" style={{ display: "block", marginTop: 6 }}>
                    After every {batchBreakEvery} contacts sent, the worker automatically pauses for a random{" "}
                    {Math.round(batchBreakMinSec / 60 * 10) / 10}–
                    {Math.round(Math.max(batchBreakMinSec, batchBreakMaxSec) / 60 * 10) / 10} min cooldown break before continuing.
                  </small>
                </>
              )}
            </div>

            <div className="sendSummary">
              <div>
                <span>Recipients</span>
                <b>{deduplicatedEligibleCount}</b>
              </div>
              <div>
                <span>Pacing</span>
                <b>
                  {(settings.min_delay_ms / 1000).toFixed(0)}–{(settings.max_delay_ms / 1000).toFixed(0)}s • {settings.max_per_minute}/min
                </b>
              </div>
              <div>
                <span>Batch Break</span>
                <b>
                  {enableBatchBreak
                    ? `Every ${batchBreakEvery} (${batchBreakMinSec}–${Math.max(batchBreakMinSec, batchBreakMaxSec)}s)`
                    : "Off"}
                </b>
              </div>
            </div>

            {deduplicatedEligibleCount > settings.max_campaign_batch && (
              <div
                className="notice"
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 10,
                  flexWrap: "wrap",
                }}
              >
                <span>
                  Selected <b>{deduplicatedEligibleCount}</b> recipients, which exceeds your current batch limit of{" "}
                  <b>{settings.max_campaign_batch}</b>. Trim your selection or raise the limit (up to 1,000) in{" "}
                  <b>Rate Limits</b>.
                </span>
                <button type="button" className="secondary" onClick={trimToBatchLimit}>
                  Trim to {settings.max_campaign_batch}
                </button>
              </div>
            )}

            <button
              type="submit"
              className="send"
              disabled={
                submitting ||
                !deduplicatedEligibleCount ||
                deduplicatedEligibleCount > settings.max_campaign_batch
              }
            >
              {submitting
                ? "Queuing…"
                : deduplicatedEligibleCount > settings.max_campaign_batch
                ? `Reduce to ≤ ${settings.max_campaign_batch} recipients`
                : scheduleMode === "scheduled"
                ? "Schedule QR Campaign"
                : "Start Bulk Campaign"}
            </button>
          </form>
        </div>
      </section>

      <section className="panel">
        <div className="panelTitle">
          <span>03</span>
          <h3>Active &amp; Scheduled Job Queue ({activeOrScheduled.length})</h3>
        </div>
        {!activeOrScheduled.length ? (
          <p className="muted">No active or scheduled QR campaigns right now.</p>
        ) : (
          <div className="qrQueueCards">
            {activeOrScheduled.map((c) => {
              const doneCount = c.sent_count + c.failed_count + c.skipped_count;
              const pct = c.total_count > 0 ? Math.round((doneCount / c.total_count) * 100) : 0;
              const busyRow = actionBusyId === c.id;

              return (
                <div className="qrQueueCard" key={c.id}>
                  <div className="qrQueueCardTop">
                    <div>
                      <strong>{c.name}</strong>
                      <div className="muted qrSmall">
                        Account: {c.account_label || "Unassigned"} ({c.account_status || "unknown"}) • Template: {c.template_name}
                      </div>
                      {c.scheduled_at && (
                        <div className="muted qrSmall">
                          Scheduled for: <b>{new Date(c.scheduled_at).toLocaleString()}</b>
                        </div>
                      )}
                    </div>
                    <span className={`pill qrCampStatus ${c.status}`}>
                      {c.status.replace("_", " ")}
                    </span>
                  </div>

                  {c.pause_reason && <div className="qrInlineWarn">{c.pause_reason}</div>}

                  <div className="qrProgressWrap">
                    <div className="qrProgressBar">
                      <div className="qrProgressFill" style={{ width: `${pct}%` }} />
                    </div>
                    <div className="qrSmall muted">
                      {doneCount}/{c.total_count} processed ({pct}%) • Sent: {c.sent_count} • Verified Deliv: {c.delivered_count} • Failed: {c.failed_count} • Pending: {c.pending_count}
                    </div>
                  </div>

                  {rescheduleId === c.id && (
                    <div className="qrRescheduleRow">
                      <input
                        type="datetime-local"
                        className="qrDatetimeInput"
                        value={rescheduleValue}
                        onChange={(e) => setRescheduleValue(e.target.value)}
                      />
                      <button
                        type="button"
                        disabled={!rescheduleValue || busyRow}
                        onClick={() =>
                          runAction(c.id, "reschedule", new Date(rescheduleValue).toISOString())
                        }
                      >
                        Confirm Reschedule
                      </button>
                      <button
                        type="button"
                        className="qrGhostBtn"
                        onClick={() => setRescheduleId(null)}
                      >
                        Cancel
                      </button>
                    </div>
                  )}

                  <div className="qrBtnRow">
                    {["scheduled", "running", "waiting_connection"].includes(c.status) && (
                      <button
                        type="button"
                        className="secondary"
                        disabled={busyRow}
                        onClick={() => runAction(c.id, "pause")}
                      >
                        Pause
                      </button>
                    )}
                    {["paused", "waiting_connection"].includes(c.status) && (
                      <button
                        type="button"
                        disabled={busyRow}
                        onClick={() => runAction(c.id, "resume")}
                      >
                        Resume
                      </button>
                    )}
                    {["scheduled", "paused", "waiting_connection"].includes(c.status) && (
                      <button
                        type="button"
                        className="secondary"
                        disabled={busyRow}
                        onClick={() => {
                          setRescheduleId(c.id);
                          setRescheduleValue("");
                        }}
                      >
                        Reschedule
                      </button>
                    )}
                    {c.failed_count > 0 && (
                      <button
                        type="button"
                        className="secondary"
                        disabled={busyRow}
                        onClick={() => runAction(c.id, "retry_failed")}
                      >
                        Retry Failed ({c.failed_count})
                      </button>
                    )}
                    <button
                      type="button"
                      className="qrDangerSoft"
                      disabled={busyRow}
                      onClick={() => runAction(c.id, "cancel")}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      className="qrGhostBtn"
                      onClick={() => onInspectCampaign(c.id)}
                    >
                      Inspect Messages
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
