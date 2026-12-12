import type { QrRateLimitSettings } from "./types";

/**
 * Hard safety boundaries for unofficial QR-based WhatsApp sending.
 * Prevents misconfiguration into unlimited bulk blasting.
 */
export const QR_SAFETY_BOUNDS = {
  MIN_DELAY_FLOOR_MS: 3000,
  MIN_DELAY_CEIL_MS: 60000,
  MAX_DELAY_FLOOR_MS: 4000,
  MAX_DELAY_CEIL_MS: 120000,
  MAX_PER_MINUTE_MIN: 1,
  MAX_PER_MINUTE_CAP: 20,
  MAX_PER_HOUR_MIN: 5,
  MAX_PER_HOUR_CAP: 200,
  MAX_BATCH_MIN: 1,
  MAX_BATCH_CAP: 1000,
  MAX_RETRIES_MIN: 0,
  MAX_RETRIES_CAP: 3,
  BATCH_BREAK_EVERY_MIN: 5,
  BATCH_BREAK_EVERY_MAX: 100,
  BATCH_BREAK_MIN_SEC_FLOOR: 30,
  BATCH_BREAK_MIN_SEC_CEIL: 1800,
  BATCH_BREAK_MAX_SEC_CEIL: 3600,
} as const;

export interface BatchBreakSettings {
  batch_break_every: number | null;
  batch_break_min_sec: number | null;
  batch_break_max_sec: number | null;
}

export function clampBatchBreakSettings(input: {
  batch_break_every?: number | null;
  batch_break_min_sec?: number | null;
  batch_break_max_sec?: number | null;
}): BatchBreakSettings {
  const rawEvery = input.batch_break_every;
  if (rawEvery === null || rawEvery === undefined || rawEvery <= 0) {
    return {
      batch_break_every: null,
      batch_break_min_sec: null,
      batch_break_max_sec: null,
    };
  }

  const every = clamp(
    rawEvery,
    QR_SAFETY_BOUNDS.BATCH_BREAK_EVERY_MIN,
    QR_SAFETY_BOUNDS.BATCH_BREAK_EVERY_MAX
  );
  const minSec = clamp(
    input.batch_break_min_sec ?? 120,
    QR_SAFETY_BOUNDS.BATCH_BREAK_MIN_SEC_FLOOR,
    QR_SAFETY_BOUNDS.BATCH_BREAK_MIN_SEC_CEIL
  );
  const maxSecRaw = clamp(
    input.batch_break_max_sec ?? Math.max(minSec + 60, 300),
    QR_SAFETY_BOUNDS.BATCH_BREAK_MIN_SEC_FLOOR,
    QR_SAFETY_BOUNDS.BATCH_BREAK_MAX_SEC_CEIL
  );
  const maxSec = Math.max(minSec, maxSecRaw);

  return {
    batch_break_every: every,
    batch_break_min_sec: minSec,
    batch_break_max_sec: maxSec,
  };
}

/**
 * Computes a randomized cooldown break duration (in ms) between batches.
 */
export function computeBatchBreakMs(
  minSec: number,
  maxSec: number,
  rng: () => number = Math.random
): number {
  const lowSec = Math.max(QR_SAFETY_BOUNDS.BATCH_BREAK_MIN_SEC_FLOOR, Math.floor(minSec));
  const highSec = Math.max(lowSec, Math.floor(maxSec));
  const lowMs = lowSec * 1000;
  const highMs = highSec * 1000;
  return lowMs + Math.floor(rng() * (highMs - lowMs + 1));
}

function envInt(name: string, fallback: number): number {
  const parsed = Number(process.env[name]);
  return Number.isFinite(parsed) ? Math.floor(parsed) : fallback;
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

export function defaultRateLimitSettings(): QrRateLimitSettings {
  return clampRateLimitSettings({
    min_delay_ms: envInt("QR_MIN_DELAY_MS", 4000),
    max_delay_ms: envInt("QR_MAX_DELAY_MS", 8000),
    max_per_minute: envInt("QR_MAX_PER_MINUTE", 10),
    max_per_hour: envInt("QR_MAX_PER_HOUR", 100),
    max_campaign_batch: envInt("QR_MAX_CAMPAIGN_BATCH", 1000),
    max_retries: envInt("QR_MAX_RETRIES", 2),
  });
}

export function clampRateLimitSettings(
  input: Partial<QrRateLimitSettings>
): QrRateLimitSettings {
  const minDelay = clamp(
    input.min_delay_ms ?? 4000,
    QR_SAFETY_BOUNDS.MIN_DELAY_FLOOR_MS,
    QR_SAFETY_BOUNDS.MIN_DELAY_CEIL_MS
  );
  const maxDelayRaw = clamp(
    input.max_delay_ms ?? Math.max(minDelay + 2000, 8000),
    QR_SAFETY_BOUNDS.MAX_DELAY_FLOOR_MS,
    QR_SAFETY_BOUNDS.MAX_DELAY_CEIL_MS
  );
  const maxDelay = Math.max(minDelay, maxDelayRaw);

  const maxPerMinute = clamp(
    input.max_per_minute ?? 10,
    QR_SAFETY_BOUNDS.MAX_PER_MINUTE_MIN,
    QR_SAFETY_BOUNDS.MAX_PER_MINUTE_CAP
  );
  const maxPerHour = Math.max(
    maxPerMinute,
    clamp(
      input.max_per_hour ?? 100,
      QR_SAFETY_BOUNDS.MAX_PER_HOUR_MIN,
      QR_SAFETY_BOUNDS.MAX_PER_HOUR_CAP
    )
  );
  const maxCampaignBatch = clamp(
    input.max_campaign_batch ?? 1000,
    QR_SAFETY_BOUNDS.MAX_BATCH_MIN,
    QR_SAFETY_BOUNDS.MAX_BATCH_CAP
  );
  const maxRetries = clamp(
    input.max_retries ?? 2,
    QR_SAFETY_BOUNDS.MAX_RETRIES_MIN,
    QR_SAFETY_BOUNDS.MAX_RETRIES_CAP
  );

  return {
    min_delay_ms: minDelay,
    max_delay_ms: maxDelay,
    max_per_minute: maxPerMinute,
    max_per_hour: maxPerHour,
    max_campaign_batch: maxCampaignBatch,
    max_retries: maxRetries,
  };
}

/**
 * Computes a conservative delay between messages within [minDelayMs, maxDelayMs].
 */
export function computeInterMessageDelayMs(
  minDelayMs: number,
  maxDelayMs: number,
  rng: () => number = Math.random
): number {
  const low = Math.max(QR_SAFETY_BOUNDS.MIN_DELAY_FLOOR_MS, Math.floor(minDelayMs));
  const high = Math.max(low, Math.floor(maxDelayMs));
  return low + Math.floor(rng() * (high - low + 1));
}

export interface RateCheckResult {
  allowed: boolean;
  waitMs: number;
  reason?: string;
}

/**
 * In-memory per-account sliding-window rate limiter paired with DB send timestamps.
 * Ensures each WhatsApp account respects conservative spacing, per-minute, and per-hour limits.
 */
export class AccountRateLimiter {
  private readonly sendHistory = new Map<string, number[]>();
  private readonly nextAllowedAt = new Map<string, number>();

  seedRecentSends(accountId: string, timestampsMs: number[]) {
    const existing = this.sendHistory.get(accountId) || [];
    const merged = Array.from(new Set([...existing, ...timestampsMs])).sort((a, b) => a - b);
    this.sendHistory.set(accountId, merged);
  }

  check(
    accountId: string,
    settings: Pick<QrRateLimitSettings, "min_delay_ms" | "max_delay_ms" | "max_per_minute" | "max_per_hour">,
    nowMs: number = Date.now()
  ): RateCheckResult {
    const nextAt = this.nextAllowedAt.get(accountId) || 0;
    if (nowMs < nextAt) {
      return {
        allowed: false,
        waitMs: nextAt - nowMs,
        reason: "Inter-message spacing cooldown",
      };
    }

    const oneHourAgo = nowMs - 60 * 60 * 1000;
    const oneMinuteAgo = nowMs - 60 * 1000;

    const pruned = (this.sendHistory.get(accountId) || []).filter((ts) => ts > oneHourAgo);
    this.sendHistory.set(accountId, pruned);

    if (pruned.length >= settings.max_per_hour) {
      const oldest = pruned[0];
      return {
        allowed: false,
        waitMs: Math.max(1000, oldest + 60 * 60 * 1000 - nowMs),
        reason: `Hourly conservative limit reached (${settings.max_per_hour}/hour)`,
      };
    }

    const lastMinute = pruned.filter((ts) => ts > oneMinuteAgo);
    if (lastMinute.length >= settings.max_per_minute) {
      const oldestInMinute = lastMinute[0];
      return {
        allowed: false,
        waitMs: Math.max(1000, oldestInMinute + 60 * 1000 - nowMs),
        reason: `Per-minute conservative limit reached (${settings.max_per_minute}/min)`,
      };
    }

    return { allowed: true, waitMs: 0 };
  }

  recordSend(
    accountId: string,
    settings: Pick<QrRateLimitSettings, "min_delay_ms" | "max_delay_ms">,
    nowMs: number = Date.now(),
    rng: () => number = Math.random
  ): number {
    const history = this.sendHistory.get(accountId) || [];
    history.push(nowMs);
    this.sendHistory.set(accountId, history);

    const delayMs = computeInterMessageDelayMs(settings.min_delay_ms, settings.max_delay_ms, rng);
    this.nextAllowedAt.set(accountId, nowMs + delayMs);
    return delayMs;
  }
}
