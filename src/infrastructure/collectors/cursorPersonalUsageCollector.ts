import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { homedir } from 'node:os';
import { delimiter, join, posix, win32 } from 'node:path';
import {
  ProviderSnapshot,
  UsageCollector,
  UsageRecord,
} from '../../domain/usage';
import { markHeadline } from './quotaHeadline';

const CURSOR_USAGE_URL = new URL(
  'https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage',
);
const TOKEN_STORAGE_KEY = 'cursorAuth/accessToken';
const DEFAULT_TIMEOUT_MS = 8_000;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const OTHER_MODELS_POOL = 'Other Models pool';
const CURSOR_MODELS_POOL = 'Cursor Models pool';
const INCLUDED_PLAN_USAGE = 'Included plan usage';
const BILLING_CYCLE_WINDOW = 'Billing cycle';

type CursorTokenReadResult =
  | { readonly kind: 'found'; readonly token: string }
  | { readonly kind: 'missing' }
  | { readonly kind: 'unavailable' };

type CursorUsageRequest = (token: string, signal: AbortSignal) => Promise<unknown>;

export interface CursorPersonalUsageCollectorOptions {
  readonly clientVersion?: string;
  readonly databasePath?: string;
  readonly isEnabled: () => boolean;
  readonly isCursorInstalled?: () => boolean;
  readonly readToken?: () => Promise<CursorTokenReadResult>;
  readonly requestUsage?: CursorUsageRequest;
  readonly now?: () => Date;
}

interface ParsedCursorUsage {
  readonly enabled: boolean;
  readonly records: readonly UsageRecord[];
}

type CursorAdapterErrorKind = 'authentication' | 'network' | 'schema';

class CursorAdapterError extends Error {
  public constructor(public readonly kind: CursorAdapterErrorKind) {
    super(`Cursor adapter error: ${kind}`);
  }
}

/**
 * Automatically discovers the desktop account through Cursor's private integration.
 *
 * The access token is read from Cursor's application database for each
 * refresh, held only in memory, and sent only to Cursor's HTTPS API. Cursor's
 * contract is private and may change, so all parsing is strict and failures
 * return an explicit unavailable state instead of guessed usage.
 */
export class CursorPersonalUsageCollector implements UsageCollector {
  public readonly tool = 'cursor' as const;

  private controller = new AbortController();
  private readonly readToken: () => Promise<CursorTokenReadResult>;
  private readonly requestUsage: CursorUsageRequest;
  private readonly now: () => Date;
  private readonly isCursorInstalled: () => boolean;

  public constructor(
    private readonly options: CursorPersonalUsageCollectorOptions,
  ) {
    this.readToken = options.readToken ?? (() => readCursorAccessToken(options.databasePath));
    this.requestUsage =
      options.requestUsage ??
      ((token, signal) =>
        requestCursorUsage(
          token,
          DEFAULT_TIMEOUT_MS,
          options.clientVersion ?? 'unknown', signal,
        ));
    this.now = options.now ?? (() => new Date());
    this.isCursorInstalled =
      options.isCursorInstalled ??
      (() => existsSync(options.databasePath ?? getCursorStateDatabasePath()));
  }

  public cancel(): void {
    this.controller.abort();
    this.controller = new AbortController();
  }

  public disabledSnapshot(): ProviderSnapshot {
    return this.isCursorInstalled() ? {
      tool: this.tool, state: 'setup-required', records: [],
      message: 'Cursor collection is disabled. Enable it to show personal-plan usage.',
    } : {
      tool: this.tool, state: 'unsupported', records: [],
      message: 'Cursor was not detected. Personal-plan usage is unavailable on this installation.',
    };
  }

  public async collect(): Promise<ProviderSnapshot> {
    const { signal } = this.controller;
    const disabled = () => signal.aborted || !this.options.isEnabled();
    if (disabled()) { return this.disabledSnapshot(); }
    const tokenResult = await this.readToken();
    if (disabled()) { return this.disabledSnapshot(); }
    if (tokenResult.kind === 'missing') {
      return {
        tool: this.tool,
        state: 'authentication-required',
        records: [],
        message: 'Sign in to Cursor, then refresh AgentMeter.',
      };
    }

    if (tokenResult.kind === 'unavailable') {
      return {
        tool: this.tool,
        state: 'unsupported',
        records: [],
        message:
          this.isCursorInstalled()
            ? 'Cursor session data could not be read. Check access to Cursor and SQLite, then try again.'
            : 'No Cursor desktop session was found. Open Cursor on this computer and sign in, then check again.',
      };
    }

    try {
      const payload = await this.requestUsage(tokenResult.token, signal);
      if (disabled()) { return this.disabledSnapshot(); }
      const parsed = parseCursorUsagePayload(payload, this.now());

      if (!parsed) {
        throw new CursorAdapterError('schema');
      }

      if (!parsed.enabled) {
        return {
          tool: this.tool,
          state: 'unsupported',
          records: [],
          message: 'Cursor usage is unavailable for this plan.',
        };
      }

      if (parsed.records.length === 0) {
        throw new CursorAdapterError('schema');
      }

      // Privacy and API limitations are documented in settings and the README.
      return {
        tool: this.tool,
        state: parsed.records.every(record => record.isStale) ? 'stale' : 'available',
        records: parsed.records,
        message: null,
      };
    } catch (error) {
      if (disabled()) { return this.disabledSnapshot(); }
      const kind =
        error instanceof CursorAdapterError ? error.kind : 'network';

      return {
        tool: this.tool,
        state:
          kind === 'authentication'
            ? 'authentication-required'
            : 'unavailable',
        records: [],
        message:
          kind === 'authentication'
            ? 'Cursor rejected the local session. Sign in to Cursor again.'
            : kind === 'schema'
              ? 'Cursor changed its usage format. AgentMeter will retry automatically.'
              : 'Cursor usage could not be reached. AgentMeter will retry automatically.',
      };
    }
  }
}

export function getCursorStateDatabasePath(
  platform: NodeJS.Platform = process.platform,
  homeDirectory: string = homedir(),
  environment: NodeJS.ProcessEnv = process.env,
): string {
  const pathJoin = platform === 'win32' ? win32.join : posix.join;
  if (platform === 'win32') {
    const appData = environment.APPDATA ??
      pathJoin(homeDirectory, 'AppData', 'Roaming');
    return pathJoin(appData, 'Cursor', 'User', 'globalStorage', 'state.vscdb');
  }

  if (platform === 'darwin') {
    return pathJoin(
      homeDirectory,
      'Library',
      'Application Support',
      'Cursor',
      'User',
      'globalStorage',
      'state.vscdb',
    );
  }

  const configDirectory = environment.XDG_CONFIG_HOME ??
    pathJoin(homeDirectory, '.config');
  return pathJoin(
    configDirectory,
    'Cursor',
    'User',
    'globalStorage',
    'state.vscdb',
  );
}

export async function readCursorAccessToken(
  databasePath = getCursorStateDatabasePath(),
): Promise<CursorTokenReadResult> {
  if (!existsSync(databasePath)) {
    return { kind: 'unavailable' };
  }

  const sqliteCommand = resolveSqliteCommand();
  if (sqliteCommand) {
    try {
      const token = await readTokenWithSqliteCli(sqliteCommand, databasePath);
      return token ? { kind: 'found', token } : { kind: 'missing' };
    } catch {
      // Modern extension hosts may still provide node:sqlite as a safe,
      // read-only fallback when the sqlite3 command is unavailable or fails.
    }
  }

  try {
    const token = readTokenWithNodeSqlite(databasePath);
    return token ? { kind: 'found', token } : { kind: 'missing' };
  } catch {
    return { kind: 'unavailable' };
  }
}

export function parseCursorUsagePayload(
  value: unknown,
  updatedAt: Date = new Date(),
): ParsedCursorUsage | null {
  const response = asObject(value);
  if (!response || typeof response.enabled !== 'boolean') {
    return null;
  }

  if (!response.enabled) {
    return { enabled: false, records: [] };
  }

  const planUsage = asObject(response.planUsage);
  if (!planUsage) {
    return null;
  }

  const resetAt = parseEpochDate(response.billingCycleEnd);
  const records: UsageRecord[] = [];
  const apiPercentUsed = asPercentage(planUsage.apiPercentUsed);
  const autoPercentUsed = asPercentage(planUsage.autoPercentUsed);
  const totalPercentUsed = asPercentage(planUsage.totalPercentUsed);

  if (apiPercentUsed !== null) {
    records.push(
      percentageRecord(
        'cursor:primary',
        OTHER_MODELS_POOL,
        apiPercentUsed,
        resetAt,
        updatedAt,
      ),
    );
  } else if (totalPercentUsed !== null && autoPercentUsed === null) {
    records.push(
      percentageRecord(
        'cursor:primary',
        INCLUDED_PLAN_USAGE,
        totalPercentUsed,
        resetAt,
        updatedAt,
      ),
    );
  } else if (autoPercentUsed !== null) {
    records.push(
      percentageRecord(
        'cursor:primary',
        CURSOR_MODELS_POOL,
        autoPercentUsed,
        resetAt,
        updatedAt,
      ),
    );
  }

  if (autoPercentUsed !== null && records[0]?.scopeLabel !== CURSOR_MODELS_POOL) {
    records.push(
      percentageRecord(
        'cursor:cursor-models',
        CURSOR_MODELS_POOL,
        autoPercentUsed,
        resetAt,
        updatedAt,
      ),
    );
  }

  // `totalPercentUsed` is Cursor's roll-up across the pools above, not a pool
  // of its own, so it is only used as a headline fallback and never reported
  // as a bar beside the pools it already summarizes.

  return { enabled: true, records: markHeadline(records) };
}

async function requestCursorUsage(
  token: string,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  clientVersion = 'unknown',
  signal?: AbortSignal,
): Promise<unknown> {
  if (
    CURSOR_USAGE_URL.protocol !== 'https:' ||
    CURSOR_USAGE_URL.hostname !== 'api2.cursor.sh'
  ) {
    throw new CursorAdapterError('network');
  }

  const body = '{}';
  let deadline: ReturnType<typeof setTimeout> | undefined;

  return new Promise<unknown>((resolve, reject) => {
    const request = httpsRequest(
      CURSOR_USAGE_URL,
      {
        signal,
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Connect-Protocol-Version': '1',
          'Content-Length': Buffer.byteLength(body),
          'Content-Type': 'application/json',
          'User-Agent': `AgentMeter/${clientVersion}`,
        },
      },
      (response) => {
        const statusCode = response.statusCode ?? 0;
        const chunks: Buffer[] = [];
        let size = 0;
        // IncomingMessage emits its own error after an interrupted response.
        // Handle it separately from ClientRequest to keep the host alive.
        response.once('error', () => reject(new CursorAdapterError('network')));
        response.once('aborted', () => reject(new CursorAdapterError('network')));

        response.on('data', (chunk: Buffer | string) => {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          size += buffer.length;
          if (size > MAX_RESPONSE_BYTES) {
            request.destroy(new CursorAdapterError('schema'));
            return;
          }
          chunks.push(buffer);
        });

        response.once('end', () => {
          if (statusCode === 401 || statusCode === 403) {
            reject(new CursorAdapterError('authentication'));
            return;
          }

          if (statusCode < 200 || statusCode >= 300) {
            reject(new CursorAdapterError('network'));
            return;
          }

          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown);
          } catch {
            reject(new CursorAdapterError('schema'));
          }
        });
      },
    );

    // A socket idle timeout starts after connection and can be extended by a
    // trickling response. Bound DNS, connection and the entire body together.
    deadline = setTimeout(() => {
      const error = new CursorAdapterError('network');
      request.destroy(error);
      reject(error);
    }, timeoutMs);
    request.once('error', (error) => {
      reject(
        error instanceof CursorAdapterError
          ? error
          : new CursorAdapterError('network'),
      );
    });
    request.end(body);
  }).finally(() => clearTimeout(deadline));
}

function resolveSqliteCommand(
  pathValue: string | undefined = process.env.PATH,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const executable = platform === 'win32' ? 'sqlite3.exe' : 'sqlite3';
  const pathDelimiter = platform === 'win32' ? ';' : delimiter;
  const pathCandidates = (pathValue ?? '')
    .split(pathDelimiter)
    .filter(Boolean)
    .map((directory) => join(directory, executable));
  const nativeCandidates =
    platform === 'darwin'
      ? ['/usr/bin/sqlite3', '/opt/homebrew/bin/sqlite3']
      : platform === 'linux'
        ? ['/usr/bin/sqlite3', '/usr/local/bin/sqlite3']
        : [];

  return [...pathCandidates, ...nativeCandidates].find(existsSync) ?? null;
}

function readTokenWithSqliteCli(
  sqliteCommand: string,
  databasePath: string,
): Promise<string | null> {
  return new Promise((resolve, reject) => {
    execFile(
      sqliteCommand,
      [
        '-readonly',
        databasePath,
        `SELECT value FROM ItemTable WHERE key = '${TOKEN_STORAGE_KEY}' LIMIT 1;`,
      ],
      {
        encoding: 'utf8',
        maxBuffer: 64 * 1024,
        timeout: 4_000,
      },
      (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }

        resolve(normalizeToken(stdout));
      },
    );
  });
}

function readTokenWithNodeSqlite(databasePath: string): string | null {
  type Database = {
    close(): void;
    prepare(sql: string): { get(): unknown };
  };
  type NodeSqlite = {
    DatabaseSync: new (
      location: string,
      options: { readonly readOnly: boolean },
    ) => Database;
  };

  // node:sqlite exists in modern Cursor/VS Code extension hosts. The require
  // is intentionally guarded so older hosts fall back without activation
  // failure.
  const sqlite = require('node:sqlite') as NodeSqlite;
  const database = new sqlite.DatabaseSync(databasePath, { readOnly: true });

  try {
    const row = database
      .prepare(
        `SELECT value FROM ItemTable WHERE key = '${TOKEN_STORAGE_KEY}' LIMIT 1`,
      )
      .get();
    const value = asObject(row)?.value;
    return typeof value === 'string' ? normalizeToken(value) : null;
  } finally {
    database.close();
  }
}

function normalizeToken(value: string): string | null {
  const token = value.trim();
  return token && token !== 'null' ? token : null;
}

function percentageRecord(
  id: string,
  scopeLabel: string,
  used: number,
  resetAt: Date | null,
  updatedAt: Date,
): UsageRecord {
  return {
    id,
    tool: 'cursor',
    used,
    limit: 100,
    unit: 'percent',
    scopeLabel,
    periodLabel: BILLING_CYCLE_WINDOW,
    isHeadline: false,
    isStale: resetAt !== null && resetAt <= updatedAt,
    resetAt,
    updatedAt,
    source: 'experimental-local',
  };
}

function parseEpochDate(value: unknown): Date | null {
  const numeric =
    typeof value === 'string' && value.trim()
      ? Number(value)
      : typeof value === 'number'
        ? value
        : Number.NaN;
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return null;
  }

  const milliseconds = numeric < 1_000_000_000_000 ? numeric * 1_000 : numeric;
  const date = new Date(milliseconds);
  return Number.isFinite(date.getTime()) ? date : null;
}

function asPercentage(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return null;
  }

  return Math.min(100, value);
}

function asObject(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : null;
}

/** Cursor stores authentication at application scope, shared across editor profiles. */
export function getCursorStateDatabasePathFromStorage(
  extensionStoragePath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const paths = platform === 'win32' ? win32 : posix;
  const storageDirectory = paths.dirname(extensionStoragePath);
  const profilesDirectory = paths.dirname(paths.dirname(storageDirectory));
  const applicationStorage = paths.basename(profilesDirectory) === 'profiles'
    ? paths.join(paths.dirname(profilesDirectory), 'globalStorage')
    : storageDirectory;
  return paths.join(applicationStorage, 'state.vscdb');
}
