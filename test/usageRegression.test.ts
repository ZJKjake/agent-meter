import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readdir, readFile, writeFile, rm, lstat, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DashboardStore } from '../src/application/dashboardStore';
import { UsageService } from '../src/application/usageService';
import { UsageInsights } from '../src/application/usageInsights';
import { RefreshScheduler } from '../src/application/refreshScheduler';
import { ProviderSnapshot, UsageCardModel } from '../src/domain/usage';
import { formatStatusBar } from '../src/presentation/statusBar/statusBarFormatter';
import { parseRateLimitRecords } from '../src/infrastructure/collectors/codexUsageCollector';
import {
  parseCursorUsagePayload,
  CursorPersonalUsageCollector,
} from '../src/infrastructure/collectors/cursorPersonalUsageCollector';
import { ClaudeUsageCollector } from '../src/infrastructure/collectors/claudeUsageCollector';
import {
  formatClaudeStatusline,
  writeClaudeUsageCache,
  createClaudeUsageCache,
} from '../src/infrastructure/claude/claudeUsage';
import {
  getClaudeUsageCachePath,
  getClaudeSettingsPath,
} from '../src/infrastructure/claude/claudeProfile';
import { ensureClaudeStatusLine } from '../src/infrastructure/claude/automaticClaudeSetup';
import { readClaudeSettings } from '../src/infrastructure/claude/claudeSettings';
import { HostUsageRepository } from '../src/infrastructure/hosts/hostUsageRepository';
import { encodeUsage } from '../src/infrastructure/hosts/usageProtocol';
import { CollectorUsageRepository } from '../src/infrastructure/usage/collectorUsageRepository';

const folders: string[] = [];
async function folder() {
  const directory = await mkdtemp(join(tmpdir(), 'agentmeter-regression-'));
  folders.push(directory);
  return directory;
}
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await Promise.all(folders.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function codex(used: number, time = Date.now(), reset = Date.now() + 3_600_000): ProviderSnapshot {
  const records = parseRateLimitRecords({
    rateLimits: { primary: { usedPercent: used, resetsAt: reset / 1000, windowDurationMins: 300 } },
  });
  return {
    tool: 'codex',
    state: 'available',
    message: null,
    records: records.map((r) => ({ ...r, updatedAt: new Date(time) })),
  };
}
const asCard = async (snapshot: ProviderSnapshot) =>
  (
    await new UsageService({
      getUsage: async () => [snapshot],
    }).getDashboard()
  ).cards.find((card) => card.tool === snapshot.tool)!;
const controller = (card: UsageCardModel) => formatStatusBar({ cards: [card], generatedAt: '' });

describe('quota accuracy', () => {
  it.each([
    [99, '1%', 'attention'],
    [99.6, '<1%', 'attention'],
    [100, '0%', 'exhausted'],
    [79.9, '20%', 'healthy'],
  ] as const)('separates formatting and severity at %s%% used', async (used, display, status) => {
    const card = await asCard(codex(used));
    expect(card.status).toBe(status);
    expect(controller(card).text).toContain(display);
    expect(
      formatClaudeStatusline({
        state: 'rate-limits',
        windows: [{ id: 'five-hour', usedPercentage: used, resetAt: null }],
      }),
    ).toContain(display);
  });

  it('never counts a roll-up as a pool, and marks ended billing periods', () => {
    const parsed = parseCursorUsagePayload({
      enabled: true,
      billingCycleEnd: 1,
      planUsage: { autoPercentUsed: 4, totalPercentUsed: 100 },
    });
    expect(parsed?.records).toMatchObject([
      { scopeLabel: 'Cursor Models pool', used: 4, isStale: true, isHeadline: false },
    ]);
  });

  it('does not show an expired Claude balance over a quiet live window', async () => {
    const path = join(await folder(), 'cache.json');
    await writeClaudeUsageCache(
      path,
      createClaudeUsageCache({
        state: 'rate-limits',
        windows: [
          { id: 'five-hour', usedPercentage: 10, resetAt: new Date(Date.now() + 60_000).toISOString() },
          { id: 'seven-day', usedPercentage: 100, resetAt: new Date(Date.now() - 10).toISOString() },
        ],
      }),
    );
    const card = await asCard(await new ClaudeUsageCollector(path).collect());
    expect(controller(card)).toMatchObject({
      severity: 'healthy',
      text: expect.stringContaining('Claude Code 90%'),
    });
    expect(card.quotas[1]).toMatchObject({ isHeadline: false, isStale: true, status: 'unknown' });
  });

  it('expires undated Claude readings after 15 minutes', async () => {
    const path = join(await folder(), 'cache.json');
    await writeClaudeUsageCache(
      path,
      createClaudeUsageCache(
        { state: 'rate-limits', windows: [{ id: 'seven-day', usedPercentage: 100, resetAt: null }] },
        new Date(Date.now() - 16 * 60_000),
      ),
    );
    const card = await asCard(await new ClaudeUsageCollector(path).collect());
    expect(card.providerState).toBe('stale');
    expect(controller(card).text).not.toContain('0%');
  });

  it('rolls over without waiting for the next interval, requesting only the affected tool', async () => {
    vi.useFakeTimers();
    const snapshot = codex(100, Date.now(), Date.now() + 5000);
    const read = vi.fn(async () => [snapshot]);
    const store = new DashboardStore(new UsageService({ getUsage: read }));
    store.startClock();
    await store.refresh();
    const current = () => store.getSnapshot()!.cards.find((c) => c.tool === 'codex')!;
    expect(current().status).toBe('exhausted');
    await vi.advanceTimersByTimeAsync(5000);
    expect(current().providerState).toBe('stale');
    expect(read).toHaveBeenCalledTimes(2);
    expect(read.mock.calls[1][0]).toEqual(['codex']);
    store.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('profile isolation and reversible configuration', () => {
  it('keeps two configuration directories, automatic setup and removal independent', async () => {
    const home = await folder();
    const bridgePath = join(home, 'bridge.js');
    const config = (name: string) => {
      vi.stubEnv('CLAUDE_CONFIG_DIR', join(home, name));
      return { settingsPath: getClaudeSettingsPath(home), bridgePath, bridgeSource: '// bridge' };
    };
    const a = config('a');
    expect(await ensureClaudeStatusLine(a)).toBe(true);
    const pathA = getClaudeUsageCachePath(home);
    await writeClaudeUsageCache(
      pathA,
      createClaudeUsageCache({
        state: 'rate-limits',
        windows: [{ id: 'seven-day', usedPercentage: 87, resetAt: null }],
      }),
    );
    const b = config('b');
    const pathB = getClaudeUsageCachePath(home);
    expect(pathB).not.toBe(pathA);
    expect(await ensureClaudeStatusLine(b)).toBe(true);
    expect((await new ClaudeUsageCollector(pathB).collect()).records).toEqual([]);
    await writeFile(b.settingsPath, '{}');
    expect(await ensureClaudeStatusLine(b)).toBe(false);
    expect(await ensureClaudeStatusLine(config('a'))).toBe(true);
    expect(
      (await new ClaudeUsageCollector(getClaudeUsageCachePath(home)).collect()).records[0].used,
    ).toBe(87);
  });

  it.skipIf(process.platform === 'win32')(
    'never replaces a symlink during automatic or manual setup',
    async () => {
      const home = await folder();
      const settingsPath = join(home, 'settings.json');
      const target = join(home, 'dotfiles.json');
      await writeFile(target, '{}');
      await symlink(target, settingsPath);
      const options = { settingsPath, bridgePath: join(home, 'bridge.js'), bridgeSource: '// bridge' };
      expect(await ensureClaudeStatusLine(options)).toBe(false);
      expect(
        await ensureClaudeStatusLine({
          ...options,
          expectedRevision: (await readClaudeSettings(settingsPath)).revision,
        }),
      ).toBe(false);
      expect((await lstat(settingsPath)).isSymbolicLink()).toBe(true);
      expect(await readFile(target, 'utf8')).toBe('{}');
    },
  );

  it('rejects stale confirmations and restores the formatter without reverting later changes', async () => {
    const home = await folder();
    const settingsPath = join(home, 'settings.json');
    const original = { type: 'command', command: 'echo original', padding: 2 };
    const options = { settingsPath, bridgePath: join(home, 'bridge.js'), bridgeSource: '// bridge' };
    await writeFile(settingsPath, JSON.stringify({ theme: 'dark', statusLine: original }));
    const before = await readClaudeSettings(settingsPath);
    await writeFile(settingsPath, JSON.stringify({ ...before.settings, theme: 'light' }));
    expect(await ensureClaudeStatusLine({ ...options, expectedRevision: before.revision })).toBe(false);
    expect(await ensureClaudeStatusLine(options)).toBe(true);
    expect((await readdir(home)).filter((name) => name.includes('backup'))).toHaveLength(1);
    const active = await readClaudeSettings(settingsPath);
    await writeFile(settingsPath, JSON.stringify({ ...active.settings, theme: 'blue' }));
    const revision = (await readClaudeSettings(settingsPath)).revision;
    expect(await ensureClaudeStatusLine({ ...options, restore: true, expectedRevision: revision })).toBe(
      true,
    );
    expect(await ensureClaudeStatusLine(options)).toBe(false);
    expect((await readClaudeSettings(settingsPath)).settings).toEqual({
      theme: 'blue',
      statusLine: original,
    });
  });
});

describe('independent refreshes', () => {
  it('drops a late session read after disabling Cursor and queues the new selection', async () => {
    let enabled = true;
    let finish!: (value: { kind: 'found'; token: string }) => void;
    const read = new Promise<{ kind: 'found'; token: string }>((resolve) => {
      finish = resolve;
    });
    const requestUsage = vi.fn();
    const cursor = new CursorPersonalUsageCollector({
      isEnabled: () => enabled,
      isCursorInstalled: () => true,
      readToken: () => read,
      requestUsage,
    });
    const store = new DashboardStore(new UsageService(new CollectorUsageRepository([cursor])));
    const initial = store.refresh();
    await Promise.resolve();
    enabled = false;
    cursor.cancel();
    store.clearPreviousUsage('cursor');
    const next = store.refresh(['cursor']);
    finish({ kind: 'found', token: 'fixture' });
    await initial;
    expect((await next).cards[0]).toMatchObject({ providerState: 'setup-required', quotas: [] });
    expect(requestUsage).not.toHaveBeenCalled();
  });

  it('shows desktop data before a slow SSH response and runs only one requested remote tool on retry', async () => {
    const desktop: ProviderSnapshot[] = (['cursor', 'codex', 'claude-code'] as const).map((tool) => ({
      tool,
      state: 'authentication-required',
      records: [],
      message: null,
    }));
    let finish!: (snapshots: ProviderSnapshot[]) => void;
    const pending = new Promise<ProviderSnapshot[]>((resolve) => {
      finish = resolve;
    });
    const remote = vi.fn(async (tools) => (tools.includes('codex') ? pending : [desktop[2]]));
    const local = vi.fn(async () => encodeUsage(desktop));
    const store = new DashboardStore(
      new UsageService(new HostUsageRepository(local, { getUsage: remote }, 'SSH')),
    );
    const full = store.refresh();
    await vi.waitFor(() =>
      expect(store.getSnapshot()?.cards.find((c) => c.tool === 'cursor')?.providerState).toBe(
        'authentication-required',
      ),
    );
    expect(store.getSnapshot()?.cards.find((c) => c.tool === 'codex')?.loading).toBe(true);
    finish([codex(42)]);
    await full;
    await store.refresh(['claude-code']);
    expect(local).toHaveBeenCalledTimes(1);
    expect(remote).toHaveBeenLastCalledWith(['claude-code']);
    expect(
      store.getSnapshot()?.cards.find((c) => c.tool === 'codex')?.quotas[0].remainingPercentage,
    ).toBe(58);
  });

  it('keeps healthy provider checks on the five-minute schedule during a long wait', async () => {
    vi.useFakeTimers();
    const full = vi.fn(async () => undefined);
    const waiting = {
      ...(await asCard(codex(30))),
      tool: 'claude-code' as const,
      providerState: 'waiting' as const,
      quotas: [],
    };
    const scheduler = new RefreshScheduler(full, 300_000);
    const retry = vi.fn(async () => {
      scheduler.syncRetries([waiting], retry);
    });
    scheduler.syncRetries([waiting], retry);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(full).toHaveBeenCalledTimes(1);
    expect(retry.mock.calls).toEqual([['claude-code'], ['claude-code'], ['claude-code']]);
    scheduler.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });
});

it('only estimates after three distinct samples and suppresses repeated low-quota alerts', async () => {
  const insights = new UsageInsights();
  const now = Date.now();
  const reset = now + 3_600_000;
  const a = await asCard(codex(72, now - 600_000, reset));
  const b = await asCard(codex(80, now - 300_000, reset));
  const c = await asCard(codex(90, now, reset));
  expect(insights.observe(a, true, 20)).toBeUndefined();
  expect(insights.observe(b, true, 20)).toContain('20% remaining');
  expect(insights.getPace(b)).toBeUndefined();
  expect(insights.observe(c, true, 20)).toBeUndefined();
  expect(insights.getPace(c)).toContain('may run out');
  expect(insights.getPace({ ...c, profileKey: 'other' })).toBeUndefined();
  expect(insights.observe({ ...c, isPreviousReading: true }, true, 20)).toBeUndefined();
});

it('keeps live usage available when the editor cannot save card order', async () => {
  const dashboard = await new UsageService(
    { getUsage: async () => [codex(24)] },
    {
      read: () => ({}),
      write: async () => {
        throw new Error('Settings are read-only');
      },
    },
  ).getDashboard();
  expect(dashboard.cards.find((c) => c.tool === 'codex')?.quotas[0].remainingPercentage).toBe(76);
});

it('never retains Claude readings across profile changes on the same host', async () => {
  const snapshot = {
    ...codex(97),
    tool: 'claude-code' as const,
    profileKey: 'a',
    location: 'workspace' as const,
    locationLabel: 'SSH',
  };
  const read = vi
    .fn()
    .mockResolvedValueOnce([snapshot])
    .mockResolvedValueOnce([{ ...snapshot, profileKey: 'b', state: 'unavailable', records: [] }]);
  const store = new DashboardStore(new UsageService({ getUsage: read }));
  await store.refresh();
  expect((await store.refresh()).cards.find((c) => c.tool === 'claude-code')?.quotas).toEqual([]);
});

it('does not repeat an alert when the most depleted window switches twice', async () => {
  const insights = new UsageInsights();
  const reset = Date.now() + 1_000_000;
  const make = async (a: number, b: number) => {
    const first = codex(a, Date.now(), reset);
    const second = {
      ...codex(b, Date.now(), reset).records[0],
      id: 'codex:secondary',
      periodLabel: '1-week window',
    };
    return asCard({ ...first, records: [first.records[0], second] });
  };
  expect(insights.observe(await make(90, 89), false, 20)).toContain('5-hour window');
  expect(insights.observe(await make(90, 91), false, 20)).toContain('1-week window');
  expect(insights.observe(await make(92, 91), false, 20)).toBeUndefined();
});
