import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const fixture = vi.hoisted(() => ({ directory: '' }));
vi.mock('node:os', async (original) => ({ ...(await original<typeof import('node:os')>()),
  homedir: () => fixture.directory }));
import { runRemoteRequest } from '../src/infrastructure/hosts/remoteWorker';
import type { RemoteRequest } from '../src/infrastructure/hosts/remoteWorkerProtocol';

beforeEach(async () => {
  fixture.directory = await mkdtemp(join(tmpdir(), 'agentmeter-remote-settings-'));
  await mkdir(join(fixture.directory, '.claude'));
});
afterEach(async () => { await rm(fixture.directory, { recursive: true, force: true }); });

async function invoke(operation: RemoteRequest['operation'], extra = {}) {
  const id = randomUUID();
  const directory = join(fixture.directory, id);
  await mkdir(directory);
  await runRemoteRequest({ version: 1, id, operation, clientVersion: 'test', ...extra }, directory);
  return JSON.parse(await readFile(join(directory, 'response.json'), 'utf8'));
}

describe('remote Claude configuration ownership', () => {
  it('returns no settings contents and rejects changes made after inspection', async () => {
    const path = join(fixture.directory, '.claude/settings.json');
    await writeFile(path, JSON.stringify({ env: { TEST_VALUE: 'private-fixture-content' } }));
    const inspection = await invoke('inspect-claude');
    expect(inspection.hasStatusLine).toBe(false);
    expect(inspection.revision).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(inspection)).not.toContain('private-fixture-content');
    const changed = JSON.stringify({ permissions: { allow: ['Read'] } });
    await writeFile(path, changed);
    const response = await invoke('configure-claude', { expectedRevision: inspection.revision,
      replaceStatusLine: false, bridgeSource: '// fixture bridge' });
    expect(response.configured).toBe(false);
    expect(await readFile(path, 'utf8')).toBe(changed);
  });

  it('requires consent to replace a status line and preserves other settings and a backup', async () => {
    const path = join(fixture.directory, '.claude/settings.json');
    const original = { statusLine: { type: 'command', command: 'existing-custom-command' },
      permissions: { allow: ['Read'] } };
    await writeFile(path, JSON.stringify(original));
    const inspection = await invoke('inspect-claude');
    expect(inspection.hasStatusLine).toBe(true);
    const options = { expectedRevision: inspection.revision, bridgeSource: '// fixture bridge' };
    expect((await invoke('configure-claude', { ...options, replaceStatusLine: false })).configured).toBe(false);
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual(original);
    expect((await invoke('configure-claude', { ...options, replaceStatusLine: true })).configured).toBe(true);
    const configured = JSON.parse(await readFile(path, 'utf8'));
    expect(configured.permissions).toEqual(original.permissions);
    const command = process.platform === 'win32'
      ? Buffer.from(configured.statusLine.command.split(' ').at(-1)!, 'base64').toString('utf16le')
      : configured.statusLine.command;
    const bridgePath = join(fixture.directory, '.agentmeter/claude-statusline-bridge.js');
    expect(command).toContain(process.platform === 'win32'
      ? bridgePath.replace(/\\/g, '/').replace(/'/g, "''") : bridgePath);
    const backup = (await readdir(join(fixture.directory, '.claude'))).find((name) => name.includes('agentmeter-backup'))!;
    expect(JSON.parse(await readFile(join(fixture.directory, '.claude', backup), 'utf8'))).toEqual(original);
    expect(await readFile(join(fixture.directory, '.agentmeter/claude-statusline-bridge.js'), 'utf8')).toBe(options.bridgeSource);
    await writeFile(path, JSON.stringify({ ...configured, theme: 'user-change' }));
    const fresh = await invoke('inspect-claude');
    const restore = await invoke('configure-claude', { expectedRevision: fresh.revision,
      replaceStatusLine: true, restore: true, bridgeSource: '' });
    expect(restore.configured).toBe(true);
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({ ...original, theme: 'user-change' });
  });
});
