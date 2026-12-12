-- Additive migration for Unofficial QR-Based WhatsApp Integration (Baileys),
-- Custom CRM Templates, Contact Groups, Bulk Messaging Queue, and Scheduling.
-- Safe to run on an existing database: preserves all existing tables and columns.

create extension if not exists pgcrypto;

-- 1. Multi-account WhatsApp QR profiles (auth credentials/keys stay isolated on server disk, NEVER in frontend)
create table if not exists public.whatsapp_accounts (
  id uuid primary key default gen_random_uuid(),
  label text not null,
  status text not null default 'disconnected' check (status in ('connected', 'connecting', 'disconnected')),
  phone_number text,
  jid text,
  push_name text,
  session_exists boolean not null default false,
  last_connected_at timestamptz,
  last_disconnected_at timestamptz,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_whatsapp_accounts_status on public.whatsapp_accounts(status);

-- 2. Contact groups for targeted bulk & scheduled campaigns
create table if not exists public.contact_groups (
  id uuid primary key default gen_random_uuid(),
  name text unique not null,
  description text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.contact_group_members (
  group_id uuid not null references public.contact_groups(id) on delete cascade,
  contact_id uuid not null references public.contacts(id) on delete cascade,
  added_at timestamptz not null default now(),
  primary key (group_id, contact_id)
);

create index if not exists idx_contact_group_members_contact on public.contact_group_members(contact_id);

-- 3. Internal CRM-managed WhatsApp templates (NOT Meta-approved templates)
create table if not exists public.qr_templates (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  body text not null,
  variables text[] not null default '{}',
  media_type text check (media_type is null or media_type in ('image', 'video', 'document')),
  media_storage_key text,
  media_filename text,
  media_mime text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_qr_templates_updated on public.qr_templates(updated_at desc);

-- 4. QR Bulk & Scheduled Campaigns (completely separate from official Meta `campaigns` table)
create table if not exists public.qr_campaigns (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  account_id uuid references public.whatsapp_accounts(id) on delete set null,
  template_id uuid references public.qr_templates(id) on delete set null,
  template_name text not null,
  message_body text not null,
  media_type text check (media_type is null or media_type in ('image', 'video', 'document')),
  media_storage_key text,
  media_filename text,
  media_mime text,
  status text not null default 'scheduled' check (
    status in (
      'scheduled',
      'running',
      'paused',
      'waiting_connection',
      'completed',
      'completed_with_errors',
      'failed',
      'cancelled'
    )
  ),
  scheduled_at timestamptz,
  pause_reason text,
  delay_min_ms integer not null default 4000,
  delay_max_ms integer not null default 8000,
  max_per_minute integer not null default 10,
  max_retries integer not null default 2,
  batch_break_every integer,
  batch_break_min_sec integer,
  batch_break_max_sec integer,
  cooldown_until timestamptz,
  total_count integer not null default 0,
  pending_count integer not null default 0,
  sent_count integer not null default 0,
  delivered_count integer not null default 0,
  read_count integer not null default 0,
  failed_count integer not null default 0,
  skipped_count integer not null default 0,
  started_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_qr_campaigns_status_scheduled on public.qr_campaigns(status, scheduled_at);
create index if not exists idx_qr_campaigns_account on public.qr_campaigns(account_id);
create index if not exists idx_qr_campaigns_created on public.qr_campaigns(created_at desc);

-- 5. Durable per-recipient job queue with strict duplicate prevention
create table if not exists public.qr_campaign_jobs (
  id uuid primary key default gen_random_uuid(),
  campaign_id uuid not null references public.qr_campaigns(id) on delete cascade,
  contact_id uuid references public.contacts(id) on delete set null,
  account_id uuid references public.whatsapp_accounts(id) on delete set null,
  phone text not null,
  contact_name text,
  rendered_body text not null,
  status text not null default 'pending' check (
    status in ('pending', 'sending', 'sent', 'delivered', 'read', 'failed', 'skipped', 'cancelled')
  ),
  -- Only true when Baileys emits actual receipt confirmation (SERVER_ACK/DELIVERY_ACK/READ)
  delivery_verified boolean not null default false,
  baileys_message_id text unique,
  attempts integer not null default 0,
  max_attempts integer not null default 2,
  next_retry_at timestamptz,
  locked_at timestamptz,
  last_error text,
  sent_at timestamptz,
  delivered_at timestamptz,
  read_at timestamptz,
  failed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint uq_qr_campaign_jobs_campaign_phone unique (campaign_id, phone)
);

create unique index if not exists uq_qr_campaign_jobs_campaign_contact
  on public.qr_campaign_jobs(campaign_id, contact_id)
  where contact_id is not null;

create index if not exists idx_qr_campaign_jobs_queue
  on public.qr_campaign_jobs(campaign_id, status, next_retry_at);
create index if not exists idx_qr_campaign_jobs_baileys_id
  on public.qr_campaign_jobs(baileys_message_id);
create index if not exists idx_qr_campaign_jobs_account_sent
  on public.qr_campaign_jobs(account_id, sent_at desc);

-- 6. Configurable conservative rate limits (bounded server-side to prevent bulk abuse)
create table if not exists public.qr_settings (
  id text primary key default 'default',
  min_delay_ms integer not null default 4000,
  max_delay_ms integer not null default 8000,
  max_per_minute integer not null default 10,
  max_per_hour integer not null default 100,
  max_campaign_batch integer not null default 1000,
  max_retries integer not null default 2,
  updated_at timestamptz not null default now()
);

insert into public.qr_settings (id)
values ('default')
on conflict (id) do nothing;

-- Enable Row Level Security (server accesses exclusively via SUPABASE_SERVICE_ROLE_KEY)
alter table public.whatsapp_accounts enable row level security;
alter table public.contact_groups enable row level security;
alter table public.contact_group_members enable row level security;
alter table public.qr_templates enable row level security;
alter table public.qr_campaigns enable row level security;
alter table public.qr_campaign_jobs enable row level security;
alter table public.qr_settings enable row level security;
