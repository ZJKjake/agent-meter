import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';

const fake = vi.hoisted(() => ({ remoteName: 'ssh-remote', trusted: true, enabled: true,
  command: vi.fn(), message: vi.fn() }));
vi.mock('vscode', () => ({ env: { get remoteName() { return fake.remoteName; } },
  workspace: { get isTrusted() { return fake.trusted; }, getConfiguration: () => ({ get: () => fake.enabled }) },
  window: { showInformationMessage: fake.message }, commands: { executeCommand: fake.command } }));
import { RemoteConnectionRecovery } from '../src/infrastructure/hosts/remoteConnectionRecovery';

const canceled = { name: 'Canceled (FileSystemError)', message: 'Canceled', code: 'Unknown' };
let now: number;
let values: Map<string, unknown>;
let state: vscode.Memento;
beforeEach(() => {
  vi.clearAllMocks(); fake.remoteName = 'ssh-remote'; fake.trusted = true; fake.enabled = true;
  fake.command.mockResolvedValue(undefined); fake.message.mockResolvedValue(undefined);
  now = 1_800_000_000_000; values = new Map();
  state = { get: (key: string, fallback: unknown) => values.get(key) ?? fallback,
    update: async (key: string, value: unknown) => { values.set(key, value); }, keys: () => [...values.keys()] } as vscode.Memento;
});

describe('remote editor recovery', () => {
  it('reloads once after a known connection stays canceled across scheduled retries', async () => {
    const recovery = new RemoteConnectionRecovery(state, () => now);
    recovery.succeeded();
    await recovery.failed(canceled);
    expect(fake.command).not.toHaveBeenCalled();
    now += 30_000;
    await recovery.failed(canceled);
    await recovery.failed(canceled);
    expect(fake.command).toHaveBeenCalledExactlyOnceWith('workbench.action.reloadWindow');
    expect(values.size).toBe(1);
    const restarted = new RemoteConnectionRecovery(state, () => now);
    restarted.succeeded();
    await restarted.failed(canceled); now += 30_000; await restarted.failed(canceled);
    expect(fake.command).toHaveBeenCalledOnce();
  });

  it('does not reload for an initial failure, provider error, ordinary cancellation, or recovered connection', async () => {
    const recovery = new RemoteConnectionRecovery(state, () => now);
    await recovery.failed(canceled); now += 30_000; await recovery.failed(canceled);
    recovery.succeeded();
    for (const error of [new Error('Canceled'), new Error('Authentication required'), new Error('Timed out')]) {
      await recovery.failed(error); now += 30_000; await recovery.failed(error);
    }
    await recovery.failed(canceled); now += 30_000;
    await recovery.failed(new Error('Connection recovering'));
    await recovery.failed(canceled);
    expect(fake.command).not.toHaveBeenCalled();
    now += 30_000; recovery.succeeded(); await recovery.failed(canceled);
    expect(fake.command).not.toHaveBeenCalled();
  });

  it('honors opt-out, workspace trust, and disposal', async () => {
    for (const disable of [() => { fake.enabled = false; }, () => { fake.trusted = false; },
      () => { fake.remoteName = ''; }, (r: RemoteConnectionRecovery) => r.dispose()]) {
      fake.enabled = true; fake.trusted = true; fake.remoteName = 'ssh-remote';
      const recovery = new RemoteConnectionRecovery(state, () => now); recovery.succeeded(); disable(recovery);
      await recovery.failed(canceled); now += 30_000; await recovery.failed(canceled);
    }
    expect(fake.command).not.toHaveBeenCalled();
  });
});
