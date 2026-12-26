import * as vscode from 'vscode';
import { watchFile, unwatchFile, Stats } from 'node:fs';
import { UsageInsights } from './application/usageInsights';
import { getClaudeUsageCachePath } from './infrastructure/claude/claudeProfile';
import { displayDashboard } from './presentation/configuration/displayPreferences';
import { DashboardStore } from './application/dashboardStore';
import { RefreshScheduler } from './application/refreshScheduler';
import { UsageService } from './application/usageService';
import { ProviderFirstReportedAt, ProviderOrderStore } from './domain/usage';
import { ClaudeUsageCollector } from './infrastructure/collectors/claudeUsageCollector';
import { CodexUsageCollector } from './infrastructure/collectors/codexUsageCollector';
import {
  CursorPersonalUsageCollector,
  getCursorStateDatabasePathFromStorage,
} from './infrastructure/collectors/cursorPersonalUsageCollector';
import {
  configureClaudeCode,
  configureCodex,
  configureCursor,
} from './presentation/configuration/providerConfiguration';
import { HostUsageRepository } from './infrastructure/hosts/hostUsageRepository';
import { encodeUsage } from './infrastructure/hosts/usageProtocol';
import { RemoteUsageRepository } from './infrastructure/hosts/remoteUsageRepository';
import { CollectorUsageRepository } from './infrastructure/usage/collectorUsageRepository';
import { AgentMeterViewProvider } from './presentation/sidebar/agentMeterViewProvider';
import { StatusBarManager } from './presentation/statusBar/statusBarManager';
import { migrateToDesktop } from './infrastructure/installation/desktopMigration';
import { ensureClaudeStatusLine } from './infrastructure/claude/automaticClaudeSetup';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export function activate(context: vscode.ExtensionContext): void {
  if (vscode.env.remoteName && context.extension.extensionKind === vscode.ExtensionKind.Workspace) {
    void migrateToDesktop(context);
    return;
  }
  const extensionVersion = getExtensionVersion(context);
  const isRemote = Boolean(vscode.env.remoteName);
  const cursor = new CursorPersonalUsageCollector({
    clientVersion: extensionVersion,
    databasePath: /cursor/i.test(vscode.env.appName)
      ? getCursorStateDatabasePathFromStorage(context.globalStorageUri.fsPath)
      : undefined,
    isEnabled: () =>
      vscode.workspace
        .getConfiguration('agentmeter')
        .get<boolean>('cursor.experimentalPersonalUsage.enabled', true),
  });
  const desktopRepository = new CollectorUsageRepository([
    cursor,
    new ClaudeUsageCollector(undefined, undefined, undefined, undefined, async () => {
      if (!vscode.workspace.getConfiguration('agentmeter').get('claude.autoConfigure', true)) {
        return false;
      }
      return ensureClaudeStatusLine({
        bridgeSource: await readFile(
          join(context.extensionPath, 'dist', 'claude-statusline-bridge.js'),
          'utf8',
        ),
      });
    }),
    new CodexUsageCollector(undefined, undefined, extensionVersion),
  ]);
  const workspaceRepository = isRemote ? new RemoteUsageRepository(context) : undefined;
  if (workspaceRepository) {
    context.subscriptions.push(workspaceRepository);
  }
  const usageRepository = new HostUsageRepository(
    (tools) =>
      desktopRepository.getUsage(isRemote ? ['cursor'] : tools).then((usage) => encodeUsage(usage)),
    workspaceRepository,
    getWorkspaceLabel(vscode.env.remoteName),
  );
  const usageService = new UsageService(usageRepository, createProviderOrderStore(context));
  const dashboardStore = new DashboardStore(usageService);
  const insights = new UsageInsights();
  const viewProvider = new AgentMeterViewProvider(dashboardStore, context.extensionUri, (dashboard) =>
    displayDashboard(dashboard, insights),
  );
  const statusBarManager = new StatusBarManager(dashboardStore, (dashboard) =>
    displayDashboard(dashboard, insights, true),
  );
  const refreshScheduler = new RefreshScheduler(() => dashboardStore.refresh(), getRefreshIntervalMs());

  dashboardStore.startClock();
  if (!isRemote) {
    // The bridge atomically replaces this file. A file-descriptor watch would
    // stop seeing updates after the first rename, including the first install.
    const path = getClaudeUsageCachePath();
    const changed = (current: Stats, previous: Stats) => {
      if (current.nlink || previous.nlink) {
        void dashboardStore.refreshAfterCurrent(['claude-code']).catch(() => undefined);
      }
    };
    watchFile(path, { persistent: false, interval: 3000 }, changed);
    context.subscriptions.push({ dispose: () => unwatchFile(path, changed) });
  }

  const updateInsights = () => {
    const settings = vscode.workspace.getConfiguration('agentmeter');
    const threshold = settings.get<number>('lowQuotaThreshold', 0);
    const hidden = settings.get<string[]>('hiddenProviders', []);
    for (const card of dashboardStore.getSnapshot()?.cards ?? []) {
      const alert = insights.observe(card, settings.get('showPace', false), threshold);
      if (alert && (!Array.isArray(hidden) || !hidden.includes(card.tool))) {
        void vscode.window.showWarningMessage(alert);
      }
    }
  };

  let lastFocusCheck = Date.now();
  context.subscriptions.push(
    dashboardStore,
    { dispose: () => cursor.cancel() },
    dashboardStore.subscribe((event) => {
      if (event.type === 'updated' && event.dashboard.refreshing) {
        return;
      }
      refreshScheduler.setRetrying(event.type === 'error' || Boolean(event.dashboard.refreshError));
      if (event.type === 'updated') {
        refreshScheduler.syncRetries(event.dashboard.cards, (tool) => dashboardStore.refresh([tool]));
        updateInsights();
      }
    }),
    statusBarManager,
    refreshScheduler,
    vscode.window.registerWebviewViewProvider(AgentMeterViewProvider.viewType, viewProvider, {
      webviewOptions: {
        retainContextWhenHidden: true,
      },
    }),
    vscode.commands.registerCommand('agentmeter.refresh', () => dashboardStore.refresh()),
    vscode.commands.registerCommand('agentmeter.focus', () =>
      vscode.commands.executeCommand('workbench.view.extension.agentmeter'),
    ),
    vscode.commands.registerCommand('agentmeter.configureClaudeCode', () =>
      configureProvider('claude-code', context, dashboardStore, workspaceRepository),
    ),
    vscode.commands.registerCommand('agentmeter.configureCursor', () =>
      configureProvider('cursor', context, dashboardStore, workspaceRepository),
    ),
    vscode.commands.registerCommand('agentmeter.configureCodex', () =>
      configureProvider('codex', context, dashboardStore, workspaceRepository),
    ),
    vscode.commands.registerCommand('agentmeter.restoreClaudeCode', async () => {
      try {
        if (workspaceRepository) {
          await workspaceRepository.configureClaude(true);
        } else {
          await configureClaudeCode(context, true);
        }
        dashboardStore.clearPreviousUsage('claude-code');
        await dashboardStore.refresh(['claude-code']);
      } catch {
        void vscode.window.showErrorMessage(
          'Could not restore the Claude status line. Check the workspace connection.',
        );
      }
    }),
    vscode.commands.registerCommand('agentmeter.customize', () =>
      vscode.commands.executeCommand('workbench.action.openSettings', '@ext:zjkjake.agentmeter'),
    ),
    vscode.commands.registerCommand('agentmeter.cursorSignIn', async () => {
      const choice = await vscode.window.showInformationMessage(
        'Open Cursor on this computer and sign in from Cursor Settings. Return here when you are signed in.',
        'Check again',
      );
      if (choice) {
        await dashboardStore.refresh(['cursor']).catch(() => undefined);
      }
    }),
    vscode.commands.registerCommand('agentmeter.diagnostics', async () => {
      const dashboard =
        dashboardStore.getSnapshot() ?? (await dashboardStore.refresh().catch(() => undefined));
      if (!dashboard) {
        void vscode.window.showWarningMessage('No usage checks completed. Try Refresh Usage.');
        return;
      }
      const selected = await vscode.window.showQuickPick(
        dashboard.cards.map((card) => ({
          label: card.name,
          tool: card.tool,
          description: [card.locationLabel ?? 'This computer', card.providerState].join(' · '),
          detail: [
            card.message,
            card.checkedAt && 'Checked ' + new Date(card.checkedAt).toLocaleString(),
          ]
            .filter(Boolean)
            .join(' · '),
        })),
        { title: 'AgentMeter diagnostics', placeHolder: 'Select one provider to check again' },
      );
      if (selected) {
        await dashboardStore.refresh([selected.tool]).catch(() => undefined);
      }
    }),
    vscode.commands.registerCommand('agentmeter.configureProviders', () => configureProviders()),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('agentmeter')) {
        if (event.affectsConfiguration('agentmeter.refreshIntervalMinutes')) {
          refreshScheduler.restart(getRefreshIntervalMs());
        }
        if (event.affectsConfiguration('agentmeter.cursor.experimentalPersonalUsage.enabled')) {
          cursor.cancel();
          dashboardStore.clearPreviousUsage('cursor');
          void dashboardStore.refresh(['cursor']).catch(() => undefined);
        }
        if (event.affectsConfiguration('agentmeter.claude.autoConfigure')) {
          dashboardStore.clearPreviousUsage('claude-code');
          void dashboardStore.refresh(['claude-code']).catch(() => undefined);
        }
        updateInsights();
        statusBarManager.redraw();
        viewProvider.redraw();
      }
    }),
    vscode.window.onDidChangeWindowState((state) => {
      if (state.focused && Date.now() - lastFocusCheck >= 15_000) {
        lastFocusCheck = Date.now();
        refreshScheduler.refreshNow();
      }
    }),
  );

  void initializeDashboard(context, dashboardStore).catch(() => undefined);
}

export function deactivate(): void {}

/**
 * Card order follows the order providers were set up in, so it is kept in
 * global state rather than per workspace: the same providers back every
 * window, and cards reshuffling between projects would read as a fault.
 */
function createProviderOrderStore(context: vscode.ExtensionContext): ProviderOrderStore {
  const key = 'agentmeter.providerOrder.v1';

  return {
    read: () => context.globalState.get<ProviderFirstReportedAt>(key, {}),
    write: async (value) => {
      await context.globalState.update(key, value);
    },
  };
}

function getExtensionVersion(context: vscode.ExtensionContext): string {
  const version = context.extension.packageJSON.version;
  return typeof version === 'string' && version.length > 0 ? version : 'unknown';
}

function getRefreshIntervalMs(): number {
  const configuredMinutes = vscode.workspace
    .getConfiguration('agentmeter')
    .get<number>('refreshIntervalMinutes', 5);
  const minutes = Number.isFinite(configuredMinutes) ? Math.min(60, Math.max(1, configuredMinutes)) : 5;
  return minutes * 60_000;
}

async function configureProviders(): Promise<void> {
  const selection = await vscode.window.showQuickPick(
    [
      {
        label: 'Cursor',
        description: 'Manage the experimental personal-plan adapter',
        command: 'agentmeter.configureCursor',
      },
      {
        label: 'Claude Code',
        description: 'Install the official status-line bridge',
        command: 'agentmeter.configureClaudeCode',
      },
      {
        label: 'Codex',
        description: 'Connect your Codex CLI',
        command: 'agentmeter.configureCodex',
      },
    ],
    {
      title: 'Configure AgentMeter providers',
      placeHolder: 'Choose a provider',
    },
  );

  if (selection) {
    await vscode.commands.executeCommand(selection.command);
  }
}

async function initializeDashboard(
  context: vscode.ExtensionContext,
  dashboardStore: DashboardStore,
): Promise<void> {
  await dashboardStore.refresh().catch(() => undefined);

  const onboardingKey = 'agentmeter.onboarding.v1.shown';
  if (context.globalState.get<boolean>(onboardingKey, false)) {
    return;
  }

  await context.globalState.update(onboardingKey, true);
  await vscode.commands.executeCommand('workbench.view.extension.agentmeter');
}

function getWorkspaceLabel(remoteName: string | undefined): string {
  switch (remoteName) {
    case 'ssh-remote':
      return 'SSH';
    case 'dev-container':
    case 'attached-container':
      return 'Container';
    case 'wsl':
      return 'WSL';
    case 'codespaces':
      return 'Codespaces';
    default:
      return 'Remote';
  }
}

async function configureProvider(
  tool: 'cursor' | 'claude-code' | 'codex',
  context: vscode.ExtensionContext,
  dashboardStore: DashboardStore,
  workspaceRepository?: RemoteUsageRepository,
): Promise<void> {
  try {
    if (tool === 'cursor') {
      await configureCursor();
      return; // The setting change cancels any previous request and refreshes Cursor.
    } else if (tool === 'claude-code') {
      if (workspaceRepository) {
        await workspaceRepository.configureClaude();
      } else {
        await configureClaudeCode(context);
      }
    } else {
      await configureCodex(workspaceRepository ? 'the remote workspace' : 'this computer');
    }
    dashboardStore.clearPreviousUsage(tool);
    await dashboardStore.refresh([tool]);
  } catch {
    void vscode.window.showErrorMessage(
      'AgentMeter could not configure this provider. Check the connection and try again.',
    );
  }
}
