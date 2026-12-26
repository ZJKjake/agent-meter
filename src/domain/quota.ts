import { UsageCardModel, UsageQuotaModel, UsageStatus } from './usage';

export const UNKNOWN_CLAUDE_RESET_MAX_AGE = 15 * 60_000;

/** Classification always uses the actual balance, formatting is the last step. */
export function formatRemaining(value: number | null): string {
  if (value === null || !Number.isFinite(value)) {
    return '—';
  }
  if (value > 0 && value < 1) {
    return '<1%';
  }
  return Math.round(value) + '%';
}

export function quotaStatus(value: number): UsageStatus {
  return value <= 0 ? 'exhausted' : value <= 20 ? 'attention' : 'healthy';
}

export function expiresAt(card: UsageCardModel, quota: UsageQuotaModel): number {
  if (quota.resetAt) {
    return Date.parse(quota.resetAt);
  }
  if (card.tool === 'claude-code' && quota.updatedAt) {
    return Date.parse(quota.updatedAt) + UNKNOWN_CLAUDE_RESET_MAX_AGE;
  }
  return Infinity;
}

/** Re-evaluate windows on a clock tick without altering the original reading time. */
export function ageCard(card: UsageCardModel, now: number): UsageCardModel {
  if (!card.quotas.length) {
    return card;
  }
  const quotas = card.quotas.map((q) =>
    !q.isStale && expiresAt(card, q) <= now ? { ...q, isStale: true } : q,
  );
  const current = quotas.filter((q) => !q.isStale);
  const leader = current.reduce<UsageQuotaModel | undefined>(
    (first, q) =>
      !first || (q.remainingPercentage ?? Infinity) < (first.remainingPercentage ?? Infinity)
        ? q
        : first,
    undefined,
  );
  const expired = !leader;
  const status = current.some((q) => q.status === 'exhausted')
    ? 'exhausted'
    : current.some((q) => q.status === 'attention')
      ? 'attention'
      : expired || current.some((q) => q.status === 'unknown')
        ? 'unknown'
        : 'healthy';
  return {
    ...card,
    status: card.isPreviousReading ? 'attention' : status,
    ...(expired && card.providerState === 'available'
      ? {
          providerState: 'stale' as const,
          message: 'Awaiting an updated quota. The previous reading is shown for reference.',
        }
      : {}),
    quotas: quotas.map((q) => ({
      ...q,
      isHeadline: q === leader,
      status: q.isStale ? 'unknown' : q.status,
    })),
  };
}
