"use client";

import { useCallback, useEffect, useState } from "react";
import type {
  ContactGroup,
  QrAccountView,
  QrCampaign,
  QrContact,
  QrDashboardSummary,
  QrRateLimitSettings,
  QrTemplate,
} from "@/lib/qr/types";
import QrAccountsPanel from "./QrAccountsPanel";
import QrCampaignsPanel from "./QrCampaignsPanel";
import QrContactsGroupsPanel from "./QrContactsGroupsPanel";
import QrDashboardPanel from "./QrDashboardPanel";
import QrSettingsPanel from "./QrSettingsPanel";
import QrTemplatesPanel from "./QrTemplatesPanel";

type QrTab = "dashboard" | "accounts" | "templates" | "contacts" | "campaigns" | "settings";

const DEFAULT_SETTINGS: QrRateLimitSettings = {
  min_delay_ms: 4000,
  max_delay_ms: 8000,
  max_per_minute: 10,
  max_per_hour: 100,
  max_campaign_batch: 1000,
  max_retries: 2,
};

interface Props {
  onParentRefresh?: () => Promise<void>;
}

export default function QrWorkspace({ onParentRefresh }: Props) {
  const [tab, setTab] = useState<QrTab>("dashboard");
  const [accounts, setAccounts] = useState<QrAccountView[]>([]);
  const [templates, setTemplates] = useState<QrTemplate[]>([]);
  const [contacts, setContacts] = useState<QrContact[]>([]);
  const [groups, setGroups] = useState<ContactGroup[]>([]);
  const [campaigns, setCampaigns] = useState<QrCampaign[]>([]);
  const [summary, setSummary] = useState<QrDashboardSummary | null>(null);
  const [settings, setSettings] = useState<QrRateLimitSettings>(DEFAULT_SETTINGS);
  const [inspectedCampaignId, setInspectedCampaignId] = useState<string | null>(null);
  const [workerMode, setWorkerMode] = useState<"local" | "remote">("local");
  const [workerOnline, setWorkerOnline] = useState<boolean>(true);
  const [migrationWarning, setMigrationWarning] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);

  const refreshAll = useCallback(async () => {
    try {
      const [accRes, tplRes, cRes, grpRes, campRes, setRes] = await Promise.all([
        fetch("/api/qr/accounts"),
        fetch("/api/qr/templates"),
        fetch("/api/contacts"),
        fetch("/api/groups"),
        fetch("/api/qr/campaigns"),
        fetch("/api/qr/settings"),
      ]);

      const [accData, tplData, cData, grpData, campData, setData] = await Promise.all([
        accRes.json().catch(() => ({})),
        tplRes.json().catch(() => ({})),
        cRes.json().catch(() => ({})),
        grpRes.json().catch(() => ({})),
        campRes.json().catch(() => ({})),
        setRes.json().catch(() => ({})),
      ]);

      const missingTable =
        accData.migrationRequired ||
        tplData.migrationRequired ||
        grpData.migrationRequired ||
        campData.migrationRequired;

      if (missingTable) {
        setMigrationWarning(
          accData.error ||
            campData.error ||
            "Run supabase/qr_baileys_upgrade.sql in your Supabase SQL Editor to enable QR Mode tables."
        );
      } else {
        setMigrationWarning("");
      }

      if (Array.isArray(accData.accounts)) setAccounts(accData.accounts);
      if (accData.workerMode === "remote" || accData.workerMode === "local") {
        setWorkerMode(accData.workerMode);
      }
      if (typeof accData.workerOnline === "boolean") {
        setWorkerOnline(accData.workerOnline);
      }
      if (Array.isArray(tplData.templates)) setTemplates(tplData.templates);
      if (Array.isArray(cData.contacts)) setContacts(cData.contacts);
      if (Array.isArray(grpData.groups)) setGroups(grpData.groups);
      if (Array.isArray(campData.campaigns)) setCampaigns(campData.campaigns);
      if (campData.summary) setSummary(campData.summary);
      if (setData.settings) setSettings(setData.settings);

      if (onParentRefresh) {
        void onParentRefresh();
      }
    } catch (err) {
      console.error("QR workspace refresh error:", err);
    }
  }, [onParentRefresh]);

  useEffect(() => {
    setBusy(true);
    void refreshAll().finally(() => setBusy(false));
  }, [refreshAll]);

  // Poll rapidly (2.5s) while any account is connecting / awaiting QR scan,
  // or moderately (4s) while any QR campaign is running/scheduled.
  useEffect(() => {
    const hasConnecting = accounts.some((a) => a.status === "connecting");
    const hasActiveCampaign = campaigns.some((c) =>
      ["running", "waiting_connection", "scheduled"].includes(c.status)
    );
    if (!hasConnecting && !hasActiveCampaign) return;

    const intervalMs = hasConnecting ? 2500 : 4000;
    const timer = setInterval(() => {
      void refreshAll();
    }, intervalMs);
    return () => clearInterval(timer);
  }, [accounts, campaigns, refreshAll]);

  const connectedCount = accounts.filter((a) => a.status === "connected").length;

  function openCampaignDetails(id: string) {
    setInspectedCampaignId(id);
    setTab("dashboard");
  }

  return (
    <div className="qrWorkspace">
      <div className="qrDisclaimerBanner">
        <div>
          <strong>Unofficial WhatsApp QR Integration (Baileys)</strong> — This mode connects via WhatsApp Linked Devices instead of Meta Cloud API. It is unofficial, may break after WhatsApp protocol updates, and can lead to account restrictions if misused. Always message opted-in contacts only, respect <code>STOP</code> opt-outs, and use conservative pacing.
        </div>
        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          {workerMode === "remote" && (
            <span className={`pill qrStatusPill ${workerOnline ? "connected" : "connecting"}`}>
              {workerOnline ? "QR Worker Online" : "QR Worker Offline"}
            </span>
          )}
          <span className={`pill qrStatusPill ${connectedCount > 0 ? "connected" : "disconnected"}`}>
            {connectedCount} QR account{connectedCount === 1 ? "" : "s"} connected
          </span>
        </div>
      </div>

      {workerMode === "remote" && !workerOnline && (
        <div className="qrInlineWarn" style={{ marginBottom: 18 }}>
          <b>QR Worker is offline.</b> Vercel Serverless cannot hold persistent WhatsApp WebSocket connections directly. Start the plain Node.js worker (<code>npm run worker</code> on a persistent Node host or your PC with the same <code>SUPABASE_URL</code> &amp; <code>SUPABASE_SERVICE_ROLE_KEY</code>) and ensure <code>supabase/qr_vercel_daemon_upgrade.sql</code> has been run in Supabase.
        </div>
      )}

      {migrationWarning && (
        <div className="qrInlineError" style={{ marginBottom: 18 }}>
          <b>Database Migration Required:</b> {migrationWarning}
        </div>
      )}

      {notice && <div className="notice">{notice}</div>}

      <nav className="qrSubNav" aria-label="QR Mode Navigation">
        <button
          type="button"
          className={tab === "dashboard" ? "qrSubTab active" : "qrSubTab"}
          onClick={() => setTab("dashboard")}
        >
          Dashboard &amp; History
        </button>
        <button
          type="button"
          className={tab === "accounts" ? "qrSubTab active" : "qrSubTab"}
          onClick={() => setTab("accounts")}
        >
          QR Accounts ({connectedCount}/{accounts.length})
        </button>
        <button
          type="button"
          className={tab === "templates" ? "qrSubTab active" : "qrSubTab"}
          onClick={() => setTab("templates")}
        >
          Template Builder ({templates.length})
        </button>
        <button
          type="button"
          className={tab === "contacts" ? "qrSubTab active" : "qrSubTab"}
          onClick={() => setTab("contacts")}
        >
          Contacts &amp; Groups ({groups.length})
        </button>
        <button
          type="button"
          className={tab === "campaigns" ? "qrSubTab active" : "qrSubTab"}
          onClick={() => setTab("campaigns")}
        >
          Bulk &amp; Scheduled ({campaigns.filter((c) => ["running", "scheduled", "waiting_connection"].includes(c.status)).length})
        </button>
        <button
          type="button"
          className={tab === "settings" ? "qrSubTab active" : "qrSubTab"}
          onClick={() => setTab("settings")}
        >
          Rate Limits
        </button>
      </nav>

      {tab === "dashboard" && (
        <QrDashboardPanel
          summary={summary}
          campaigns={campaigns}
          inspectedCampaignId={inspectedCampaignId}
          onInspectCampaign={setInspectedCampaignId}
          onRefresh={refreshAll}
          onNotice={setNotice}
        />
      )}

      {tab === "accounts" && (
        <QrAccountsPanel
          accounts={accounts}
          busy={busy}
          onRefresh={refreshAll}
          onNotice={setNotice}
        />
      )}

      {tab === "templates" && (
        <QrTemplatesPanel
          templates={templates}
          contacts={contacts}
          onRefresh={refreshAll}
          onNotice={setNotice}
        />
      )}

      {tab === "contacts" && (
        <QrContactsGroupsPanel
          contacts={contacts}
          groups={groups}
          onRefresh={refreshAll}
          onNotice={setNotice}
        />
      )}

      {tab === "campaigns" && (
        <QrCampaignsPanel
          accounts={accounts}
          templates={templates}
          contacts={contacts}
          groups={groups}
          campaigns={campaigns}
          settings={settings}
          onRefresh={refreshAll}
          onNotice={setNotice}
          onInspectCampaign={openCampaignDetails}
        />
      )}

      {tab === "settings" && (
        <QrSettingsPanel
          settings={settings}
          onRefresh={refreshAll}
          onNotice={setNotice}
        />
      )}
    </div>
  );
}
