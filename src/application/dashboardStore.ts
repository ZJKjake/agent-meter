import { AiToolId, DashboardModel, TOOL_DEFINITIONS, UsageCardModel } from '../domain/usage';
import { ageCard, expiresAt } from '../domain/quota';
import { UsageService } from './usageService';

export type DashboardStoreEvent =
  | { readonly type: 'updated'; readonly dashboard: DashboardModel }
  | { readonly type: 'error'; readonly message: string };

export type DashboardStoreListener = (event: DashboardStoreEvent) => void;
export interface StoreSubscription {
  dispose(): void;
}

const ALL = TOOL_DEFINITIONS.map((d) => d.id);
const pendingCards = (): UsageCardModel[] =>
  TOOL_DEFINITIONS.map((d) => ({
    tool: d.id,
    name: d.name,
    description: d.description,
    quotas: [],
    updatedAt: null,
    providerState: 'waiting',
    status: 'unknown',
    loading: true,
    message: null,
    sourceLabel: '',
  }));

/** Share refreshes, deliver independent results early and invalidate obsolete requests. */
export class DashboardStore {
  private readonly listeners = new Set<DashboardStoreListener>();
  private dashboard?: DashboardModel;
  private refreshPromise?: Promise<DashboardModel>;
  private active = new Set<AiToolId>();
  private readonly invalidated = new Set<AiToolId>();
  private readonly queued = new Set<AiToolId>();
  private readonly previousReadings = new Map<AiToolId, { card: UsageCardModel; readAt: number }>();
  private timer?: NodeJS.Timeout;
  private clockRunning = false;

  public constructor(
    private readonly usageService: UsageService,
    private readonly now: () => number = () => Date.now(),
    private readonly historyLifetimeMs = 30 * 60_000,
  ) {}

  public clearPreviousUsage(tool: AiToolId): void {
    this.previousReadings.delete(tool);
    if (this.active.has(tool)) {
      this.invalidated.add(tool);
    }
    if (this.dashboard) {
      this.publish({
        ...this.dashboard,
        cards: this.dashboard.cards.map((card) =>
          card.tool === tool ? pendingCards().find((c) => c.tool === tool)! : card,
        ),
      });
    }
  }

  public getSnapshot(): DashboardModel | undefined {
    return this.dashboard;
  }

  public subscribe(listener: DashboardStoreListener): StoreSubscription {
    this.listeners.add(listener);
    if (this.dashboard) {
      listener({ type: 'updated', dashboard: this.dashboard });
    }
    return {
      dispose: () => {
        this.listeners.delete(listener);
      },
    };
  }

  public refresh(tools: readonly AiToolId[] = ALL): Promise<DashboardModel> {
    if (this.refreshPromise) {
      const missing = tools.filter((t) => !this.active.has(t) || this.invalidated.has(t));
      return missing.length ? this.refreshAfterCurrent(missing) : this.refreshPromise;
    }
    this.active = new Set(tools);
    const accept = (card: UsageCardModel) =>
      this.active.has(card.tool) && !this.invalidated.has(card.tool);
    const merge = (cards: readonly UsageCardModel[]) => {
      const byTool = new Map(
        cards.filter(accept).map((card) => [card.tool, this.retainPreviousReading(card)]),
      );
      return (this.dashboard?.cards ?? pendingCards()).map((card) => byTool.get(card.tool) ?? card);
    };
    this.refreshPromise = this.usageService
      .getDashboard(tools, (card) => {
        if (!accept(card)) {
          return;
        }
        this.publish({
          cards: merge([card]),
          generatedAt: new Date(this.now()).toISOString(),
          refreshing: true,
        });
      })
      .then((next) => {
        const cards = merge(next.cards);
        // Respect the stable user setup order after a full refresh.
        const ordered =
          tools.length === ALL.length
            ? next.cards.map((c) => cards.find((card) => card.tool === c.tool)!)
            : cards;
        return this.publish({ ...next, cards: ordered });
      })
      .catch((error: unknown) => {
        const message = 'Unable to load usage right now. Try refreshing again.';
        if (this.dashboard) {
          this.publish({
            ...this.dashboard,
            refreshing: false,
            refreshError: message,
            cards: this.dashboard.cards.map((card) =>
              accept(card) && (card.quotas.length || card.loading)
                ? this.retainPreviousReading({
                    ...card,
                    providerState: 'unavailable',
                    quotas: [],
                    updatedAt: null,
                    isPreviousReading: false,
                    loading: false,
                    status: 'unknown',
                    message,
                  })
                : card,
            ),
          });
        } else {
          this.notify({ type: 'error', message });
        }
        throw error;
      })
      .finally(() => {
        this.refreshPromise = undefined;
        this.active.clear();
        this.invalidated.clear();
      });
    return this.refreshPromise;
  }

  /** Changes during a read require a new result, even if the same tool is busy. */
  public refreshAfterCurrent(tools: readonly AiToolId[]): Promise<DashboardModel> {
    if (!this.refreshPromise) {
      return this.refresh(tools);
    }
    tools.forEach((tool) => this.queued.add(tool));
    return this.refreshPromise
      .catch(() => undefined)
      .then(() => {
        if (!this.queued.size) {
          return this.refreshPromise ?? this.dashboard!;
        }
        const selected = [...this.queued];
        this.queued.clear();
        return this.refresh(selected);
      });
  }

  /** Invalidate at the actual boundary, even with a one-hour polling interval. */
  public startClock(): void {
    this.clockRunning = true;
    this.scheduleBoundary();
  }

  public dispose(): void {
    this.clockRunning = false;
    clearTimeout(this.timer);
    this.listeners.clear();
  }

  private scheduleBoundary(): void {
    if (!this.clockRunning || !this.dashboard) {
      return;
    }
    clearTimeout(this.timer);
    let next = Infinity;
    for (const card of this.dashboard.cards) {
      for (const quota of card.quotas) {
        if (!quota.isStale) {
          next = Math.min(next, expiresAt(card, quota));
        }
      }
      const history = this.previousReadings.get(card.tool);
      if (card.isPreviousReading && history) {
        next = Math.min(next, history.readAt + this.historyLifetimeMs);
      }
    }
    if (!Number.isFinite(next)) {
      return;
    }
    this.timer = setTimeout(
      () => {
        if (!this.dashboard) {
          return;
        }
        const now = this.now();
        const reset: AiToolId[] = [];
        const cards = this.dashboard.cards.map((card) => {
          if (card.isPreviousReading) {
            const history = this.previousReadings.get(card.tool);
            if (!history || now >= history.readAt + this.historyLifetimeMs) {
              this.previousReadings.delete(card.tool);
              return {
                ...card,
                providerState: 'unavailable' as const,
                status: 'unknown' as const,
                quotas: [],
                isPreviousReading: false,
                updatedAt: null,
                message: 'Reconnecting to the provider.',
              };
            }
          }
          if (card.quotas.some((q) => !q.isStale && expiresAt(card, q) <= now)) {
            if (!card.isPreviousReading) {
              reset.push(card.tool);
            }
            return ageCard(card, now);
          }
          return card;
        });
        this.publish({ ...this.dashboard, cards });
        if (reset.length) {
          void this.refreshAfterCurrent(reset).catch(() => undefined);
        }
      },
      Math.max(1, Math.min(next - this.now(), 2_147_483_647)),
    );
  }

  private retainPreviousReading(input: UsageCardModel): UsageCardModel {
    const card = ageCard(input, this.now());
    if (card.providerState !== 'unavailable') {
      if (card.providerState === 'available' && card.quotas.length) {
        this.previousReadings.set(card.tool, { card, readAt: this.now() });
      } else {
        this.previousReadings.delete(card.tool);
      }
      return card;
    }
    const previous = this.previousReadings.get(card.tool);
    if (!previous) {
      return card;
    }
    if (
      previous.card.location !== card.location ||
      previous.card.locationLabel !== card.locationLabel ||
      (card.profileKey && card.profileKey !== previous.card.profileKey) ||
      this.now() - previous.readAt >= this.historyLifetimeMs
    ) {
      this.previousReadings.delete(card.tool);
      return card;
    }
    return ageCard(
      {
        ...previous.card,
        isPreviousReading: true,
        providerState: 'stale',
        status: 'attention',
        message:
          'Last known usage from the previous connection. Reconnecting to confirm the current account.',
      },
      this.now(),
    );
  }

  private publish(dashboard: DashboardModel): DashboardModel {
    this.dashboard = dashboard;
    this.scheduleBoundary();
    this.notify({ type: 'updated', dashboard });
    return dashboard;
  }

  private notify(event: DashboardStoreEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }
}
