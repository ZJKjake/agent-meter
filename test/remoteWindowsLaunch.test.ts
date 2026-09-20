import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { win32 } from 'node:path';
import { buildWindowsWorkerLaunch, getWindowsRunPath } from '../src/infrastructure/hosts/remoteWindowsLaunch';
import { RemoteRequest } from '../src/infrastructure/hosts/remoteWorkerProtocol';

const request = (): RemoteRequest => ({ version: 1, id: randomUUID(), operation: 'collect', clientVersion: 'test' });
afterEach(() => vi.useRealTimers());

describe('Windows SSH startup', () => {
  it('accepts a matching Windows temp path with spaces and Unicode, rejecting other directories', () => {
    const req = request();
    const path = `C:\\Users\\O'Brien 中文\\AppData\\Local\\Temp\\agentmeter-${req.id}`;
    expect(getWindowsRunPath(path, req)).toBe('/' + path.replace(/\\/g, '/'));
    for (const path of ['/', '/tmp/agentmeter-' + req.id, '/c:/temp/../agentmeter-' + req.id,
      '/c:/temp/agentmeter-' + randomUUID(), '/c:/temp\n/agentmeter-' + req.id]) {
      expect(() => getWindowsRunPath(path, req)).toThrow('directory');
    }
  });

  it('keeps launch data below Windows limits and never inserts requests into PowerShell', () => {
    const req = { ...request(), clientVersion: "'; exit 42; #\n$(unsafe)" };
    const launch = buildWindowsWorkerLaunch(req, 'C:\\Program Files\\PowerShell\\7\\pwsh.exe');
    expect(launch.shellPath).toBe('C:\\Program Files\\PowerShell\\7\\pwsh.exe');
    expect(launch.env).toEqual({ AGENTMETER_RUN_ID: req.id });
    expect(launch.shellArgs.join(' ').length).toBeLessThan(30_000);
    const script = Buffer.from(launch.shellArgs.at(-1)!, 'base64').toString('utf16le');
    expect(script).not.toContain(req.clientVersion);
    expect(script).not.toContain('Bypass');
    expect(script.indexOf('SetAccessRuleProtection')).toBeLessThan(script.indexOf('WriteAllText'));
  });
});

function bootstrapFixture() {
  vi.useFakeTimers();
  const req = request();
  const dir = `C:\\Users\\O'Brien 中文\\AppData\\Local\\Temp\\agentmeter-${req.id}`;
  const source = 'synthetic worker source';
  const files = new Map<string, string>([
    [win32.join(dir, 'owner'), req.id],
    [win32.join(dir, 'worker.cjs'), source],
    [win32.join(dir, 'request.json'), JSON.stringify({ request: req,
      workerSha256: createHash('sha256').update(source).digest('hex') })],
  ]);
  const worker = vi.fn().mockResolvedValue(undefined);
  const process = { platform: 'win32', env: { AGENTMETER_RUN_DIRECTORY: dir, AGENTMETER_RUN_ID: req.id },
    exitCode: 0, exit: vi.fn(() => { throw new Error('exited'); }), stdout: { write: vi.fn() } };
  const fs = { existsSync: (p: string) => files.has(p),
    readFileSync: (p: string, encoding?: string) => encoding ? files.get(p)! : Buffer.from(files.get(p)!),
    statSync: (p: string) => ({ size: Buffer.byteLength(files.get(p)!) }) };
  const script = Buffer.from(buildWindowsWorkerLaunch(req, undefined).shellArgs.at(-1)!, 'base64').toString('utf16le');
  const encoded = script.match(/FromBase64String\('([a-zA-Z0-9+/=]+)'\)/)![1];
  const bootstrap = Buffer.from(encoded, 'base64').toString();
  const run = () => runInNewContext(bootstrap, { process, Buffer, setTimeout, clearTimeout, setInterval, clearInterval,
    require: (name: string) => name === 'node:fs' ? fs : name === 'node:path' ? win32 :
      name === 'node:crypto' ? { createHash } : { runRemoteRequest: worker } });
  return { req, dir, files, worker, process, run };
}

describe('Windows bootstrap protocol with simulated Windows APIs', () => {
  it('announces an escaped temp path and waits for a complete matching request before executing', async () => {
    const f = bootstrapFixture(); f.run();
    expect(f.process.stdout.write.mock.calls[0][0]).toContain('C:/Users/O\'Brien\\x20中文/');
    await vi.advanceTimersByTimeAsync(100);
    expect(f.worker).not.toHaveBeenCalled();
    f.files.set(win32.join(f.dir, 'ready'), f.req.id);
    await vi.advanceTimersByTimeAsync(50);
    expect(f.worker).toHaveBeenCalledExactlyOnceWith(f.req, f.dir);
    expect(f.process.env).toEqual({});
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['owner', 'ready', 'worker.cjs'])('does not execute when %s is mismatched', async (name) => {
    const f = bootstrapFixture();
    f.files.set(win32.join(f.dir, 'ready'), f.req.id);
    f.files.set(win32.join(f.dir, name), 'mismatched');
    if (name === 'owner') { expect(f.run).toThrow('exited'); }
    else { f.run(); await vi.advanceTimersByTimeAsync(50); expect(f.process.exitCode).toBe(1); }
    expect(f.worker).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('expires independently when the client disconnects before uploading its request', async () => {
    const f = bootstrapFixture(); f.run();
    await expect(vi.advanceTimersByTimeAsync(20_000)).rejects.toThrow('exited');
    expect(f.process.exit).toHaveBeenCalledWith(1);
    expect(f.worker).not.toHaveBeenCalled();
  });
});
