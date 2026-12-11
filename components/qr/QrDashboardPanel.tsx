"use client";

import { useEffect, useState } from "react";
import type {
  QrCampaign,
  QrCampaignJob,
  QrDashboardSummary,
} from "@/lib/qr/types";

interface Props {
  summary: QrDashboardSummary | null;
  campaigns: QrCampaign[];
  inspectedCampaignId: string | null;
  onInspectCampaign: (id: string | null) => void;
  onRefresh: () => Promise<void>;
  onNotice: (msg: string) => void;
}

export default function QrDashboardPanel({
  summary,
  campaigns,
  inspectedCampaignId,
  onInspectCampaign,
  onRefresh,
  onNotice,
}: Props) {
  const [detailCampaign, setDetailCampaign] = useState<QrCampaign | null>(null);
  const [detailJobs, setDetailJobs] = useState<QrCampaignJob[]>([]);
  const [loadingDetail, setLoadingDetail] = useState(false);

  async function loadDetails(id: string) {
    setLoadingDetail(true);
    try {
      const res = await fetch(`/api/qr/campaigns/${id}`);
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        setDetailCampaign(data.campaign || null);
        setDetailJobs(data.jobs || []);
      } else {
        onNotice(data.error || "Failed to load message details.");
      }
    } finally {
      setLoadingDetail(false);
    }
  }

  useEffect(() => {
    if (!inspectedCampaignId) {
      setDetailCampaign(null);
      setDetailJobs([]);
      return;
    }
    void loadDetails(inspectedCampaignId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inspectedCampaignId, campaigns]);

  async function retryFailed(id: string) {
    const res = await fetch(`/api/qr/campaigns/${id}/action`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "retry_failed" }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) onNotice(data.error || "Retry failed.");
    else {
      onNotice(`Re-queued ${data.retried ?? 0} failed message(s).`);
      await onRefresh();
    }
  }

  return (
    <div className="qrStackLg">
      <section className="qrKpiGrid">
        <div className="statCard">
          <span>Total Contacts</span>
          <strong>{summary?.totalContacts ?? 0}</strong>
          <small className="muted">{summary?.optedInContacts ?? 0} opted-in</small>
        </div>
        <div className="statCard">
          <span>Messages Sent</span>
          <strong>{summary?.messagesSent ?? 0}</strong>
          <small className="muted">Accepted by WhatsApp</small>
        </div>
        <div className="statCard">
          <span>Verified Delivered</span>
          <strong>{summary?.verifiedDelivered ?? 0}</strong>
          <small className="muted">
            {summary?.verifiedRead ?? 0} read (receipt-verified only)
          </small>
        </div>
        <div className="statCard">
          <span>Failed</span>
          <strong>{summary?.failedMessages ?? 0}</strong>
          <small className="muted">{summary?.skippedMessages ?? 0} skipped</small>
        </div>
        <div className="statCard">
          <span>Pending</span>
          <strong>{summary?.pendingMessages ?? 0}</strong>
          <small className="muted">
            {summary?.activeCampaigns ?? 0} active • {summary?.scheduledCampaigns ?? 0} scheduled
          </small>
        </div>
      </section>

      <section className="panel">
        <div className="panelTitle" style={{ justifyContent: "space-between", width: "100%" }}>
          <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
            <span>HS</span>
            <h3>QR Campaign History ({campaigns.length})</h3>
          </div>
          <button type="button" className="secondary" onClick={() => void onRefresh()}>
            Refresh
          </button>
        </div>

        <p className="muted qrSmall" style={{ marginTop: 0 }}>
          Delivery &amp; Read counts are strictly updated only when WhatsApp emits verified receipt acknowledgements through Baileys — unconfirmed messages remain marked as <code>sent</code>.
        </p>

        <div className="tableWrap">
          <table>
            <thead>
              <tr>
                <th>Campaign</th>
                <th>Account</th>
                <th>Status</th>
                <th>Progress</th>
                <th>Sent / Verified Deliv / Read</th>
                <th>Failed / Pending</th>
                <th>Created / Scheduled</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {campaigns.map((c) => {
                const processed = c.sent_count + c.failed_count + c.skipped_count;
                const pct = c.total_count > 0 ? Math.round((processed / c.total_count) * 100) : 0;
                return (
                  <tr key={c.id}>
                    <td>
                      <strong>{c.name}</strong>
                      <div className="muted qrSmall">{c.template_name}</div>
                    </td>
                    <td>
                      {c.account_label || "—"}
                      {c.account_status && (
                        <div className="muted qrSmall">{c.account_status}</div>
                      )}
                    </td>
                    <td>
                      <span className={`pill qrCampStatus ${c.status}`}>
                        {c.status.replace("_", " ")}
                      </span>
                    </td>
                    <td style={{ minWidth: 120 }}>
                      <div className="qrProgressBar">
                        <div className="qrProgressFill" style={{ width: `${pct}%` }} />
                      </div>
                      <small className="muted">
                        {processed}/{c.total_count} ({pct}%)
                      </small>
                    </td>
                    <td>
                      <b>{c.sent_count}</b> / {c.delivered_count} / {c.read_count}
                    </td>
                    <td>
                      <span style={{ color: c.failed_count ? "#a52f20" : undefined }}>
                        {c.failed_count} failed
                      </span>{" "}
                      • {c.pending_count} pending
                    </td>
                    <td className="qrSmall">
                      {c.scheduled_at
                        ? `Sched: ${new Date(c.scheduled_at).toLocaleString()}`
                        : new Date(c.created_at).toLocaleString()}
                    </td>
                    <td>
                      <div className="qrBtnRowCompact">
                        <button
                          type="button"
                          className="secondary"
                          onClick={() => onInspectCampaign(c.id)}
                        >
                          Messages
                        </button>
                        {c.failed_count > 0 && (
                          <button
                            type="button"
                            className="qrGhostBtn"
                            onClick={() => retryFailed(c.id)}
                          >
                            Retry Failed
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
              {!campaigns.length && (
                <tr>
                  <td colSpan={8} className="muted">
                    No QR campaigns created yet. Connect a WhatsApp account, save a CRM template, and launch a campaign.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      {inspectedCampaignId && (
        <section className="panel">
          <div className="panelTitle" style={{ justifyContent: "space-between", width: "100%" }}>
            <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
              <span>MS</span>
              <h3>
                Individual Message Status — {detailCampaign?.name || "Loading…"}
              </h3>
            </div>
            <button
              type="button"
              className="secondary"
              onClick={() => onInspectCampaign(null)}
            >
              Close Details
            </button>
          </div>

          {loadingDetail && !detailJobs.length ? (
            <p className="muted">Loading recipient message records…</p>
          ) : (
            <div className="tableWrap">
              <table>
                <thead>
                  <tr>
                    <th>Recipient</th>
                    <th>Status</th>
                    <th>Receipt Verification</th>
                    <th>Attempts</th>
                    <th>Rendered Message</th>
                    <th>Error / Details</th>
                    <th>Updated</th>
                  </tr>
                </thead>
                <tbody>
                  {detailJobs.map((job) => (
                    <tr key={job.id}>
                      <td>
                        <b>{job.contact_name || "Contact"}</b>
                        <div>
                          <code>+{job.phone}</code>
                        </div>
                      </td>
                      <td>
                        <span className={`pill ${job.status === "pending" || job.status === "sending" ? "queued" : job.status}`}>
                          {job.status}
                        </span>
                      </td>
                      <td className="qrSmall">
                        {job.delivery_verified
                          ? job.read_at
                            ? "Verified Read"
                            : "Verified Delivered"
                          : job.status === "sent"
                          ? "Sent (receipt unconfirmed)"
                          : "—"}
                      </td>
                      <td>
                        {job.attempts}/{job.max_attempts}
                      </td>
                      <td className="qrSmall" style={{ maxWidth: 280 }}>
                        {job.rendered_body.length > 140
                          ? `${job.rendered_body.slice(0, 140)}…`
                          : job.rendered_body}
                      </td>
                      <td className="errorCell">{job.last_error || "—"}</td>
                      <td className="qrSmall">
                        {new Date(job.updated_at).toLocaleString()}
                      </td>
                    </tr>
                  ))}
                  {!detailJobs.length && (
                    <tr>
                      <td colSpan={7} className="muted">
                        No message jobs recorded for this campaign.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
