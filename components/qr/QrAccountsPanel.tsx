"use client";

import { FormEvent, useState } from "react";
import type { QrAccountView } from "@/lib/qr/types";

interface Props {
  accounts: QrAccountView[];
  busy: boolean;
  onRefresh: () => Promise<void>;
  onNotice: (msg: string) => void;
}

export default function QrAccountsPanel({ accounts, busy, onRefresh, onNotice }: Props) {
  const [label, setLabel] = useState("");
  const [workingId, setWorkingId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  async function createAccount(e: FormEvent) {
    e.preventDefault();
    const trimmed = label.trim();
    if (!trimmed) return;
    setCreating(true);
    try {
      const res = await fetch("/api/qr/accounts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ label: trimmed }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        onNotice(data.error || "Failed to create WhatsApp account.");
      } else {
        setLabel("");
        onNotice(`WhatsApp account "${trimmed}" added. Click Connect / Generate QR to pair.`);
        await onRefresh();
      }
    } finally {
      setCreating(false);
    }
  }

  async function runAccountAction(
    account: QrAccountView,
    action: "connect" | "disconnect" | "logout" | "delete"
  ) {
    if (
      action === "logout" &&
      !window.confirm(
        `Log out "${account.label}" and delete its saved WhatsApp session? You will need to scan a new QR code to reconnect.`
      )
    ) {
      return;
    }
    if (
      action === "delete" &&
      !window.confirm(`Delete WhatsApp account "${account.label}" and clear its isolated session?`)
    ) {
      return;
    }

    setWorkingId(account.id);
    try {
      const url =
        action === "delete"
          ? `/api/qr/accounts/${account.id}`
          : `/api/qr/accounts/${account.id}/${action}`;
      const res = await fetch(url, {
        method: action === "delete" ? "DELETE" : "POST",
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        onNotice(data.error || `Action "${action}" failed.`);
      } else {
        if (action === "connect") {
          onNotice(
            `Connecting "${account.label}"… QR code will appear below if pairing is required.`
          );
        } else if (action === "disconnect") {
          onNotice(`Disconnected "${account.label}" (saved session preserved for quick reconnect).`);
        } else if (action === "logout") {
          onNotice(`Logged out "${account.label}" and wiped its isolated session.`);
        } else {
          onNotice(`Removed account "${account.label}".`);
        }
        await onRefresh();
      }
    } finally {
      setWorkingId(null);
    }
  }

  return (
    <div className="qrStackLg">
      <section className="panel">
        <div className="panelTitle">
          <span>QR</span>
          <h3>Add WhatsApp Account (Linked Devices)</h3>
        </div>
        <p className="muted">
          Connect one or more WhatsApp numbers via QR code. Each account maintains a completely isolated session on the server; credentials are never exposed to the browser.
        </p>
        <form onSubmit={createAccount} className="qrInlineForm">
          <input
            type="text"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            placeholder="e.g. High Reach Sales Line 1"
            maxLength={60}
            required
          />
          <button type="submit" disabled={creating || busy}>
            {creating ? "Adding…" : "Add Account"}
          </button>
        </form>
      </section>

      <section className="qrAccountGrid">
        {accounts.map((acc) => {
          const isWorking = workingId === acc.id;
          const statusLabel =
            acc.status === "connected"
              ? "Connected"
              : acc.status === "connecting"
              ? "Connecting"
              : "Disconnected";

          return (
            <div className="panel qrAccountCard" key={acc.id}>
              <div className="qrAccountHeader">
                <div>
                  <h4>{acc.label}</h4>
                  <div className="muted qrSmall">
                    {acc.phoneNumber ? `+${acc.phoneNumber}` : "No number paired yet"}
                    {acc.pushName ? ` • ${acc.pushName}` : ""}
                  </div>
                </div>
                <span className={`pill qrStatusPill ${acc.status}`}>{statusLabel}</span>
              </div>

              <div className="qrMetaList">
                <div>
                  <span>Session</span>
                  <b>{acc.sessionExists ? "Saved on server" : "Not paired"}</b>
                </div>
                <div>
                  <span>Last connected</span>
                  <b>
                    {acc.lastConnectedAt
                      ? new Date(acc.lastConnectedAt).toLocaleString()
                      : "—"}
                  </b>
                </div>
              </div>

              {acc.lastError && <div className="qrInlineError">{acc.lastError}</div>}

              {acc.status === "connecting" && (
                <div className="qrCodeBox">
                  {acc.qrDataUrl ? (
                    <>
                      <img
                        src={acc.qrDataUrl}
                        alt={`WhatsApp QR code for ${acc.label}`}
                        className="qrCodeImg"
                      />
                      <div className="qrScanHelp">
                        <strong>Scan with WhatsApp</strong>
                        <ol>
                          <li>Open WhatsApp on your phone</li>
                          <li>Go to <b>Settings / Menu → Linked Devices</b></li>
                          <li>Tap <b>Link a Device</b> and scan this QR code</li>
                        </ol>
                        <small className="muted">
                          QR refreshes automatically while connecting.
                        </small>
                      </div>
                    </>
                  ) : (
                    <div className="muted qrWaitingQr">
                      Initializing WhatsApp Web socket and generating QR code…
                    </div>
                  )}
                </div>
              )}

              <div className="qrBtnRow">
                {acc.status === "disconnected" && (
                  <button
                    type="button"
                    disabled={isWorking}
                    onClick={() => runAccountAction(acc, "connect")}
                  >
                    {acc.sessionExists ? "Reconnect" : "Connect & Show QR"}
                  </button>
                )}
                {acc.status === "connecting" && (
                  <button
                    type="button"
                    className="secondary"
                    disabled={isWorking}
                    onClick={() => runAccountAction(acc, "disconnect")}
                  >
                    Cancel Connecting
                  </button>
                )}
                {acc.status === "connected" && (
                  <button
                    type="button"
                    className="secondary"
                    disabled={isWorking}
                    onClick={() => runAccountAction(acc, "disconnect")}
                  >
                    Disconnect
                  </button>
                )}
                {(acc.status === "connected" || acc.sessionExists) && (
                  <button
                    type="button"
                    className="qrDangerSoft"
                    disabled={isWorking}
                    onClick={() => runAccountAction(acc, "logout")}
                  >
                    Logout
                  </button>
                )}
                <button
                  type="button"
                  className="qrGhostBtn"
                  disabled={isWorking}
                  onClick={() => runAccountAction(acc, "delete")}
                >
                  Delete
                </button>
              </div>
            </div>
          );
        })}

        {!accounts.length && (
          <div className="panel">
            <p className="muted">
              No QR WhatsApp accounts created yet. Add an account above to generate a WhatsApp Web QR code and link your phone.
            </p>
          </div>
        )}
      </section>
    </div>
  );
}
