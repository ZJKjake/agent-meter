import * as vscode from 'vscode';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getClaudeSettingsPath, readClaudeSettings } from '../../infrastructure/claude/claudeSettings';
import { ensureClaudeStatusLine } from '../../infrastructure/claude/automaticClaudeSetup';

export async function configureClaudeCode(
  context: vscode.ExtensionContext, restore = false,
): Promise<void> {
  try {
    const current = await readClaudeSettings(getClaudeSettingsPath());
    if (current.linked) {
      void vscode.window.showWarningMessage('Claude settings are linked. AgentMeter left them untouched. Manage the status line through your dotfiles or use a regular settings file.');
      return;
    }
    if (restore || current.hasStatusLine) {
      const action = restore ? 'Restore status line' : 'Replace status line';
      const choice = await vscode.window.showWarningMessage(restore
        ? 'Restore the previous Claude status line on this computer and stop automatic setup for this profile?'
        : 'Claude Code already has a status line configured. Replace it with AgentMeter?', action, 'Cancel');
      if (choice !== action) { return; }
    }
    const ok = await ensureClaudeStatusLine({
      restore, expectedRevision: current.revision,
      bridgeSource: restore ? '' : await readFile(join(context.extensionPath, 'dist', 'claude-statusline-bridge.js'), 'utf8'),
    });
    if (!ok) {
      void vscode.window.showWarningMessage(restore
        ? 'No unchanged AgentMeter status line was found for this profile. Your settings were preserved.'
        : 'Claude settings changed, are busy, or disallow setup. Review the settings and try again.');
      return;
    }
    void vscode.window.showInformationMessage(restore
      ? 'Claude status line restored. Automatic setup is paused for this profile.'
      : 'Claude status line configured. Existing settings were backed up. Usage appears on the next Claude update.');
  } catch {
    void vscode.window.showErrorMessage('Could not update Claude Code. Check that the active settings file is writable and contains valid JSON.');
  }
}

export async function configureCursor(): Promise<void> {
  const configuration = vscode.workspace.getConfiguration('agentmeter');
  const key = 'cursor.experimentalPersonalUsage.enabled';
  const isEnabled = configuration.get<boolean>(key, true);

  if (isEnabled) {
    const choice = await vscode.window.showWarningMessage(
      'The experimental/private Cursor adapter is enabled. It reads Cursor\'s local access token read-only and sends it only to api2.cursor.sh over HTTPS. Disable it?',
      { modal: true },
      'Keep enabled',
      'Disable adapter',
    );

    if (choice !== 'Disable adapter') {
      return;
    }

    await configuration.update(key, false, vscode.ConfigurationTarget.Global);
    return;
  }

  const choice = await vscode.window.showWarningMessage(
    'Enable AgentMeter\'s experimental/private Cursor personal-plan adapter? It reads Cursor\'s local access token read-only on each refresh and sends it only to api2.cursor.sh over HTTPS. AgentMeter never stores, logs, or sends the token elsewhere. Cursor does not publish this API, so it can stop working without notice.',
    { modal: true },
    'Enable adapter',
    'Cancel',
  );

  if (choice !== 'Enable adapter') {
    return;
  }

  await configuration.update(key, true, vscode.ConfigurationTarget.Global);
  void vscode.window.showInformationMessage(
    'Experimental Cursor usage enabled. AgentMeter will show — if the private integration becomes unavailable.',
  );
}

export async function configureCodex(location = 'this computer'): Promise<void> {
  void vscode.window.showInformationMessage(
    `AgentMeter reads Codex usage on ${location}. Install the Codex CLI and run "codex login" there, then refresh AgentMeter. No Codex credentials are read or stored by AgentMeter.`,
  );
}
