import { beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { RemoteRequest } from '../src/infrastructure/hosts/remoteWorkerProtocol';

const fake = vi.hoisted(() => {
  const uri = (path: string, scheme = 'vscode-remote'): any => ({ path, scheme, authority: '',
    with: (change: { path: string }) => uri(change.path, scheme) });
  return { uri, fs: { readFile: vi.fn(), writeFile: vi.fn(), stat: vi.fn(), delete: vi.fn() },
    window: { onDidChangeTerminalShellIntegration: vi.fn(), onDidCloseTerminal: vi.fn(), createTerminal: vi.fn() } };
});
vi.mock('vscode', () => ({ window: fake.window, workspace: { fs: fake.fs }, env: { shell: 'C:\\Desktop only\\PowerShell\\pwsh.exe' },
  Uri: { joinPath: (uri: { path: string; scheme: string }, name: string) => fake.uri(uri.path + '/' + name, uri.scheme) } }));
import { executeWindowsRequest } from '../src/infrastructure/hosts/remoteWindowsTransport';

let integration: (event: any) => void;
let closed: (terminal: any) => void;
let terminal: any;
let listeners: { dispose: ReturnType<typeof vi.fn> }[];
let req: RemoteRequest;
let controller: AbortController;
const settle = async () => { for (let i = 0; i < 20; i++) { await Promise.resolve(); } };
const start = () => executeWindowsRequest(fake.uri('/'), req, 'worker', controller.signal);
const announce = () => integration({ terminal, shellIntegration: { cwd: fake.uri(`/c:/Users/Test Name/Temp/agentmeter-${req.id}`, 'file') } });

beforeEach(() => {
  vi.clearAllMocks();
  req = { version: 1, id: randomUUID(), clientVersion: 'test', operation: 'inspect-claude' };
  controller = new AbortController();
  terminal = { dispose: vi.fn(), exitStatus: { code: 0 } };
  listeners = [];
  fake.window.createTerminal.mockReturnValue(terminal);
  fake.window.onDidChangeTerminalShellIntegration.mockImplementation((callback) => {
    integration = callback; const listener = { dispose: vi.fn() }; listeners.push(listener); return listener;
  });
  fake.window.onDidCloseTerminal.mockImplementation((callback) => {
    closed = callback; const listener = { dispose: vi.fn() }; listeners.push(listener); return listener;
  });
  fake.fs.readFile.mockImplementation(async (uri) => Buffer.from(uri.path.endsWith('/owner') ? req.id :
    JSON.stringify({ ...req, ok: true, hasStatusLine: true, revision: 'a'.repeat(64) })));
  fake.fs.writeFile.mockResolvedValue(undefined);
  fake.fs.stat.mockResolvedValue({ size: 100 });
  fake.fs.delete.mockResolvedValue(undefined);
});

describe('Windows remote filesystem transport', () => {
  it('uses file-scheme terminal metadata only to find a matching remote directory, uploading ready last', async () => {
    const result = start();
    integration({ terminal: {}, shellIntegration: { cwd: fake.uri('/c:/other') } });
    expect(fake.fs.readFile).not.toHaveBeenCalled();
    announce(); await settle();
    expect(fake.fs.readFile.mock.calls[0][0].scheme).toBe('vscode-remote');
    expect(fake.fs.readFile.mock.calls[0][0].path).toMatch(/\/owner$/);
    expect(fake.fs.writeFile.mock.calls.map(([uri]) => uri.path.split('/').at(-1))).toEqual(['worker.cjs', 'request.json', 'ready']);
    expect(fake.fs.writeFile.mock.calls.every(([uri]) => uri.scheme === 'vscode-remote')).toBe(true);
    expect(fake.window.createTerminal.mock.calls[0][0].cwd).toBeUndefined();
    expect(fake.window.createTerminal.mock.calls[0][0].shellPath).toBe('powershell.exe');
    closed(terminal);
    expect(await result).toEqual({ operation: 'inspect-claude', hasStatusLine: true, revision: 'a'.repeat(64) });
    await settle();
    expect(fake.fs.delete).toHaveBeenCalledOnce();
    expect(listeners.every((listener) => listener.dispose.mock.calls.length === 1)).toBe(true);
  });

  it('refuses to upload or delete on a machine without the matching owner', async () => {
    fake.fs.readFile.mockResolvedValue(Buffer.from('other-machine'));
    const result = expect(start()).rejects.toThrow('owner'); announce(); await result; await settle();
    expect(fake.fs.writeFile).not.toHaveBeenCalled();
    expect(fake.fs.delete).not.toHaveBeenCalled();
  });

  it('closes a terminal that never supplies a directory when the deadline aborts', async () => {
    const result = expect(start()).rejects.toThrow('stopped'); controller.abort(); await result;
    expect(terminal.dispose).toHaveBeenCalled();
    expect(fake.fs.writeFile).not.toHaveBeenCalled();
    expect(listeners.every((listener) => listener.dispose.mock.calls.length === 1)).toBe(true);
  });

  it('rejects early termination without waiting for discovery', async () => {
    const result = expect(start()).rejects.toThrow('start'); closed(terminal); await result;
    expect(fake.fs.writeFile).not.toHaveBeenCalled();
  });

  it('never uploads a late request after its owner read was canceled', async () => {
    let finish!: (value: Buffer) => void;
    fake.fs.readFile.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const result = expect(start()).rejects.toThrow(); announce(); await settle();
    controller.abort(); finish(Buffer.from(req.id)); await result;
    expect(fake.fs.writeFile).not.toHaveBeenCalled();
  });

  it('rejects oversized responses before reading their body', async () => {
    const result = expect(start()).rejects.toThrow('size limit'); announce(); await settle();
    fake.fs.stat.mockResolvedValue({ size: 256 * 1024 + 1 }); closed(terminal); await result;
    expect(fake.fs.readFile.mock.calls.every(([uri]) => uri.path.endsWith('/owner'))).toBe(true);
  });
});
