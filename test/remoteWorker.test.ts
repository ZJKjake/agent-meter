import { afterEach, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, rm, stat, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { buildRemoteWorkerLaunch, getRemoteProbePath, getRemoteRunPath } from '../src/infrastructure/hosts/remoteWorkerLaunch';
import { decodeRemoteResult, parseRemoteRequest, RemoteRequest } from '../src/infrastructure/hosts/remoteWorkerProtocol';
import { encodeUsage } from '../src/infrastructure/hosts/usageProtocol';

const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });
const request = (operation: RemoteRequest['operation'] = 'collect'): RemoteRequest => ({
  id: randomUUID(), version: 1, operation, clientVersion: 'test',
});

describe('worker response isolation', () => {
  it('rejects another request, operation, host or an explicit failure', () => {
    const req = request();
    const snapshots = (['cursor', 'claude-code', 'codex'] as const).map((tool) => ({
      tool, state: 'unsupported' as const, records: [], message: null,
    }));
    const response = { version: 1, id: req.id, operation: req.operation, ok: true,
      usage: encodeUsage(snapshots, 'workspace') };
    expect(decodeRemoteResult(response, req).operation).toBe('collect');
    expect(() => decodeRemoteResult({ ...response, id: randomUUID() }, req)).toThrow();
    expect(() => decodeRemoteResult({ ...response, operation: 'inspect-claude' }, req)).toThrow();
    expect(() => decodeRemoteResult({ ...response, ok: false, error: 'sensitive output' }, req)).toThrow();
    expect(() => decodeRemoteResult({ ...response, usage: encodeUsage(snapshots) }, req)).toThrow();
  });

  it('copies only the revision and presence flag from settings inspection', () => {
    const req = request('inspect-claude');
    const result = decodeRemoteResult({ ...req, ok: true, hasStatusLine: true,
      revision: 'a'.repeat(64), settings: { token: 'must-not-leave-host' } }, req);
    expect(result).toEqual({ operation: 'inspect-claude', hasStatusLine: true, revision: 'a'.repeat(64) });
  });

  it('rejects unsafe request identities and unconfirmed configuration writes', () => {
    expect(() => parseRemoteRequest({ ...request(), id: '../../elsewhere' })).toThrow();
    expect(() => parseRemoteRequest(request('configure-claude'))).toThrow();
    expect(() => parseRemoteRequest({ ...request('configure-claude'), expectedRevision: 'b'.repeat(64),
      replaceStatusLine: false, bridgeSource: 'x'.repeat(128 * 1024 + 1) })).toThrow();
  });
});

describe.skipIf(process.platform === 'win32')('real POSIX worker bootstrap', () => {
  it('passes shell characters as data and writes owner-only files', async () => {
    const req = { ...request(), clientVersion: '$(false);\n\'"` test' };
    const directory = getRemoteRunPath(req);
    directories.push(directory);
    const source = `exports.runRemoteRequest = async (req, dir) => {
      require('node:fs').writeFileSync(dir + '/response.json', JSON.stringify({
        id:req.id, clientVersion:req.clientVersion,
        envCleared:!process.env.AGENTMETER_WORKER_REQUEST && !process.env.AGENTMETER_WORKER_SOURCE
      }), {mode:0o600,flag:'wx'});
    };`;
    const launch = buildRemoteWorkerLaunch(source, req);
    await writeFile(getRemoteProbePath(req), req.id, { mode: 0o600, flag: 'wx' });
    directories.push(getRemoteProbePath(req));
    await promisify(execFile)(launch.shellPath, launch.shellArgs, {
      env: { ...process.env, ...launch.env }, timeout: 5000,
    });
    expect(JSON.parse(await readFile(directory + '/response.json', 'utf8'))).toEqual({
      id: req.id, clientVersion: req.clientVersion, envCleared: true,
    });
    expect((await stat(directory)).mode & 0o777).toBe(0o700);
    expect((await stat(directory + '/worker.cjs')).mode & 0o777).toBe(0o600);
    expect((await stat(directory + '/response.json')).mode & 0o777).toBe(0o600);
    await expect(promisify(execFile)(launch.shellPath, launch.shellArgs, {
      env: { ...process.env, ...launch.env }, timeout: 5000,
    })).rejects.toThrow();
    expect(await readFile(directory + '/owner', 'utf8')).toBe(req.id);
  });

  it('never starts a collector on a machine without the matching remote filesystem probe', async () => {
    const req = request();
    const directory = getRemoteRunPath(req);
    const probe = getRemoteProbePath(req);
    directories.push(directory, probe);
    const launch = buildRemoteWorkerLaunch('throw new Error("must not execute")', req);
    for (const contents of [undefined, 'another-machine']) {
      if (contents) { await writeFile(probe, contents, { flag: 'wx' }); }
      await expect(promisify(execFile)(launch.shellPath, launch.shellArgs, {
        env: { ...process.env, ...launch.env }, timeout: 5000,
      })).rejects.toMatchObject({ code: 75 });
      await expect(stat(directory)).rejects.toMatchObject({ code: 'ENOENT' });
    }
  });
});
