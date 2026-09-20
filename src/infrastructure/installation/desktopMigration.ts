import * as vscode from 'vscode';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDesktopPackage } from './desktopPackage';

/** Handles upgrades that the editor initially keeps on the old SSH host. */
export async function migrateToDesktop(context: vscode.ExtensionContext): Promise<void> {
  // This state is per desktop and release, even when several desktops use the
  // same SSH home. A failed move must not cause an endless editor reload loop.
  const client = createHash('sha256').update(vscode.env.machineId).digest('hex').slice(0, 16);
  const key = `agentmeter.desktopMigration.${client}.${context.extension.packageJSON.version}`;
  const previous = context.globalState.get<number>(key, 0);
  const reloadedKey = `${key}.reloaded`;
  let running: Promise<void> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  const attempt = (): Promise<void> => running ??= (async () => {
    let directory: string | undefined;
    try {
      await context.globalState.update(key, Date.now());
      const archive = await createDesktopPackage(context.extensionPath);
      directory = await mkdtemp(join(tmpdir(), 'agentmeter-install-'));
      const file = join(directory, 'agentmeter.vsix');
      await writeFile(file, archive, { mode: 0o600, flag: 'wx' });
      // URI arguments cross the editor RPC boundary correctly. VSIX installation
      // honors our UI preference and uses the existing connection, not a gallery
      // lookup or a second extension ID. No credentials are copied.
      await vscode.commands.executeCommand('workbench.extensions.installExtension', vscode.Uri.file(file));
      if (!disposed && !context.globalState.get<boolean>(reloadedKey, false)) {
        await context.globalState.update(reloadedKey, true);
        await vscode.commands.executeCommand('workbench.action.reloadWindow');
      }
    } catch {
      if (!disposed) {
        retry = setTimeout(() => { void attempt(); }, 60_000);
        void vscode.window.showInformationMessage('AgentMeter is completing its desktop setup. It will retry automatically.');
      }
    } finally {
      running = undefined;
      if (directory) { await rm(directory, { recursive: true, force: true }).catch(() => undefined); }
    }
  })();
  context.subscriptions.push(
    { dispose: () => { disposed = true; clearTimeout(retry); } },
    vscode.commands.registerCommand('agentmeter.refresh', () => attempt()),
    vscode.commands.registerCommand('agentmeter.focus', () => attempt()),
  );
  if (Date.now() - previous < 60_000) {
    retry = setTimeout(() => { void attempt(); }, 60_000 - (Date.now() - previous));
  } else {
    await attempt();
  }
}
