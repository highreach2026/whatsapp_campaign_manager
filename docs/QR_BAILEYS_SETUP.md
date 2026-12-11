# WhatsApp QR Mode (Baileys) — Setup, Safety & Deployment Guide

> **IMPORTANT DISCLAIMER — UNOFFICIAL INTEGRATION**
>
> **WhatsApp QR Mode** uses [`@whiskeysockets/baileys`](https://github.com/WhiskeySockets/Baileys), an **unofficial** open-source implementation of the WhatsApp Web multi-device protocol.
>
> - It is **not affiliated with, endorsed by, or supported by Meta / WhatsApp**.
> - WhatsApp protocol changes may interrupt connectivity until the library is updated.
> - Misusing unofficial connections (sending unsolicited messages, high-volume blasting, or ignoring opt-outs) can result in **account warnings, temporary blocks, or permanent bans**.
> - For official business-critical campaigns with SLA guarantees, use **Meta Cloud API (Official)** mode built into this same dashboard.

---

## 1. Architecture Overview

The two messaging modes are strictly isolated:

| Capability | Meta Cloud API (Official) | WhatsApp QR Mode (Baileys — Unofficial) |
| :--- | :--- | :--- |
| **Transport** | Meta Graph API (`lib/whatsapp.ts`) | Baileys WebSocket (`lib/qr/baileysManager.ts`) |
| **Authentication** | System User permanent access token | WhatsApp Linked Devices QR scan |
| **Templates** | Meta-approved templates | Internal CRM-managed templates (`qr_templates`) |
| **Campaign Queue** | Direct batch send (`campaigns` + `message_logs`) | Durable DB queue (`qr_campaigns` + `qr_campaign_jobs`) with scheduler (`lib/qr/scheduler.ts`) |
| **Opt-in & Opt-out** | Shared `contacts` table + webhook `STOP` handling | Shared `contacts` table + Baileys inbound `STOP` handling |
| **Receipt Accuracy** | Webhook `sent` / `delivered` / `read` / `failed` | Marks `sent` on send; marks `delivered`/`read` **only** on verified Baileys receipts (`DELIVERY_ACK` / `READ`) |

---

## 2. Database Migration

1. Ensure the base schema (`supabase/schema.sql`) has already been run in your Supabase project.
2. Open **Supabase SQL Editor** and execute **`supabase/qr_baileys_upgrade.sql`**.

This migration is 100% additive and idempotent (`create table if not exists`). It adds:
- `whatsapp_accounts` — Multi-account metadata (never stores session keys for frontend access)
- `contact_groups` & `contact_group_members` — Contact group targeting
- `qr_templates` — Reusable CRM templates (text, emojis, links, `{{variables}}`, media attachments)
- `qr_campaigns` — Bulk & scheduled campaigns with template snapshots and conservative rate-limit configs
- `qr_campaign_jobs` — Per-recipient durable queue with unique `(campaign_id, phone)` & `(campaign_id, contact_id)` duplicate guards
- `qr_settings` — Global conservative rate-limit defaults

All existing tables (`contacts`, `campaigns`, `message_logs`, `inbound_messages`) remain untouched.

---

## 3. Environment Variables

Copy `.env.example` to `.env.local` and configure:

```env
# Required existing Supabase & Dashboard Auth variables
SUPABASE_URL=https://your-project.supabase.co
SUPABASE_SERVICE_ROLE_KEY=your_supabase_service_role_key
ADMIN_USERNAME=admin
ADMIN_PASSWORD=your_strong_unique_password

# Unofficial QR Mode (Baileys) settings
WA_DATA_DIR=.data
QR_MIN_DELAY_MS=4000
QR_MAX_DELAY_MS=8000
QR_MAX_PER_MINUTE=10
QR_MAX_PER_HOUR=100
QR_MAX_CAMPAIGN_BATCH=50
QR_MAX_RETRIES=2
QR_AUTO_START_WORKER=true
```

### Security & Session Isolation
- Baileys auth credentials are written exclusively inside `<WA_DATA_DIR>/wa-sessions/<account-uuid>/` with strict UUID path validation.
- Template media files are stored inside `<WA_DATA_DIR>/qr-media/` and streamed only through Basic-Auth-protected `/api/qr/media/[key]`.
- `.data/` is listed in `.gitignore` and sits outside `public/` — credentials and session files are **never** exposed to the browser or logged.

---

## 4. Deployment Instructions

### Option A: 100% on Vercel (Recommended if you host on Vercel)
This repository includes a **Vercel Daemon** (`wa_worker` in `vercel.json`, Public Beta on all Vercel plans, production deployments only) that runs a single persistent container in **`bom1` (Mumbai)** alongside your Next.js app:

1. Run **both** additive migrations in Supabase SQL Editor:
   - `supabase/qr_baileys_upgrade.sql`
   - `supabase/qr_vercel_daemon_upgrade.sql`
2. Ensure your Vercel **Production** environment variables include:
   - `SUPABASE_URL`
   - `SUPABASE_SERVICE_ROLE_KEY`
   - `ADMIN_USERNAME` and `ADMIN_PASSWORD`
   - *(Optional)* `QR_SESSION_ENCRYPTION_KEY` (random 32+ char secret to encrypt Baileys auth keys in Supabase; falls back to `SUPABASE_SERVICE_ROLE_KEY`)
3. Push to `main` so Vercel builds the Next.js app **and** the `worker/Dockerfile` daemon image (`wa_worker`, 1 instance in `bom1`).
4. Open your production URL → switch to **WhatsApp QR (Baileys)** → confirm **Vercel Worker Online** → add an account and click **Connect & Show QR**.

> **Note:** During Vercel Daemons Public Beta, daemons run on **Production** deployments only (not Preview deployments).

### Option B: Persistent Node.js Server (Local Windows, VPS/PM2, Docker, Railway, Render)
- **Local Windows / macOS / Linux**:
  ```bash
  npm ci
  npm run build
  npm run start
  ```
- **Linux VPS with PM2** (single process — do **not** run PM2 cluster mode across the same `WA_DATA_DIR` folder):
  ```bash
  npm ci
  npm run build
  pm2 start npm --name highreach-whatsapp -- start
  pm2 save
  ```
- **Docker / Railway / Render / Fly.io**:
  - Run `npm run start` as a single web service instance (`replicas: 1`).
  - Mount a **persistent disk volume** to `WA_DATA_DIR` (e.g. `/var/data/highreach-wa`) so WhatsApp sessions and template media persist across redeploys and container restarts.

---

## 5. Safety & Operational Guardrails

- **No ban-evasion / no account rotation**: Each campaign sends strictly from the single WhatsApp account chosen by the operator.
- **Conservative hard bounds**: Server enforces `min_delay_ms >= 3000`, `max_per_minute <= 20`, `max_per_hour <= 200`, `max_campaign_batch <= 200`, and `max_retries <= 3`.
- **Mandatory opt-in consent**: Both CSV and Excel (`.xlsx`) imports require UI confirmation and per-row `opt_in=yes/true`. Opt-in status is re-verified right before every individual message is dispatched.
- **Automatic opt-out**: Replies matching `STOP`, `UNSUBSCRIBE`, `CANCEL`, `OPT OUT`, `OPTOUT`, `REMOVE`, or `STOP PROMOTIONS` on any QR-connected account automatically opt out the contact in `contacts` and log the reply in `inbound_messages`.
- **Crash recovery**: On server restart, `instrumentation.ts` restores previously linked WhatsApp sessions, reconciles any `sending` jobs that already obtained a `baileys_message_id` (preventing duplicates), re-queues interrupted unsent jobs, and resumes scheduled/running campaigns once the account reconnects.
