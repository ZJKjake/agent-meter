import * as vscode from 'vscode';
import type { UsageInsights } from '../../application/usageInsights';
import { AiToolId, DashboardModel, UsageCardModel } from '../../domain/usage';

export function displayDashboard(
  dashboard: DashboardModel,
  insights: UsageInsights,
  statusBar = false,
): DashboardModel {
  const config = vscode.workspace.getConfiguration('agentmeter');
  const hidden = config.get<AiToolId[]>('hiddenProviders', []);
  const pinned = config.get<string>('pinnedProvider', 'auto');
  const activeOnly = statusBar && config.get('statusBar.activeOnly', true);
  const visible = config.get<AiToolId[]>('statusBar.providers', ['cursor', 'claude-code', 'codex']);
  const priority = (card: UsageCardModel) =>
    card.tool === pinned
      ? -1
      : card.loading || card.quotas.length || card.providerState === 'waiting'
        ? 0
        : 1;
  const cards = dashboard.cards
    .filter(
      (c) =>
        (!Array.isArray(hidden) || !hidden.includes(c.tool)) &&
        (!statusBar || !Array.isArray(visible) || visible.includes(c.tool)) &&
        (!activeOnly || c.quotas.some((q) => !q.isStale)),
    )
    .sort((a, b) => priority(a) - priority(b))
    .map((card) => {
      if (!statusBar) {
        return { ...card, pace: insights.getPace(card) };
      }
      const preferred = config.get<string>('statusBar.' + card.tool, 'auto');
      const choice = card.quotas.find(
        (q) =>
          !q.isStale &&
          (q.periodLabel === preferred || q.scopeLabel === preferred || q.id === preferred),
      );
      return choice
        ? { ...card, quotas: card.quotas.map((q) => ({ ...q, isHeadline: q === choice })) }
        : card;
    });
  return { ...dashboard, cards, compact: config.get('compact', true) };
}
