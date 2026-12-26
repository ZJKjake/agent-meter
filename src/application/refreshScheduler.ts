import { AiToolId, UsageCardModel } from '../domain/usage';

export interface IntervalClock {
  setInterval(callback: () => void, delayMs: number): unknown;
  clearInterval(handle: unknown): void;
}

const systemClock: IntervalClock = {
  setInterval: (callback, delayMs) => setInterval(callback, delayMs),
  clearInterval: (handle) =>
    clearInterval(handle as ReturnType<typeof setInterval>),
};

/** Keeps provider data current while ensuring refresh failures stay recoverable. */
export class RefreshScheduler {
  private intervalHandle: unknown;
  private disposed = false;
  private retrying = false;
  private intervalMs = 0;
  private inFlight = false;
  private readonly retries = new Map<AiToolId, { attempt: number; handle?: unknown }>();

  public constructor(
    private readonly refresh: () => Promise<unknown>,
    intervalMs: number,
    private readonly clock: IntervalClock = systemClock,
  ) {
    this.restart(intervalMs);
  }

  public restart(intervalMs: number): void {
    this.intervalMs = intervalMs;
    this.clearTimer();

    if (this.disposed || !Number.isFinite(intervalMs) || intervalMs <= 0) {
      return;
    }

    this.intervalHandle = this.clock.setInterval(
      () => this.refreshNow(),
      this.retrying ? Math.min(intervalMs, 30_000) : intervalMs,
    );
  }

  public setRetrying(retrying: boolean): void {
    if (this.retrying === retrying) { return; }
    this.retrying = retrying;
    this.restart(this.intervalMs);
  }

  public refreshNow(): void {
    if (this.disposed || this.inFlight) {
      return;
    }

    this.inFlight = true;
    void Promise.resolve().then(() => this.refresh()).catch(() => undefined)
      .finally(() => { this.inFlight = false; });
  }

  public syncRetries(cards: readonly UsageCardModel[], retry: (tool: AiToolId) => Promise<unknown>): void {
    if (this.disposed) { return; }
    for (const card of cards) {
      const state = this.retries.get(card.tool) ?? { attempt: 0 };
      const needsRetry = !card.loading && (card.providerState === 'unavailable' ||
        card.providerState === 'waiting' || card.isPreviousReading ||
        (card.providerState === 'stale' && card.quotas.length > 0));
      if (!needsRetry) {
        if (state.handle !== undefined) { this.clock.clearInterval(state.handle); }
        this.retries.delete(card.tool);
        continue;
      }
      if (state.handle !== undefined) { continue; }
      const delay = Math.min(30_000 * 2 ** state.attempt, 240_000);
      if (delay >= this.intervalMs) { continue; }
      state.handle = this.clock.setInterval(() => {
        this.clock.clearInterval(state.handle);
        state.handle = undefined;
        state.attempt = Math.min(state.attempt + 1, 3);
        if (!this.disposed) { void retry(card.tool).catch(() => undefined); }
      }, delay);
      this.retries.set(card.tool, state);
    }
  }

  public dispose(): void {
    this.disposed = true;
    for (const { handle } of this.retries.values()) {
      if (handle !== undefined) { this.clock.clearInterval(handle); }
    }
    this.retries.clear();
    this.clearTimer();
  }

  private clearTimer(): void {
    if (this.intervalHandle !== undefined) {
      this.clock.clearInterval(this.intervalHandle);
      this.intervalHandle = undefined;
    }
  }
}
