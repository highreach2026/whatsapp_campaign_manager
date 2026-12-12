"use client";

import { FormEvent, useMemo, useState } from "react";
import type { ContactGroup, QrContact } from "@/lib/qr/types";

interface Props {
  contacts: QrContact[];
  groups: ContactGroup[];
  onRefresh: () => Promise<void>;
  onNotice: (msg: string) => void;
}

export default function QrContactsGroupsPanel({
  contacts,
  groups,
  onRefresh,
  onNotice,
}: Props) {
  const [importGroupId, setImportGroupId] = useState("");
  const [importing, setImporting] = useState(false);

  const [groupName, setGroupName] = useState("");
  const [groupDesc, setGroupDesc] = useState("");
  const [creatingGroup, setCreatingGroup] = useState(false);

  const [selectedContactIds, setSelectedContactIds] = useState<string[]>([]);
  const [targetGroupId, setTargetGroupId] = useState("");
  const [search, setSearch] = useState("");
  const [onlyOptedIn, setOnlyOptedIn] = useState(false);

  const filteredContacts = useMemo(() => {
    const q = search.trim().toLowerCase();
    return contacts.filter((c) => {
      if (onlyOptedIn && (!c.opt_in || c.opted_out_at)) return false;
      if (!q) return true;
      return (
        c.phone.toLowerCase().includes(q) ||
        (c.name || "").toLowerCase().includes(q) ||
        (c.company || "").toLowerCase().includes(q) ||
        (c.city || "").toLowerCase().includes(q)
      );
    });
  }, [contacts, search, onlyOptedIn]);

  async function handleImport(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setImporting(true);
    try {
      const form = new FormData(e.currentTarget);
      form.set("confirmedOptIn", "true");
      if (importGroupId) form.set("groupId", importGroupId);

      const res = await fetch("/api/contacts/import", { method: "POST", body: form });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        onNotice(data.error || "Import failed.");
      } else {
        const grpNote = data.addedToGroup ? ` Added ${data.addedToGroup} to group.` : "";
        const firstReason = data.rejectedRows?.[0]?.reason
          ? ` Reason: ${data.rejectedRows[0].reason}.`
          : "";
        onNotice(
          `Imported ${data.imported ?? 0} contacts (${String(data.format || "csv").toUpperCase()}). Rejected ${data.rejected ?? 0}.${firstReason}${grpNote}`
        );
        e.currentTarget.reset();
        await onRefresh();
      }
    } finally {
      setImporting(false);
    }
  }

  async function createGroup(e: FormEvent) {
    e.preventDefault();
    if (!groupName.trim()) return;
    setCreatingGroup(true);
    try {
      const res = await fetch("/api/groups", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: groupName.trim(),
          description: groupDesc.trim() || null,
          contactIds: selectedContactIds.length ? selectedContactIds : undefined,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        onNotice(data.error || "Failed to create contact group.");
      } else {
        onNotice(`Created group "${groupName.trim()}".`);
        setGroupName("");
        setGroupDesc("");
        setSelectedContactIds([]);
        await onRefresh();
      }
    } finally {
      setCreatingGroup(false);
    }
  }

  async function deleteGroup(group: ContactGroup) {
    if (!window.confirm(`Delete contact group "${group.name}"? Contacts themselves will remain in your database.`)) {
      return;
    }
    const res = await fetch(`/api/groups/${group.id}`, { method: "DELETE" });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) onNotice(data.error || "Failed to delete group.");
    else {
      onNotice(`Deleted group "${group.name}".`);
      await onRefresh();
    }
  }

  async function assignSelectedToGroup(mode: "add" | "remove") {
    if (!targetGroupId || !selectedContactIds.length) return;
    const res = await fetch(`/api/groups/${targetGroupId}/members`, {
      method: mode === "add" ? "POST" : "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ contactIds: selectedContactIds }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      onNotice(data.error || "Failed to update group members.");
    } else {
      onNotice(
        mode === "add"
          ? `Added ${selectedContactIds.length} contact(s) to group.`
          : `Removed ${selectedContactIds.length} contact(s) from group.`
      );
      setSelectedContactIds([]);
      await onRefresh();
    }
  }

  function toggleContact(id: string) {
    setSelectedContactIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  }

  return (
    <div className="qrStackLg">
      <section className="grid two">
        <div className="panel">
          <div className="panelTitle">
            <span>IM</span>
            <h3>Import Contacts (CSV or Excel .xlsx)</h3>
          </div>
          <p className="muted">
            Columns required: <code>phone</code> and <code>opt_in=yes</code>. Optional: <code>name</code>, <code>company</code>, <code>city</code>, <code>tags</code>, and any custom columns for template variables.
          </p>
          <form onSubmit={handleImport} className="stack">
            <input
              name="file"
              type="file"
              accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
              required
            />
            <label>
              Optional: Add imported contacts into a Group
              <select
                className="qrSelect"
                value={importGroupId}
                onChange={(e) => setImportGroupId(e.target.value)}
              >
                <option value="">Do not assign to a group</option>
                {groups.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.name} ({g.optedInCount} opted-in)
                  </option>
                ))}
              </select>
            </label>
            <label className="check">
              <input type="checkbox" required />I confirm every imported contact has explicitly consented to receive WhatsApp messages from High Reach.
            </label>
            <button type="submit" disabled={importing}>
              {importing ? "Importing…" : "Import CSV / Excel"}
            </button>
          </form>
        </div>

        <div className="panel">
          <div className="panelTitle">
            <span>GP</span>
            <h3>Contact Groups ({groups.length})</h3>
          </div>
          <form onSubmit={createGroup} className="stack">
            <label>
              New Group Name
              <input
                type="text"
                value={groupName}
                onChange={(e) => setGroupName(e.target.value)}
                placeholder="e.g. Bengaluru Warm Leads"
                required
              />
            </label>
            <label>
              Description (optional)
              <input
                type="text"
                value={groupDesc}
                onChange={(e) => setGroupDesc(e.target.value)}
                placeholder="Opted-in website demo requests"
              />
            </label>
            <button type="submit" disabled={creatingGroup}>
              {creatingGroup
                ? "Creating…"
                : selectedContactIds.length
                ? `Create Group with ${selectedContactIds.length} Selected`
                : "Create Contact Group"}
            </button>
          </form>

          <div className="qrGroupList">
            {groups.map((g) => (
              <div className="qrGroupRow" key={g.id}>
                <div>
                  <strong>{g.name}</strong>
                  <div className="muted qrSmall">
                    {g.memberCount} total • {g.optedInCount} opted-in
                    {g.description ? ` — ${g.description}` : ""}
                  </div>
                </div>
                <button
                  type="button"
                  className="qrGhostBtn"
                  onClick={() => deleteGroup(g)}
                >
                  Delete
                </button>
              </div>
            ))}
            {!groups.length && (
              <p className="muted qrSmall">No contact groups created yet.</p>
            )}
          </div>
        </div>
      </section>

      <section className="panel">
        <div className="panelTitle" style={{ justifyContent: "space-between", width: "100%", flexWrap: "wrap" }}>
          <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
            <span>CT</span>
            <h3>Contacts Directory ({filteredContacts.length})</h3>
          </div>
          <div className="qrToolbar">
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search name, phone, company, city…"
              className="qrSearchInput"
            />
            <label className="qrInlineCheck">
              <input
                type="checkbox"
                checked={onlyOptedIn}
                onChange={(e) => setOnlyOptedIn(e.target.checked)}
              />
              Opted-in only
            </label>
          </div>
        </div>

        {groups.length > 0 && (
          <div className="qrGroupAssignBar">
            <span>
              <b>{selectedContactIds.length}</b> selected
            </span>
            <select
              className="qrSelectCompact"
              value={targetGroupId}
              onChange={(e) => setTargetGroupId(e.target.value)}
            >
              <option value="">Choose group…</option>
              {groups.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.name}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="secondary"
              disabled={!targetGroupId || !selectedContactIds.length}
              onClick={() => assignSelectedToGroup("add")}
            >
              Add to Group
            </button>
            <button
              type="button"
              className="qrGhostBtn"
              disabled={!targetGroupId || !selectedContactIds.length}
              onClick={() => assignSelectedToGroup("remove")}
            >
              Remove from Group
            </button>
          </div>
        )}

        <div className="tableWrap">
          <table>
            <thead>
              <tr>
                <th style={{ width: 34 }} />
                <th>Name</th>
                <th>Phone</th>
                <th>Company / City</th>
                <th>Consent Status</th>
                <th>Custom Fields</th>
              </tr>
            </thead>
            <tbody>
              {filteredContacts.slice(0, 100).map((c) => {
                const isEligible = c.opt_in && !c.opted_out_at;
                const customEntries = Object.entries(c.custom_fields || {});
                return (
                  <tr key={c.id}>
                    <td>
                      <input
                        type="checkbox"
                        checked={selectedContactIds.includes(c.id)}
                        onChange={() => toggleContact(c.id)}
                      />
                    </td>
                    <td>{c.name || "Unnamed"}</td>
                    <td>
                      <code>+{c.phone}</code>
                    </td>
                    <td>
                      {[c.company, c.city].filter(Boolean).join(" • ") || "—"}
                    </td>
                    <td>
                      <span className={`pill ${isEligible ? "read" : "failed"}`}>
                        {c.opted_out_at
                          ? "Opted out"
                          : c.opt_in
                          ? "Opted in"
                          : "No consent"}
                      </span>
                    </td>
                    <td className="qrSmall muted">
                      {customEntries.length
                        ? customEntries.map(([k, v]) => `${k}=${v}`).join(", ")
                        : "—"}
                    </td>
                  </tr>
                );
              })}
              {!filteredContacts.length && (
                <tr>
                  <td colSpan={6} className="muted">
                    No matching contacts found. Import a CSV or Excel (.xlsx) file above.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
