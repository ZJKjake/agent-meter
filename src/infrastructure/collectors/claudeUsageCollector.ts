import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';
import {
  ProviderSnapshot,
  UsageCollector,
  UsageRecord,
} from '../../domain/usage';
import {
  ClaudeUsageWindow,
  DEFAULT_CLAUDE_CACHE_STALE_AFTER_MS,
  getClaudeUsageCachePath,
  readClaudeUsageCache,
} from '../claude/claudeUsage';
import { claudeProfileKey } from '../claude/claudeProfile';
import { markHeadline } from './quotaHeadline';

export class ClaudeUsageCollector implements UsageCollector {
  public readonly tool = 'claude-code' as const;

  public constructor(
    private readonly cachePath?: string,
    private readonly staleAfterMs = DEFAULT_CLAUDE_CACHE_STALE_AFTER_MS,
    private readonly now: () => Date = () => new Date(),
    private readonly isInstalled: () => boolean = isClaudeCodeInstalled,
    private readonly prepare?: () => Promise<boolean>,
  ) {}

  public async collect(): Promise<ProviderSnapshot> {
    const profileKey = claudeProfileKey();
    const cachePath = this.cachePath ?? getClaudeUsageCachePath();
    const snapshot = await this.collectProfile(cachePath);
    return { ...snapshot, profileKey };
  }

  private async collectProfile(cachePath: string): Promise<ProviderSnapshot> {
    const prepared = this.prepare && this.isInstalled()
      ? await this.prepare().catch(() => false) : false;
    const result = await readClaudeUsageCache(cachePath);

    if (result.kind === 'missing') {
      return this.unavailableSnapshot(
        prepared
          ? 'AgentMeter is connected. Usage will appear when Claude Code next updates its status line.'
          : this.isInstalled()
            ? 'Run AgentMeter: Configure Claude Code to show usage.'
            : 'Claude Code was not detected on this machine. Usage will connect automatically once it is installed and signed in.',
        prepared ? 'waiting' : 'setup-required',
      );
    }

    if (result.kind === 'invalid') {
      return this.unavailableSnapshot(
        'Claude Code usage cache is invalid. Reconfigure the status line to repair it.',
        'unavailable',
      );
    }

    const cache = result.cache;
    const now = this.now();

    if (cache.state === 'no-rate-limits') {
      const age = now.getTime() - new Date(cache.updatedAt).getTime();
      const isStale = !Number.isFinite(age) || age > this.staleAfterMs;

      return {
        tool: this.tool,
        state: isStale ? 'stale' : 'available',
        records: [],
        message: isStale
          ? 'Claude Code usage cache is stale. Open Claude Code to refresh it.'
          : 'Claude Code did not expose subscription rate limits. API-key users may not have rate-limit data.',
      };
    }

    const reported = cache.windows.map((window): UsageRecord => {
      const resetAt = window.resetAt ? new Date(window.resetAt) : null;

      return {
        id: getRecordId(window.id),
        tool: this.tool,
        used: window.usedPercentage,
        limit: 100,
        unit: 'percent',
        scopeLabel: null,
        periodLabel:
          window.id === 'five-hour' ? '5-hour window' : '7-day window',
        isHeadline: false,
        isStale: resetAt ? now >= resetAt
          : now.getTime() - Date.parse(cache.updatedAt) >= this.staleAfterMs,
        resetAt,
        updatedAt: new Date(cache.updatedAt),
        source: 'local',
      };
    });

    // Keep every current window so a quiet one can take over mid-refresh.
    const isStale = reported.every((record) => record.isStale);
    const records = markHeadline(reported.filter(r => !r.isStale || isStale || r.id !== getRecordId('five-hour')));

    return {
      tool: this.tool,
      state: isStale ? 'stale' : 'available',
      records,
      message: isStale
        ? 'Awaiting an update. Open Claude Code to refresh this reading.'
        : null,
    };
  }

  private unavailableSnapshot(
    message: string,
    state: 'setup-required' | 'waiting' | 'unavailable',
  ): ProviderSnapshot {
    return {
      tool: this.tool,
      state,
      records: [],
      message,
    };
  }
}

function getRecordId(windowId: ClaudeUsageWindow['id']): string {
  return `claude-code:${windowId}`;
}

export function isClaudeCodeInstalled(
  pathValue: string | undefined = process.env.PATH,
  platform: NodeJS.Platform = process.platform,
  homeDirectory: string = homedir(),
  fileExists: (path: string) => boolean = existsSync,
): boolean {
  const executable = platform === 'win32' ? 'claude.exe' : 'claude';
  const pathJoin = platform === 'win32' ? win32.join : posix.join;
  const pathDelimiter = platform === 'win32' ? ';' : ':';
  const pathCandidates = (pathValue ?? '')
    .split(pathDelimiter)
    .filter(Boolean)
    .flatMap((directory) => platform === 'win32'
      ? ['claude.exe', 'claude.cmd'].map((name) => pathJoin(directory, name))
      : [pathJoin(directory, executable)]);
  const nativeCandidates =
    platform === 'darwin'
      ? [
          '/opt/homebrew/bin/claude',
          '/usr/local/bin/claude',
          pathJoin(homeDirectory, '.local', 'bin', 'claude'),
        ]
      : platform === 'linux'
        ? [
            '/usr/local/bin/claude',
            '/usr/bin/claude',
            pathJoin(homeDirectory, '.local', 'bin', 'claude'),
          ]
        : platform === 'win32'
          ? [
              pathJoin(homeDirectory, '.local', 'bin', 'claude.exe'),
              pathJoin(homeDirectory, 'AppData', 'Roaming', 'npm', 'claude.cmd'),
            ]
          : [];

  return [...pathCandidates, ...nativeCandidates].some(fileExists);
}
