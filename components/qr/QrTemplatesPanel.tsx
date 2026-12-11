"use client";

import { ChangeEvent, FormEvent, useMemo, useRef, useState } from "react";
import {
  extractTemplateVariables,
  renderQrTemplate,
  SAMPLE_PREVIEW_CONTACT,
  STANDARD_TEMPLATE_VARIABLES,
} from "@/lib/qr/templateEngine";
import type { QrContact, QrMediaType, QrTemplate } from "@/lib/qr/types";

const QUICK_EMOJIS = ["👋", "✨", "🎉", "✅", "📢", "🚀", "📅", "📞", "💬", "🙏", "🔥", "💼"];

interface Props {
  templates: QrTemplate[];
  contacts: QrContact[];
  onRefresh: () => Promise<void>;
  onNotice: (msg: string) => void;
}

export default function QrTemplatesPanel({
  templates,
  contacts,
  onRefresh,
  onNotice,
}: Props) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [body, setBody] = useState(
    "Hi {{name}} 👋\n\nWe have an exclusive update for {{company}}.\nTap the button below to view details.\n\nReply STOP to opt out."
  );
  const [buttonText, setButtonText] = useState("Visit Website");
  const [buttonUrl, setButtonUrl] = useState("https://highreach.media");
  const [mediaType, setMediaType] = useState<QrMediaType | null>(null);
  const [mediaKey, setMediaKey] = useState<string | null>(null);
  const [mediaFilename, setMediaFilename] = useState<string | null>(null);
  const [mediaMime, setMediaMime] = useState<string | null>(null);
  const [customVar, setCustomVar] = useState("");
  const [previewContactId, setPreviewContactId] = useState<string>("sample");
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);

  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const detectedVars = useMemo(() => extractTemplateVariables(body), [body]);

  const previewContact = useMemo(() => {
    if (previewContactId === "sample") return SAMPLE_PREVIEW_CONTACT;
    return contacts.find((c) => c.id === previewContactId) || SAMPLE_PREVIEW_CONTACT;
  }, [previewContactId, contacts]);

  const previewResult = useMemo(
    () => renderQrTemplate(body, previewContact),
    [body, previewContact]
  );

  function insertAtCursor(snippet: string) {
    const el = textareaRef.current;
    if (!el) {
      setBody((prev) => `${prev}${snippet}`);
      return;
    }
    const start = el.selectionStart ?? body.length;
    const end = el.selectionEnd ?? body.length;
    const updated = body.slice(0, start) + snippet + body.slice(end);
    setBody(updated);
    requestAnimationFrame(() => {
      el.focus();
      const pos = start + snippet.length;
      el.setSelectionRange(pos, pos);
    });
  }

  function resetEditor() {
    setEditingId(null);
    setName("");
    setBody("");
    setButtonText("");
    setButtonUrl("");
    setMediaType(null);
    setMediaKey(null);
    setMediaFilename(null);
    setMediaMime(null);
  }

  function loadForEdit(tpl: QrTemplate) {
    setEditingId(tpl.id);
    setName(tpl.name);
    setBody(tpl.body);
    setButtonText(tpl.button_text || "");
    setButtonUrl(tpl.button_url || "");
    setMediaType(tpl.media_type);
    setMediaKey(tpl.media_storage_key);
    setMediaFilename(tpl.media_filename);
    setMediaMime(tpl.media_mime);
  }

  async function handleMediaUpload(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploading(true);
    try {
      const form = new FormData();
      form.append("file", file);
      const res = await fetch("/api/qr/media", { method: "POST", body: form });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        onNotice(data.error || "Media upload failed.");
      } else {
        setMediaType(data.mediaType);
        setMediaKey(data.storageKey);
        setMediaFilename(data.filename);
        setMediaMime(data.mimeType);
        onNotice(`Attached ${data.filename} (${data.mediaType}).`);
      }
    } finally {
      setUploading(false);
      e.target.value = "";
    }
  }

  async function saveTemplate(e: FormEvent) {
    e.preventDefault();
    if (!name.trim() || !body.trim()) return;
    setSaving(true);
    try {
      const payload = {
        name: name.trim(),
        body: body.trim(),
        media_type: mediaType,
        media_storage_key: mediaKey,
        media_filename: mediaFilename,
        media_mime: mediaMime,
        button_text: buttonText.trim() || null,
        button_url: buttonUrl.trim() || null,
      };
      const url = editingId ? `/api/qr/templates/${editingId}` : "/api/qr/templates";
      const res = await fetch(url, {
        method: editingId ? "PATCH" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        onNotice(data.error || "Failed to save template.");
      } else {
        onNotice(editingId ? `Updated template "${payload.name}".` : `Saved template "${payload.name}".`);
        resetEditor();
        await onRefresh();
      }
    } finally {
      setSaving(false);
    }
  }

  async function deleteTemplate(tpl: QrTemplate) {
    if (!window.confirm(`Delete saved template "${tpl.name}"? Existing campaign snapshots will not be affected.`)) {
      return;
    }
    const res = await fetch(`/api/qr/templates/${tpl.id}`, { method: "DELETE" });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      onNotice(data.error || "Failed to delete template.");
    } else {
      if (editingId === tpl.id) resetEditor();
      onNotice(`Deleted template "${tpl.name}".`);
      await onRefresh();
    }
  }

  return (
    <div className="qrStackLg">
      <section className="grid qrSplitEditor">
        <div className="panel">
          <div className="panelTitle" style={{ justifyContent: "space-between", width: "100%" }}>
            <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
              <span>TB</span>
              <h3>{editingId ? "Edit CRM Template" : "Create CRM Template"}</h3>
            </div>
            <span className="pill">CRM-managed • Not Meta API</span>
          </div>
          <p className="muted">
            Compose reusable WhatsApp messages with dynamic variables, emojis, links, and media attachments for QR-connected accounts.
          </p>

          <form onSubmit={saveTemplate} className="stack">
            <label>
              Template Name
              <input
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. Q4 Opt-In Promo Intro"
                required
              />
            </label>

            <div>
              <div className="qrLabelRow">
                <span>Insert Variables</span>
                <div className="qrChipGroup">
                  {STANDARD_TEMPLATE_VARIABLES.map((v) => (
                    <button
                      type="button"
                      key={v}
                      className="qrChipBtn"
                      onClick={() => insertAtCursor(`{{${v}}}`)}
                    >
                      +{`{{${v}}}`}
                    </button>
                  ))}
                  <div className="qrCustomVarBox">
                    <input
                      type="text"
                      value={customVar}
                      onChange={(e) => setCustomVar(e.target.value.replace(/[^a-zA-Z0-9_]/g, ""))}
                      placeholder="custom_field"
                    />
                    <button
                      type="button"
                      className="secondary"
                      disabled={!customVar}
                      onClick={() => {
                        insertAtCursor(`{{${customVar}}}`);
                        setCustomVar("");
                      }}
                    >
                      Add
                    </button>
                  </div>
                </div>
              </div>

              <div className="qrEmojiBar">
                {QUICK_EMOJIS.map((emoji) => (
                  <button
                    type="button"
                    key={emoji}
                    className="qrEmojiBtn"
                    onClick={() => insertAtCursor(emoji)}
                    title={`Insert ${emoji}`}
                  >
                    {emoji}
                  </button>
                ))}
              </div>
            </div>

            <label>
              Message Body
              <textarea
                ref={textareaRef}
                className="qrTextarea"
                rows={7}
                value={body}
                onChange={(e) => setBody(e.target.value)}
                placeholder="Write your personalized WhatsApp message here… Use *bold*, _italic_, emojis, links, and {{name}}."
                required
              />
              <small className="muted">
                Detected variables:{" "}
                {detectedVars.length ? (
                  detectedVars.map((v) => <code key={v} style={{ marginRight: 6 }}>{`{{${v}}}`}</code>)
                ) : (
                  "None (static message)"
                )}
              </small>
            </label>

            <div className="qrMediaAttachBox">
              <div className="qrLabelRow">
                <span>Optional Website CTA Button (Hides Raw URL)</span>
                {(buttonText || buttonUrl) && (
                  <button
                    type="button"
                    className="qrGhostBtn"
                    onClick={() => {
                      setButtonText("");
                      setButtonUrl("");
                    }}
                  >
                    Clear button
                  </button>
                )}
              </div>
              <div className="grid two">
                <label>
                  Button Label
                  <input
                    type="text"
                    value={buttonText}
                    onChange={(e) => setButtonText(e.target.value)}
                    placeholder="e.g. Visit Website"
                    maxLength={40}
                  />
                </label>
                <label>
                  Hidden Destination URL
                  <input
                    type="text"
                    value={buttonUrl}
                    onChange={(e) => setButtonUrl(e.target.value)}
                    placeholder="https://highreach.media"
                    maxLength={500}
                  />
                </label>
              </div>
              <small className="muted">
                Sends a Baileys interactive <code>cta_url</code> button so the raw link is not shown in the message text. Note: WhatsApp restricts interactive buttons on some unofficial/iOS clients; for guaranteed delivery on all devices, use Official Meta Cloud API templates.
              </small>
            </div>

            <div className="qrMediaAttachBox">
              <div className="qrLabelRow">
                <span>Optional Media Attachment (Image, Video, Document)</span>
                {mediaKey && (
                  <button
                    type="button"
                    className="qrGhostBtn"
                    onClick={() => {
                      setMediaType(null);
                      setMediaKey(null);
                      setMediaFilename(null);
                      setMediaMime(null);
                    }}
                  >
                    Remove attachment
                  </button>
                )}
              </div>
              <input
                type="file"
                accept="image/jpeg,image/png,image/webp,video/mp4,video/3gpp,application/pdf,.docx,.xlsx,.txt"
                onChange={handleMediaUpload}
                disabled={uploading}
              />
              {uploading && <small className="muted">Uploading attachment…</small>}
              {mediaKey && (
                <div className="qrAttachedBadge">
                  <b>{mediaType?.toUpperCase()}</b>
                  <span>{mediaFilename}</span>
                </div>
              )}
            </div>

            <div className="qrBtnRow">
              <button type="submit" disabled={saving || uploading}>
                {saving ? "Saving…" : editingId ? "Update Template" : "Save Template"}
              </button>
              {editingId && (
                <button type="button" className="secondary" onClick={resetEditor}>
                  Cancel Edit
                </button>
              )}
            </div>
          </form>
        </div>

        <div className="panel qrPreviewPanel">
          <div className="panelTitle" style={{ justifyContent: "space-between", width: "100%" }}>
            <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
              <span>PV</span>
              <h3>Live WhatsApp Preview</h3>
            </div>
            <select
              className="qrSelectCompact"
              value={previewContactId}
              onChange={(e) => setPreviewContactId(e.target.value)}
            >
              <option value="sample">Sample Contact (Aarav Sharma)</option>
              {contacts.slice(0, 50).map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name || `+${c.phone}`} ({c.company || c.city || `+${c.phone}`})
                </option>
              ))}
            </select>
          </div>

          <div className="qrWaPhoneFrame">
            <div className="qrWaHeader">
              <div className="qrWaAvatar">HR</div>
              <div>
                <strong>{previewContact?.name || "Recipient"}</strong>
                <span>+{previewContact?.phone || "919876543210"}</span>
              </div>
            </div>

            <div className="qrWaCanvas">
              <div className="qrWaBubble">
                {mediaKey && mediaType === "image" && (
                  <img
                    src={`/api/qr/media/${mediaKey}`}
                    alt={mediaFilename || "Attachment"}
                    className="qrWaMediaPreview"
                  />
                )}
                {mediaKey && mediaType === "video" && (
                  <video
                    src={`/api/qr/media/${mediaKey}`}
                    controls
                    className="qrWaMediaPreview"
                  />
                )}
                {mediaKey && mediaType === "document" && (
                  <div className="qrWaDocPreview">
                    <span>📄</span>
                    <div>
                      <b>{mediaFilename || "Document"}</b>
                      <small>{mediaMime || "Attachment"}</small>
                    </div>
                  </div>
                )}
                <div className="qrWaBodyText">
                  {previewResult.rendered || "Start typing to preview your message…"}
                </div>
                <div className="qrWaTimestamp">12:00 PM ✓</div>
                {buttonText.trim() && buttonUrl.trim() && (
                  <a
                    href={buttonUrl.trim()}
                    target="_blank"
                    rel="noreferrer"
                    className="qrWaCtaBtn"
                    title={buttonUrl.trim()}
                  >
                    ↗ {buttonText.trim()}
                  </a>
                )}
              </div>
            </div>
          </div>

          {previewResult.missingVariables.length > 0 && (
            <div className="qrInlineWarn">
              Selected preview contact is missing:{" "}
              <code>{previewResult.missingVariables.join(", ")}</code>
            </div>
          )}
        </div>
      </section>

      <section className="panel">
        <div className="panelTitle">
          <span>SV</span>
          <h3>Saved Templates ({templates.length})</h3>
        </div>
        {!templates.length ? (
          <p className="muted">No saved QR templates yet. Create your first reusable template above.</p>
        ) : (
          <div className="qrTemplateCards">
            {templates.map((tpl) => (
              <div className="qrTemplateCard" key={tpl.id}>
                <div className="qrTemplateCardTop">
                  <strong>{tpl.name}</strong>
                  <div style={{ display: "flex", gap: 6 }}>
                    {tpl.button_text && <span className="pill">↗ {tpl.button_text}</span>}
                    {tpl.media_type && <span className="pill">{tpl.media_type}</span>}
                  </div>
                </div>
                <p className="qrTemplateSnippet">{tpl.body}</p>
                <div className="qrTemplateVars">
                  {(tpl.variables || []).map((v) => (
                    <code key={v}>{`{{${v}}}`}</code>
                  ))}
                  {(!tpl.variables || !tpl.variables.length) && (
                    <span className="muted qrSmall">No variables</span>
                  )}
                </div>
                <div className="qrBtnRow">
                  <button type="button" className="secondary" onClick={() => loadForEdit(tpl)}>
                    Edit
                  </button>
                  <button
                    type="button"
                    className="qrGhostBtn"
                    onClick={() => deleteTemplate(tpl)}
                  >
                    Delete
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
