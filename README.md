# High Reach WhatsApp Campaign Manager

A High Reach-branded application supporting two strictly separated WhatsApp messaging modes for **opted-in contacts**:

1. **Official Meta Cloud API Mode** — Official WhatsApp Business Platform / Cloud API with Meta-approved templates and HMAC-verified webhooks.
2. **Unofficial WhatsApp QR Mode (Baileys)** — Multi-account Linked Devices QR connectivity, internal CRM template builder, CSV/Excel (`.xlsx`) bulk messaging with contact groups, conservative rate limits, and a durable background scheduler.

> **Disclaimer (QR Mode):** Baileys is an **unofficial** WhatsApp Web integration. It is not endorsed by Meta, may stop working when WhatsApp updates its protocol, and can lead to account warnings or restrictions if misused. See [`docs/QR_BAILEYS_SETUP.md`](docs/QR_BAILEYS_SETUP.md) before enabling QR Mode.

## What it includes

- High Reach branded web dashboard with mode switcher (**Meta Cloud API** vs **WhatsApp QR**)
- CSV & Excel (`.xlsx`) contact import + Contact Groups management
- Mandatory opt-in confirmation and per-row `opt_in=yes` requirement
- Phone normalization for Indian 10-digit numbers
- **Official Meta Mode**: image/video/PDF media uploads, approved template sending, dynamic URL button parameters, webhook delivery/read/failed tracking
- **QR Mode (Baileys)**: multi-account QR pairing & isolated server sessions, logout/reconnect, reusable CRM template builder with live WhatsApp preview & media attachments, durable scheduled campaigns (pause/resume/cancel/reschedule/retry/restart recovery), verified receipt tracking, and bounded conservative rate limits
- Automatic opt-out on STOP / UNSUBSCRIBE / CANCEL / OPT OUT / REMOVE (both modes)
- Basic-auth dashboard protection
- Supabase database schema (`supabase/schema.sql` + additive `supabase/qr_baileys_upgrade.sql`)
- Safe conservative send caps and rate limiting

## What it intentionally does not include

- WhatsApp Web scraping or automation
- Sending to scraped/purchased lists
- Number rotation
- fingerprint spoofing
- ban-evasion / “anti-ban” tricks
- bypassing Meta messaging limits

Those patterns are not a safe foundation for High Reach and can violate WhatsApp rules.

## Quick start

1. Read `docs/META_SETUP.md` (for Official Meta API) and/or `docs/QR_BAILEYS_SETUP.md` (for Unofficial QR Mode).
2. Create Supabase and run `supabase/schema.sql`, then run `supabase/qr_baileys_upgrade.sql` for QR Mode, templates, groups, and scheduling.
3. Copy `.env.example` to `.env.local` and fill in your values.
4. Install, verify, and launch on a persistent Node.js runtime (`>= 20.9.0`):

```bash
npm install
npm test
npm run dev
```

5. Open `http://localhost:3000`.
6. Use **Meta Cloud API (Official)** with your approved Meta template, or switch to **WhatsApp QR (Baileys)** to pair a phone via Linked Devices.
7. Test with your own opted-in number before any real campaign.

## CSV format

See `sample_contacts.csv`.

Minimum required columns:

```csv
phone,opt_in
919876543210,yes
```

Recommended:

```csv
phone,name,company,city,opt_in,opt_in_source,tags
919876543210,Sample Lead,Example Company,Bengaluru,yes,website_form,"branding,lead"
```

The importer refuses rows without an explicit opt-in marker.

## Template personalization

If your approved template body is:

`Hi {{1}}, looking for the right creative and growth partner for {{2}}?`

and you enter:

`name,company`

in the dashboard, the API sends the selected contact's name as `{{1}}` and company as `{{2}}`.

Standard fields available:

- `name`
- `company`
- `city`
- `phone`

Extra CSV columns are retained in `custom_fields` and can also be referenced by column name.

## Media

The dashboard uploads JPG, PNG, MP4, 3GP or PDF files through the official WhatsApp media endpoint. The chosen media type must match the approved template's header type.

For GIF-like campaign visuals, export the animation as MP4 and use an approved video-header template rather than relying on `.gif` as a general template header upload.

## Security

- Keep `.env.local` out of Git.
- Never expose `SUPABASE_SERVICE_ROLE_KEY` or `WHATSAPP_ACCESS_TOKEN` in client-side code.
- Change the default dashboard username/password.
- Use a private GitHub repository.
- Use HTTPS in production.

## Scaling note

This starter sends a small batch inside a single server request. It defaults to 50 recipients per action. Before large-scale campaigns, add a durable queue worker and use WhatsApp Manager's current messaging limits/quality controls as the source of truth.
