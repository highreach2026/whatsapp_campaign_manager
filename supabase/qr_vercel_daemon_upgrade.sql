-- Additive migration for running WhatsApp QR Mode (Baileys) on Vercel via Vercel Daemons.
-- Safe to run after supabase/qr_baileys_upgrade.sql (idempotent).
-- Adds:
--   1. Command/QR columns on whatsapp_accounts (desired_action, qr_data_url, qr_generated_at)
--   2. whatsapp_session_state table (AES-256-GCM encrypted Baileys auth keys, server-side only)
--   3. qr_media_assets table (database-backed template media so Vercel read-only FS is never hit)
--   4. qr_worker_status table (live heartbeat from the Vercel Daemon worker)

alter table public.whatsapp_accounts
  add column if not exists desired_action text check (
    desired_action is null or desired_action in ('connect', 'disconnect', 'logout')
  ),
  add column if not exists qr_data_url text,
  add column if not exists qr_generated_at timestamptz;

alter table public.qr_templates
  add column if not exists button_text text,
  add column if not exists button_url text;

alter table public.qr_campaigns
  add column if not exists button_text text,
  add column if not exists button_url text;

create table if not exists public.whatsapp_session_state (
  account_id uuid not null references public.whatsapp_accounts(id) on delete cascade,
  key_id text not null,
  encrypted_data text not null,
  updated_at timestamptz not null default now(),
  primary key (account_id, key_id)
);

create index if not exists idx_whatsapp_session_state_account
  on public.whatsapp_session_state(account_id);

create table if not exists public.qr_media_assets (
  storage_key text primary key,
  media_type text not null check (media_type in ('image', 'video', 'document')),
  filename text not null,
  mime_type text not null,
  data_base64 text not null,
  size_bytes integer not null,
  created_at timestamptz not null default now()
);

create table if not exists public.qr_worker_status (
  id text primary key default 'default',
  last_heartbeat_at timestamptz not null default now(),
  hostname text,
  active_accounts integer not null default 0,
  updated_at timestamptz not null default now()
);

alter table public.whatsapp_session_state enable row level security;
alter table public.qr_media_assets enable row level security;
alter table public.qr_worker_status enable row level security;

-- Automated batch cooldown break columns for bulk/scheduled QR campaigns
alter table public.qr_campaigns
  add column if not exists batch_break_every integer,
  add column if not exists batch_break_min_sec integer,
  add column if not exists batch_break_max_sec integer,
  add column if not exists cooldown_until timestamptz;
