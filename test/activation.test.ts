import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activate } from '../src/extension';
import { ClaudeUsageCollector } from '../src/infrastructure/collectors/claudeUsageCollector';
import { CursorPersonalUsageCollector } from '../src/infrastructure/collectors/cursorPersonalUsageCollector';
import { CodexUsageCollector } from '../src/infrastructure/collectors/codexUsageCollector';
import { displayDashboard } from '../src/presentation/configuration/displayPreferences';
import { UsageInsights } from '../src/application/usageInsights';
import type { DashboardModel } from '../src/domain/usage';

const mocks = vi.hoisted(() => ({
  commands: new Map<string, (...args: any[]) => any>(),
  settings: new Map<string, unknown>(),
  info: vi.fn(),
  warn: vi.fn(),
  changes: vi.fn(),
  watch: vi.fn(),
  unwatch: vi.fn(),
  status: { text: '', show: vi.fn(), dispose: vi.fn() },
}));
vi.mock('node:fs', async (original) => ({
  ...(await original<typeof import('node:fs')>()),
  watchFile: mocks.watch,
  unwatchFile: mocks.unwatch,
}));
vi.mock('vscode', () => ({
  window: {
    registerWebviewViewProvider: vi.fn(),
    onDidChangeWindowState: vi.fn(),
    createStatusBarItem: () => mocks.status,
    showInformationMessage: mocks.info,
    showWarningMessage: mocks.warn,
  },
  workspace: {
    getConfiguration: () => ({ get: (key: string, d: unknown) => mocks.settings.get(key) ?? d }),
    onDidChangeConfiguration: mocks.changes,
  },
  commands: {
    registerCommand: (name: string, callback: (...args: any[]) => any) =>
      mocks.commands.set(name, callback),
    executeCommand: vi.fn(),
  },
  env: { appName: 'Test' },
  ThemeColor: class {},
  StatusBarAlignment: { Right: 1 },
  MarkdownString: class {},
}));

let subscriptions: any[];
beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mocks.settings.clear();
  mocks.commands.clear();
  subscriptions = [];
});
afterEach(() => {
  for (const s of subscriptions) {
    s?.dispose?.();
  }
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function start() {
  const waiting = vi
    .spyOn(ClaudeUsageCollector.prototype, 'collect')
    .mockResolvedValue({ tool: 'claude-code', state: 'waiting', message: null, records: [] });
  const cursor = vi
    .spyOn(CursorPersonalUsageCollector.prototype, 'collect')
    .mockResolvedValue({ tool: 'cursor', state: 'available', message: null, records: [] });
  const codex = vi
    .spyOn(CodexUsageCollector.prototype, 'collect')
    .mockResolvedValue({ tool: 'codex', state: 'available', message: null, records: [] });
  activate({
    extension: { packageJSON: { version: '0.1.6' } },
    subscriptions,
    globalState: {
      get: (key: string, d: unknown) => (key.includes('onboarding') ? true : d),
      update: async () => {},
    },
  } as any);
  return { waiting, cursor, codex };
}

describe('desktop activation', () => {
  it('runs the other two collectors twice in five minutes including activation while Claude waits', async () => {
    const { waiting, cursor, codex } = start();
    await vi.advanceTimersByTimeAsync(300000);
    expect(waiting).toHaveBeenCalledTimes(5);
    expect(cursor).toHaveBeenCalledTimes(2);
    expect(codex).toHaveBeenCalledTimes(2);
    expect(mocks.status.text).toBe('$(agentmeter-logo) AgentMeter');
    const changed = mocks.watch.mock.calls[0][2];
    changed({ nlink: 1 }, { nlink: 0 });
    await vi.advanceTimersByTimeAsync(1);
    expect(waiting).toHaveBeenCalledTimes(6);
    expect(cursor).toHaveBeenCalledTimes(2);
    expect(codex).toHaveBeenCalledTimes(2);
  });

  it('changes appearance without collecting or showing a disable prompt for sign-in', async () => {
    const { cursor, waiting, codex } = start();
    await vi.advanceTimersByTimeAsync(0);
    mocks.settings.set('statusBar.activeOnly', false);
    mocks.changes.mock.calls[0][0]({
      affectsConfiguration: (k: string) => 'agentmeter.statusBar.activeOnly'.startsWith(k),
    });
    expect(mocks.status.text).toContain('Codex —');
    await mocks.commands.get('agentmeter.cursorSignIn')!();
    expect(mocks.info).toHaveBeenCalledWith(expect.stringContaining('sign in'), 'Check again');
    expect(mocks.warn).not.toHaveBeenCalled();
    expect(cursor).toHaveBeenCalledOnce();
    expect(codex).toHaveBeenCalledOnce();
    expect(waiting).toHaveBeenCalledOnce();
  });

  it('respects visibility, pinning and window preferences without mutating the dashboard', () => {
    const dashboard = {
      cards: [
        { tool: 'cursor', quotas: [], providerState: 'unsupported' },
        { tool: 'claude-code', quotas: [{ isHeadline: true }] },
        {
          tool: 'codex',
          quotas: [
            { isHeadline: true, periodLabel: '5-hour window' },
            { isHeadline: false, periodLabel: '1-week window' },
          ],
        },
      ],
    } as DashboardModel;
    const insights = new UsageInsights();
    expect(displayDashboard(dashboard, insights).cards.at(-1)?.tool).toBe('cursor');
    mocks.settings.set('hiddenProviders', ['cursor']);
    mocks.settings.set('pinnedProvider', 'codex');
    mocks.settings.set('statusBar.providers', ['codex']);
    mocks.settings.set('statusBar.codex', '1-week window');
    expect(displayDashboard(dashboard, insights).cards.map((c) => c.tool)).toEqual([
      'codex',
      'claude-code',
    ]);
    const bar = displayDashboard(dashboard, insights, true);
    expect(bar.cards).toHaveLength(1);
    expect(bar.cards[0].quotas.map((q) => q.isHeadline)).toEqual([false, true]);
    expect(dashboard.cards[2].quotas[0].isHeadline).toBe(true);
  });
});
