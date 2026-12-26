import * as vscode from 'vscode';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { AiToolId, ProviderSnapshot, UsageRepository } from '../../domain/usage';
import { buildRemoteWorkerLaunch, getRemoteProbePath, getRemoteRunPath } from './remoteWorkerLaunch';
import { decodeRemoteResult, RemoteOperation, RemoteRequest, RemoteResult } from './remoteWorkerProtocol';
import { RemoteConnectionRecovery } from './remoteConnectionRecovery';
import { executeWindowsRequest } from './remoteWindowsTransport';

const MAX_RESPONSE_BYTES = 256 * 1024;

/** Uses the editor's existing SSH transport, never a second SSH login. */
export class RemoteUsageRepository implements UsageRepository, vscode.Disposable {
  private readonly running = new Set<() => void>();
  private disposed = false;
  private workerSource: Promise<string> | undefined;
  private readonly recovery: RemoteConnectionRecovery;

  public constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly timeoutMs = 18_000,
  ) { this.recovery = new RemoteConnectionRecovery(context.workspaceState); }

  public async getUsage(tools?: readonly AiToolId[]): Promise<readonly ProviderSnapshot[]> {
    const selected = tools?.filter(tool => tool !== 'cursor');
    if (selected?.length === 0) { return []; }
    const automatic = (!selected || selected.includes('claude-code')) &&
      vscode.workspace.getConfiguration('agentmeter').get('claude.autoConfigure', true);
    const result = await this.request('collect', {
      tools: selected,
      ...(automatic ? {
        autoConfigureClaude: true,
        bridgeSource: await readFile(join(this.context.extensionPath, 'dist', 'claude-statusline-bridge.js'), 'utf8'),
      } : {}),
    });
    if (result.operation !== 'collect') { throw new Error('Unexpected AgentMeter response.'); }
    return result.snapshots.filter(s => !tools || tools.includes(s.tool));
  }

  public async configureClaude(restore = false): Promise<void> {
    const inspection = await this.request('inspect-claude');
    if (inspection.operation !== 'inspect-claude') { throw new Error('Unexpected AgentMeter response.'); }
    if (inspection.linked) {
      void vscode.window.showWarningMessage('Claude settings are linked on the remote host. Manage the status line through your dotfiles or use a regular settings file.');
      return;
    }
    if (restore || inspection.hasStatusLine) {
      const action = restore ? 'Restore status line' : 'Replace status line';
      const choice = await vscode.window.showWarningMessage(restore
        ? 'Restore the previous remote Claude status line and stop automatic setup for this profile?'
        : 'Claude Code on the remote machine already has a status line. Replace it with AgentMeter?', action, 'Cancel');
      if (choice !== action) { return; }
    }
    const result = await this.request('configure-claude', {
      expectedRevision: inspection.revision, replaceStatusLine: inspection.hasStatusLine, restore,
      bridgeSource: restore ? '' : await readFile(join(this.context.extensionPath, 'dist', 'claude-statusline-bridge.js'), 'utf8'),
    });
    if (result.operation !== 'configure-claude' || !result.configured) {
      void vscode.window.showWarningMessage(restore
        ? 'No unchanged AgentMeter status line was found on the remote host. Your settings were preserved.'
        : 'Remote Claude settings changed, are busy, or disallow setup. Review the settings and try again.');
      return;
    }
    void vscode.window.showInformationMessage(restore
      ? 'Remote Claude status line restored. Automatic setup is paused for this profile.'
      : 'Claude Code configured on the remote machine. Usage appears on the next Claude update.');
  }

  public dispose(): void {
    this.disposed = true;
    this.recovery.dispose();
    for (const cancel of [...this.running]) { cancel(); }
  }

  private async request(operation: RemoteOperation, extra: Partial<RemoteRequest> = {}): Promise<RemoteResult> {
    if (this.disposed) { throw new Error('AgentMeter connection closed.'); }
    const controller = new AbortController();
    let cancel: () => void = () => undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cancelled = new Promise<never>((_, reject) => {
      cancel = () => {
        controller.abort();
        reject(new Error('AgentMeter remote request stopped.'));
      };
      timer = setTimeout(cancel, this.timeoutMs);
    });
    this.running.add(cancel);
    try {
      // The deadline includes remote filesystem calls and startup, not just
      // the child process. A disconnected filesystem must not stall the UI.
      return await Promise.race([this.executeRequest(operation, extra, controller.signal), cancelled]);
    } finally {
      clearTimeout(timer);
      this.running.delete(cancel);
      controller.abort();
    }
  }

  private async executeRequest(operation: RemoteOperation, extra: Partial<RemoteRequest>, signal: AbortSignal): Promise<RemoteResult> {
    if (!vscode.workspace.isTrusted) { throw new Error('Remote collection needs a trusted workspace.'); }
    const folder = findRemoteUri();
    if (!folder) { throw new Error('A remote editor connection is required.'); }
    let windows: boolean;
    // Verify the filesystem channel before starting a collector. Its failures
    // are separate from provider errors and can qualify for reconnect recovery.
    try {
      windows = await probeRemotePlatform(folder, signal);
      this.recovery.succeeded();
    } catch (error) {
      if (!signal.aborted) { await this.recovery.failed(error); }
      throw error;
    }
    signal.throwIfAborted();
    const request: RemoteRequest = {
      ...extra, version: 1, id: randomUUID(), operation,
      clientVersion: String(this.context.extension.packageJSON.version),
    };
    this.workerSource ??= readFile(join(this.context.extensionPath, 'dist', 'remote-worker.cjs'), 'utf8')
      .catch((error) => { this.workerSource = undefined; throw error; });
    const source = await this.workerSource;
    signal.throwIfAborted();
    if (windows) { return executeWindowsRequest(folder, request, source, signal); }
    const launch = buildRemoteWorkerLaunch(source, request);
    const directory = folder.with({ path: getRemoteRunPath(request), query: '', fragment: '' });
    const probe = folder.with({ path: getRemoteProbePath(request), query: '', fragment: '' });
    let terminal: vscode.Terminal | undefined;
    let listener: vscode.Disposable | undefined;
    let rejectExit: ((error: Error) => void) | undefined;
    const disposeProcess = () => {
      listener?.dispose();
      listener = undefined;
      terminal?.dispose();
      terminal = undefined;
    };
    const stop = () => {
      disposeProcess();
      rejectExit?.(new Error('AgentMeter remote process stopped.'));
    };
    signal.addEventListener('abort', stop, { once: true });
    try {
      await vscode.workspace.fs.writeFile(probe, Buffer.from(request.id));
      signal.throwIfAborted();
      const exitCode = await new Promise<number | undefined>((resolve, reject) => {
        rejectExit = reject;
        listener = vscode.window.onDidCloseTerminal((closed) => {
          if (closed === terminal) { resolve(closed.exitStatus?.code); }
        });
        // A remote URI with an empty authority selects the LOCAL terminal
        // backend. A string cwd selects the active window's remote backend.
        terminal = vscode.window.createTerminal({ ...launch, cwd: folder.authority ? folder : '/',
          name: 'AgentMeter usage connection', hideFromUser: true, isTransient: true });
      });
      disposeProcess();
      signal.throwIfAborted();
      if (exitCode !== 0) { throw new Error('AgentMeter could not start the remote collector.'); }
      const target = vscode.Uri.joinPath(directory, 'response.json');
      if ((await vscode.workspace.fs.stat(target)).size > MAX_RESPONSE_BYTES) {
        throw new Error('AgentMeter remote response exceeds the size limit.');
      }
      signal.throwIfAborted();
      const data = await vscode.workspace.fs.readFile(target);
      signal.throwIfAborted();
      if (data.byteLength > MAX_RESPONSE_BYTES) { throw new Error('AgentMeter remote response is too large.'); }
      return decodeRemoteResult(JSON.parse(Buffer.from(data).toString('utf8')), request);
    } finally {
      signal.removeEventListener('abort', stop);
      disposeProcess();
      // Only remove the unique directory whose creation this request owns.
      void this.cleanup(directory, request.id);
      void this.cleanupProbe(probe, request.id);
    }
  }

  private async cleanup(directory: vscode.Uri, id: string): Promise<void> {
    try {
      const owner = await vscode.workspace.fs.readFile(vscode.Uri.joinPath(directory, 'owner'));
      if (Buffer.from(owner).toString('utf8') === id) {
        await vscode.workspace.fs.delete(directory, { recursive: true });
      }
    } catch { /* A disconnected remote is cleaned up on its normal temp lifecycle. */ }
  }

  private async cleanupProbe(probe: vscode.Uri, id: string): Promise<void> {
    try {
      if (Buffer.from(await vscode.workspace.fs.readFile(probe)).toString('utf8') === id) {
        await vscode.workspace.fs.delete(probe);
      }
    } catch { /* Normally consumed by the worker before collection starts. */ }
  }
}

async function probeRemotePlatform(folder: vscode.Uri, signal: AbortSignal): Promise<boolean> {
  // env.shell belongs to the UI extension host, which can have a different OS
  // or PowerShell installation from the workspace machine. Probe only the
  // authenticated remote filesystem, including in an empty remote window.
  const drive = folder.path.match(/^\/[a-z]:\//i)?.[0];
  if (drive) {
    await vscode.workspace.fs.stat(folder.with({ path: drive, query: '', fragment: '' }));
    signal.throwIfAborted();
    return true;
  }
  try {
    await vscode.workspace.fs.stat(folder.with({ path: '/bin/sh', query: '', fragment: '' }));
    signal.throwIfAborted();
    return false;
  } catch (error) {
    signal.throwIfAborted();
    const code = (error as { code?: string })?.code;
    if (code !== 'FileNotFound' && code !== 'ENOENT') { throw error; }
  }
  // A missing POSIX shell can identify Windows only once the remote filesystem
  // itself is available. Disconnections and policy errors must not start a
  // different launcher. The Windows ownership handshake still precedes uploads.
  await vscode.workspace.fs.stat(folder.with({ path: '/', query: '', fragment: '' }));
  signal.throwIfAborted();
  return true;
}

function findRemoteUri(): vscode.Uri | undefined {
  const folder = vscode.workspace.workspaceFolders?.find((folder) => folder.uri.scheme === 'vscode-remote');
  if (folder) { return folder.uri; }
  const file = [vscode.workspace.workspaceFile, ...vscode.workspace.textDocuments.map((document) => document.uri)]
    .find((uri) => uri?.scheme === 'vscode-remote');
  if (file) { return file.with({ path: posix.dirname(file.path) }); }
  // Each editor window registers its active connection as the vscode-remote
  // filesystem provider. An empty authority uses that provider directly, so
  // connecting to SSH does not require opening a project just to read usage.
  // Keep the remote scheme: a missing connection must never read desktop files.
  return vscode.env.remoteName ? vscode.Uri.from({ scheme: 'vscode-remote', path: '/' }) : undefined;
}
