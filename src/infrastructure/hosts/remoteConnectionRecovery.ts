import * as vscode from 'vscode';

const RELOAD_KEY = 'agentmeter.remoteRecovery.lastReloadAt';
const RELOAD_COOLDOWN_MS = 10 * 60_000;

/** Recover an editor RPC session that remains canceled after a server restart. */
export class RemoteConnectionRecovery {
  private connected = false;
  private firstCancellation: number | undefined;
  private cancellationCount = 0;
  private reloading = false;
  private disposed = false;

  public constructor(
    private readonly state: vscode.Memento,
    private readonly now: () => number = Date.now,
  ) {}

  public succeeded(): void {
    this.connected = true;
    this.firstCancellation = undefined;
    this.cancellationCount = 0;
  }

  public async failed(error: unknown): Promise<void> {
    // Timeouts, provider sign-outs, permission errors and an initial connection
    // failure must not reload the editor. Only its canceled filesystem channel
    // qualifies, after a previously working connection and repeated retries.
    if (this.disposed || this.reloading || !this.connected || !isCanceledChannel(error) ||
        !vscode.env.remoteName || !vscode.workspace.isTrusted ||
        !vscode.workspace.getConfiguration('agentmeter').get('remote.autoReconnect', true)) {
      this.firstCancellation = undefined;
      this.cancellationCount = 0;
      return;
    }
    const now = this.now();
    this.firstCancellation ??= now;
    this.cancellationCount++;
    if (this.cancellationCount < 2 || now - this.firstCancellation < 25_000 ||
        now - this.state.get<number>(RELOAD_KEY, 0) < RELOAD_COOLDOWN_MS) { return; }
    this.reloading = true;
    try {
      // Persist before reloading so another disconnected activation cannot loop.
      await this.state.update(RELOAD_KEY, now);
      if (!this.disposed) {
        void vscode.window.showInformationMessage('Reconnecting the workspace after the remote connection stopped.');
        // The editor's normal reload preserves dirty working copies. This is
        // reserved for a canceled remote channel, not ordinary provider errors.
        await vscode.commands.executeCommand('workbench.action.reloadWindow');
      }
    } catch { /* The editor may close its command channel during the reload. */ }
  }

  public dispose(): void { this.disposed = true; }
}

function isCanceledChannel(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'name' in error && 'message' in error &&
    error.name === 'Canceled (FileSystemError)' && error.message === 'Canceled';
}
