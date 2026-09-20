import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';

const fake = vi.hoisted(() => {
  const uri = (path: string): any => ({ scheme: 'vscode-remote', authority: 'ssh-remote+fixture', path,
    with: (change: { path?: string }) => uri(change.path ?? path) });
  return {
    uri,
    env: { remoteName: 'ssh-remote', shell: '/bin/bash' as string | undefined },
    windowsRequest: vi.fn(),
    workspace: { isTrusted: true, workspaceFolders: [{ uri: uri('/workspace') }], textDocuments: [],
      getConfiguration: () => ({ get: () => true }),
      fs: { stat: vi.fn(), readFile: vi.fn(), writeFile: vi.fn(), delete: vi.fn() } },
    window: { createTerminal: vi.fn(), onDidCloseTerminal: vi.fn() },
    readSource: vi.fn(),
  };
});
vi.mock('vscode', () => ({ workspace: fake.workspace, window: fake.window, env: fake.env,
  Uri: { joinPath: (uri: { path: string }, path: string) => fake.uri(uri.path + '/' + path),
    from: ({ path }: { path: string }) => ({ ...fake.uri(path), authority: '' }) } }));
vi.mock('node:fs/promises', () => ({ readFile: fake.readSource }));
vi.mock('../src/infrastructure/hosts/remoteWindowsTransport', () => ({ executeWindowsRequest: fake.windowsRequest }));

import { RemoteUsageRepository } from '../src/infrastructure/hosts/remoteUsageRepository';
import { encodeUsage } from '../src/infrastructure/hosts/usageProtocol';

const context = { extensionPath: '/extension', extension: { packageJSON: { version: 'test' } } } as vscode.ExtensionContext;
let closed: (terminal: any) => void;
let terminal: { dispose: ReturnType<typeof vi.fn>; exitStatus: { code: number } };
let listener: { dispose: ReturnType<typeof vi.fn> };
let launch: any;
let response: unknown;
const settle = async () => { for (let i = 0; i < 12; i++) { await Promise.resolve(); } };

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  fake.workspace.isTrusted = true;
  fake.env.shell = '/bin/bash';
  fake.windowsRequest.mockResolvedValue({ operation: 'collect', snapshots: [] });
  fake.workspace.workspaceFolders = [{ uri: fake.uri('/workspace') }];
  fake.workspace.fs.stat.mockResolvedValue({ size: 100 });
  fake.workspace.fs.writeFile.mockResolvedValue(undefined);
  fake.workspace.fs.readFile.mockImplementation(async (uri) => {
    if (uri.path.endsWith('.probe')) { throw new Error('Probe consumed'); }
    if (uri.path.endsWith('/owner')) { return Buffer.from(JSON.parse(launch.env.AGENTMETER_WORKER_REQUEST).id); }
    return Buffer.from(JSON.stringify(response));
  });
  fake.workspace.fs.delete.mockResolvedValue(undefined);
  fake.readSource.mockResolvedValue('exports.runRemoteRequest = async () => {};');
  listener = { dispose: vi.fn() };
  terminal = { dispose: vi.fn(), exitStatus: { code: 0 } };
  fake.window.onDidCloseTerminal.mockImplementation((callback) => { closed = callback; return listener; });
  fake.window.createTerminal.mockImplementation((options) => { launch = options; return terminal; });
});
afterEach(() => { vi.useRealTimers(); });

describe('remote request lifetime', () => {
  it('selects Windows transport from a remote drive when the desktop uses a Unix shell', async () => {
    fake.env.shell = '/bin/zsh';
    fake.workspace.workspaceFolders = [{ uri: fake.uri('/d:/workspace') }];
    expect(await new RemoteUsageRepository(context).getUsage()).toEqual([]);
    expect(fake.workspace.fs.stat.mock.calls[0][0].path).toBe('/d:/');
    expect(fake.windowsRequest.mock.calls[0][0].scheme).toBe('vscode-remote');
    expect(fake.window.createTerminal).not.toHaveBeenCalled();
  });

  it('detects Windows in an empty SSH window without assuming a C drive or using the desktop shell', async () => {
    fake.env.shell = '/bin/zsh';
    fake.workspace.workspaceFolders = [];
    fake.workspace.fs.stat.mockRejectedValueOnce(Object.assign(new Error('No POSIX shell'), { code: 'FileNotFound' }));
    expect(await new RemoteUsageRepository(context).getUsage()).toEqual([]);
    expect(fake.workspace.fs.stat.mock.calls.map(([uri]) => uri.path)).toEqual(['/bin/sh', '/']);
    expect(fake.windowsRequest).toHaveBeenCalledOnce();
    expect(fake.window.createTerminal).not.toHaveBeenCalled();
  });

  it.each(['/bin/zsh', 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', undefined])(
    'uses the remote POSIX shell in an empty SSH window regardless of desktop shell %s', async (shell) => {
    fake.env.shell = shell;
    fake.workspace.workspaceFolders = [];
    const repository = new RemoteUsageRepository(context, 100);
    const result = expect(repository.getUsage()).rejects.toThrow('stopped');
    await settle();
    expect(fake.window.createTerminal).toHaveBeenCalledOnce();
    expect(launch.cwd).toBe('/');
    expect(launch.shellPath).toBe('/bin/sh');
    expect(fake.windowsRequest).not.toHaveBeenCalled();
    expect(fake.workspace.fs.writeFile.mock.calls[0][0].scheme).toBe('vscode-remote');
    repository.dispose();
    await result;
  });

  it.each(['Unavailable', 'NoPermissions'])('does not infer Windows or launch a process after a remote %s error', async (code) => {
    fake.workspace.fs.stat.mockRejectedValue(Object.assign(new Error('Remote filesystem refused the request'), { code }));
    await expect(new RemoteUsageRepository(context).getUsage()).rejects.toThrow('refused');
    expect(fake.windowsRequest).not.toHaveBeenCalled();
    expect(fake.window.createTerminal).not.toHaveBeenCalled();
    expect(fake.workspace.fs.stat).toHaveBeenCalledOnce();
  });

  it('bounds a disconnected filesystem and never launches after a late response', async () => {
    let finishStat!: (value: { size: number }) => void;
    fake.workspace.fs.stat.mockImplementationOnce(() => new Promise((resolve) => { finishStat = resolve; }));
    const repository = new RemoteUsageRepository(context, 100);
    const result = expect(repository.getUsage()).rejects.toThrow('stopped');
    await vi.advanceTimersByTimeAsync(100);
    await result;
    finishStat({ size: 0 });
    await settle();
    expect(fake.window.createTerminal).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cancels an active terminal and its listener when the extension closes', async () => {
    const repository = new RemoteUsageRepository(context, 100);
    const result = expect(repository.getUsage()).rejects.toThrow('stopped');
    await settle();
    expect(fake.window.createTerminal).toHaveBeenCalledOnce();
    repository.dispose();
    await result;
    await settle();
    expect(terminal.dispose).toHaveBeenCalled();
    expect(listener.dispose).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    await expect(repository.getUsage()).rejects.toThrow('closed');
  });

  it('keeps the whole-request deadline while reading a completed worker response', async () => {
    const repository = new RemoteUsageRepository(context, 100);
    const result = expect(repository.getUsage()).rejects.toThrow('stopped');
    await settle();
    fake.workspace.fs.readFile.mockImplementation(() => new Promise(() => {}));
    closed(terminal);
    await vi.advanceTimersByTimeAsync(100);
    await result;
    expect(terminal.dispose).toHaveBeenCalled();
    expect(listener.dispose).toHaveBeenCalledOnce();
  });

  it('does not execute a worker in an untrusted workspace', async () => {
    fake.workspace.isTrusted = false;
    await expect(new RemoteUsageRepository(context).getUsage()).rejects.toThrow('trusted');
    expect(fake.workspace.fs.stat).not.toHaveBeenCalled();
    expect(fake.window.createTerminal).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reads only a bounded matching response and removes its own request directory', async () => {
    const pending = new RemoteUsageRepository(context).getUsage();
    await settle();
    response = { ...JSON.parse(launch.env.AGENTMETER_WORKER_REQUEST), ok: true,
      usage: encodeUsage((['cursor', 'claude-code', 'codex'] as const).map((tool) => ({
        tool, state: 'unsupported', records: [], message: null,
      })), 'workspace') };
    expect(launch.hideFromUser).toBe(true);
    expect(launch.isTransient).toBe(true);
    expect(launch.cwd.scheme).toBe('vscode-remote');
    // Another terminal closing must not complete this request.
    closed({ exitStatus: { code: 1 } });
    closed(terminal);
    expect(await pending).toHaveLength(3);
    await settle();
    expect(fake.workspace.fs.delete).toHaveBeenCalledOnce();
    expect(listener.dispose).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects oversized files without reading them or deleting an unowned directory', async () => {
    const result = expect(new RemoteUsageRepository(context).getUsage()).rejects.toThrow('size limit');
    await settle();
    fake.workspace.fs.stat.mockResolvedValue({ size: 256 * 1024 + 1 });
    fake.workspace.fs.readFile.mockResolvedValue(Buffer.from('different-owner'));
    closed(terminal);
    await result;
    await settle();
    expect(fake.workspace.fs.readFile.mock.calls.every(([uri]) => uri.path.endsWith('/owner') || uri.path.endsWith('.probe'))).toBe(true);
    expect(fake.workspace.fs.delete).not.toHaveBeenCalled();
  });
});
