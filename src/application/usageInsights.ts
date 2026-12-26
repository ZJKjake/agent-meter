import { AiToolId, UsageCardModel } from '../domain/usage';
import { formatRemaining } from '../domain/quota';

type Point = { time: number; remaining: number };
interface Series {
  readonly identity: string;
  points: Point[];
}

/** Session-only estimates. Never persist readings, mix windows, or infer usage while offline. */
export class UsageInsights {
  private readonly series = new Map<AiToolId, Series>();
  private readonly hints = new Map<AiToolId, string>();
  private readonly alerts = new Map<AiToolId, Set<string>>();

  public getPace(card: UsageCardModel): string | undefined {
    const series = this.series.get(card.tool);
    return series && this.identity(card) === series.identity ? this.hints.get(card.tool) : undefined;
  }

  public observe(card: UsageCardModel, showPace: boolean, threshold: number): string | undefined {
    const quota = card.quotas.find((q) => q.isHeadline && !q.isStale);
    const left = quota?.remainingPercentage;
    const key = this.identity(card);
    this.hints.delete(card.tool);
    if (!key || !quota || left == null || (!showPace && !threshold)) {
      if (!card.isPreviousReading) {
        this.series.delete(card.tool);
        this.alerts.delete(card.tool);
      }
      return;
    }
    const time = Date.parse(quota.updatedAt ?? '');
    const expires = Date.parse(quota.resetAt ?? '');
    if (!Number.isFinite(time) || (expires && expires <= Date.now())) {
      return;
    }
    let series = this.series.get(card.tool);
    if (!series || series.identity !== key) {
      series = { identity: key, points: [] };
      this.series.set(card.tool, series);
    }
    const last = series.points.at(-1);
    if (last && (time < last.time || left > last.remaining || time - last.time > 30 * 60_000)) {
      series.points = [];
    }
    if (!showPace) {
      series.points = [];
    }
    if (showPace && expires && left > 0 && Date.now() - time <= 30 * 60_000) {
      if (time !== series.points.at(-1)?.time) {
        series.points.push({ time, remaining: left });
      }
      series.points = series.points.filter((p) => time - p.time <= 3_600_000).slice(-120);
      const start = series.points[0];
      if (series.points.length >= 3 && time - start.time >= 600_000 && start.remaining > left) {
        const rate = ((start.remaining - left) * 3_600_000) / (time - start.time);
        const hours = left / rate;
        const duration = hours < 1 ? Math.max(1, Math.round(hours * 60)) + 'm' : hours.toFixed(1) + 'h';
        const forecast =
          time + hours * 3_600_000 < expires ? 'may run out in ' + duration : 'on track until reset';
        this.hints.set(
          card.tool,
          `Estimated ${rate < 0.1 ? '<0.1' : rate.toFixed(1)} points/h · ${forecast}`,
        );
      }
    }
    // A different window may temporarily lead. Keep its alert until that
    // window recovers or resets, so swapping headlines never repeats alerts.
    const alerts = this.alerts.get(card.tool) ?? new Set<string>();
    const live = new Set(
      card.quotas
        .filter(
          (q) =>
            !q.isStale &&
            q.remainingPercentage !== null &&
            q.remainingPercentage <= threshold &&
            threshold > 0,
        )
        .map((q) => this.quotaKey(card, q)),
    );
    for (const id of alerts) {
      if (!live.has(id)) {
        alerts.delete(id);
      }
    }
    this.alerts.set(card.tool, alerts);
    if (live.has(key) && !alerts.has(key)) {
      alerts.add(key);
      const label = quota.scopeLabel || quota.periodLabel;
      return `${card.name} · ${label} · ${formatRemaining(left)} remaining`;
    }
  }

  private identity(card: UsageCardModel): string | undefined {
    const q = card.quotas.find((item) => item.isHeadline && !item.isStale);
    if (!q || card.providerState !== 'available' || card.isPreviousReading) {
      return;
    }
    return this.quotaKey(card, q);
  }

  private quotaKey(card: UsageCardModel, q: UsageCardModel['quotas'][number]): string {
    return JSON.stringify([
      card.location,
      card.locationLabel,
      card.profileKey,
      q.id,
      q.scopeLabel,
      q.periodLabel,
      q.resetAt,
    ]);
  }
}
