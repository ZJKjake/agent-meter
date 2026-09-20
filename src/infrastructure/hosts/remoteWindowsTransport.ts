import * as vscode from 'vscode';
import { createHash } from 'node:crypto';
import { buildWindowsWorkerLaunch, getWindowsRunPath } from './remoteWindowsLaunch';
import { decodeRemoteResult, RemoteRequest, RemoteResult } from './remoteWorkerProtocol';

/** A Windows worker using the same authenticated editor connection as POSIX. */
export async function executeWindowsRequest(
  folder: vscode.Uri, request: RemoteRequest, source: string, signal: AbortSignal,
): Promise<RemoteResult> {
  if (Buffer.byteLength(source) > 90 * 1024) { throw new Error('AgentMeter worker exceeds the transport size limit.'); }
  const payload = Buffer.from(JSON.stringify({ request, workerSha256: createHash('sha256').update(source).digest('hex') }));
  if (payload.byteLength > 192 * 1024) { throw new Error('AgentMeter request exceeds the transport size limit.'); }
  signal.throwIfAborted();
  let terminal: vscode.Terminal | undefined;
  let directory: vscode.Uri | undefined;
  let rejectDirectory: (error: Error) => void = () => undefined;
  let rejectExit: (error: Error) => void = () => undefined;
  let resolveDirectory: (value: vscode.Uri) => void = () => undefined;
  let resolveExit: (value: number | undefined) => void = () => undefined;
  const discovered = new Promise<vscode.Uri>((resolve, reject) => { resolveDirectory = resolve; rejectDirectory = reject; });
  const exited = new Promise<number | undefined>((resolve, reject) => { resolveExit = resolve; rejectExit = reject; });
  // A process can close while a remote filesystem operation is pending.
  void discovered.catch(() => undefined);
  void exited.catch(() => undefined);
  const stop = () => {
    terminal?.dispose();
    const error = new Error('AgentMeter remote process stopped.');
    rejectDirectory(error); rejectExit(error);
  };
  const integration = vscode.window.onDidChangeTerminalShellIntegration((event) => {
    if (event.terminal !== terminal || !event.shellIntegration.cwd) { return; }
    try {
      // The API can label a REMOTE cwd as file:. Keep only the validated path
      // and always use our active vscode-remote filesystem, never local fs.
      const path = getWindowsRunPath(event.shellIntegration.cwd.path, request);
      resolveDirectory(folder.with({ path, query: '', fragment: '' }));
    } catch { /* Ignore initial shell metadata until our private directory is announced. */ }
  });
  const closed = vscode.window.onDidCloseTerminal((value) => {
    if (value !== terminal) { return; }
    rejectDirectory(new Error('AgentMeter could not start the remote collector.'));
    resolveExit(value.exitStatus?.code);
  });
  signal.addEventListener('abort', stop, { once: true });
  try {
    // Resolve the standard Windows shell on the remote host. A custom shell
    // path from the desktop need not exist on this machine.
    terminal = vscode.window.createTerminal({ ...buildWindowsWorkerLaunch(request, undefined),
      name: 'AgentMeter usage connection', hideFromUser: true, isTransient: true });
    directory = await discovered;
    signal.throwIfAborted();
    // Verify the terminal and filesystem belong to the same machine before
    // sending executable code or touching any provider configuration.
    const owner = await vscode.workspace.fs.readFile(vscode.Uri.joinPath(directory, 'owner'));
    signal.throwIfAborted();
    if (Buffer.from(owner).toString('utf8') !== request.id) { throw new Error('AgentMeter remote directory owner did not match.'); }
    await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(directory, 'worker.cjs'), Buffer.from(source));
    signal.throwIfAborted();
    await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(directory, 'request.json'), payload);
    signal.throwIfAborted();
    await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(directory, 'ready'), Buffer.from(request.id));
    signal.throwIfAborted();
    if (await exited !== 0) { throw new Error('AgentMeter could not complete the remote collector.'); }
    signal.throwIfAborted();
    const target = vscode.Uri.joinPath(directory, 'response.json');
    if ((await vscode.workspace.fs.stat(target)).size > 256 * 1024) { throw new Error('AgentMeter remote response exceeds the size limit.'); }
    signal.throwIfAborted();
    const response = await vscode.workspace.fs.readFile(target);
    signal.throwIfAborted();
    if (response.byteLength > 256 * 1024) { throw new Error('AgentMeter remote response exceeds the size limit.'); }
    return decodeRemoteResult(JSON.parse(Buffer.from(response).toString('utf8')), request);
  } finally {
    signal.removeEventListener('abort', stop);
    integration.dispose(); closed.dispose(); terminal?.dispose();
    if (directory) { void cleanup(directory, request.id); }
  }
}

async function cleanup(directory: vscode.Uri, id: string): Promise<void> {
  try {
    if (Buffer.from(await vscode.workspace.fs.readFile(vscode.Uri.joinPath(directory, 'owner'))).toString('utf8') === id) {
      await vscode.workspace.fs.delete(directory, { recursive: true });
    }
  } catch { /* A disconnected host retains only an owner-private temporary directory. */ }
}
