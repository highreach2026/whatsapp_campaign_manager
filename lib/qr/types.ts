export type QrAccountStatus = "connected" | "connecting" | "disconnected";

export type QrMediaType = "image" | "video" | "document";

export type QrCampaignStatus =
  | "scheduled"
  | "running"
  | "paused"
  | "waiting_connection"
  | "completed"
  | "completed_with_errors"
  | "failed"
  | "cancelled";

export type QrJobStatus =
  | "pending"
  | "sending"
  | "sent"
  | "delivered"
  | "read"
  | "failed"
  | "skipped"
  | "cancelled";

/**
 * Safe public view of a WhatsApp QR account returned to the frontend.
 * NEVER includes Baileys auth keys, creds.json contents, or filesystem paths.
 */
export interface QrAccountView {
  id: string;
  label: string;
  status: QrAccountStatus;
  phoneNumber: string | null;
  pushName: string | null;
  sessionExists: boolean;
  qrDataUrl: string | null;
  qrGeneratedAt: string | null;
  lastConnectedAt: string | null;
  lastDisconnectedAt: string | null;
  lastError: string | null;
  createdAt: string;
}

export interface QrTemplate {
  id: string;
  name: string;
  body: string;
  variables: string[];
  media_type: QrMediaType | null;
  media_storage_key: string | null;
  media_filename: string | null;
  media_mime: string | null;
  button_text?: string | null;
  button_url?: string | null;
  created_at: string;
  updated_at: string;
}

export interface ContactGroup {
  id: string;
  name: string;
  description: string | null;
  memberCount: number;
  optedInCount: number;
  memberIds: string[];
  created_at: string;
  updated_at: string;
}

export interface QrContact {
  id: string;
  phone: string;
  name?: string | null;
  company?: string | null;
  city?: string | null;
  tags?: string[] | null;
  custom_fields?: Record<string, string> | null;
  opt_in: boolean;
  opt_in_source?: string | null;
  opt_in_at?: string | null;
  opted_out_at?: string | null;
  created_at: string;
}

export interface QrCampaign {
  id: string;
  name: string;
  account_id: string | null;
  account_label?: string | null;
  account_status?: QrAccountStatus | null;
  template_id: string | null;
  template_name: string;
  message_body: string;
  media_type: QrMediaType | null;
  media_storage_key: string | null;
  media_filename: string | null;
  media_mime: string | null;
  button_text?: string | null;
  button_url?: string | null;
  status: QrCampaignStatus;
  scheduled_at: string | null;
  pause_reason: string | null;
  delay_min_ms: number;
  delay_max_ms: number;
  max_per_minute: number;
  max_retries: number;
  batch_break_every?: number | null;
  batch_break_min_sec?: number | null;
  batch_break_max_sec?: number | null;
  cooldown_until?: string | null;
  total_count: number;
  pending_count: number;
  sent_count: number;
  delivered_count: number;
  read_count: number;
  failed_count: number;
  skipped_count: number;
  started_at: string | null;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface QrCampaignJob {
  id: string;
  campaign_id: string;
  contact_id: string | null;
  account_id: string | null;
  phone: string;
  contact_name: string | null;
  rendered_body: string;
  status: QrJobStatus;
  delivery_verified: boolean;
  baileys_message_id: string | null;
  attempts: number;
  max_attempts: number;
  next_retry_at: string | null;
  last_error: string | null;
  sent_at: string | null;
  delivered_at: string | null;
  read_at: string | null;
  failed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface QrRateLimitSettings {
  min_delay_ms: number;
  max_delay_ms: number;
  max_per_minute: number;
  max_per_hour: number;
  max_campaign_batch: number;
  max_retries: number;
}

export interface QrDashboardSummary {
  totalContacts: number;
  optedInContacts: number;
  totalCampaigns: number;
  activeCampaigns: number;
  scheduledCampaigns: number;
  messagesSent: number;
  verifiedDelivered: number;
  verifiedRead: number;
  failedMessages: number;
  pendingMessages: number;
  skippedMessages: number;
}
