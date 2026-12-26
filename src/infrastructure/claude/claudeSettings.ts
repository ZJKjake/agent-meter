import { createHash, randomUUID } from 'node:crypto';
import {
  chmod,
  copyFile,
  mkdir,
  lstat,
  readFile,
  rename,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export interface ClaudeSettingsReadResult {
  readonly settings: Record<string, unknown>;
  readonly exists: boolean;
  readonly linked: boolean;
  readonly revision: string;
  readonly hasStatusLine: boolean;
}

export interface ClaudeSettingsWriteResult {
  readonly backupPath: string | null;
}

export { getClaudeSettingsPath } from './claudeProfile';

export function getClaudeBridgeInstallPath(
  homeDirectory: string = homedir(),
): string {
  return join(homeDirectory, '.agentmeter', 'claude-statusline-bridge.js');
}

export async function readClaudeSettings(
  settingsPath: string,
): Promise<ClaudeSettingsReadResult> {
  const revision = createHash('sha256').update(settingsPath).update('\0');
  let contents: string;
  try {
    const file = await lstat(settingsPath);
    if (!file.isFile() || file.nlink !== 1) {
      return { settings: {}, exists: true, linked: true, hasStatusLine: false,
        revision: revision.update('linked').digest('hex') };
    }
    contents = await readFile(settingsPath, 'utf8');
    revision.update(String(file.ino)).update('\0').update(contents);
  } catch (error) {
    if (isNodeErrorWithCode(error, 'ENOENT')) {
      return { settings: {}, exists: false, hasStatusLine: false, linked: false,
        revision: revision.update('missing').digest('hex') };
    }
    throw error;
  }

  const value = JSON.parse(contents) as unknown;
  if (!isObject(value)) {
    throw new Error('Claude settings must contain a JSON object.');
  }

  return {
    settings: value,
    linked: false, revision: revision.digest('hex'),
    exists: true,
    hasStatusLine: Object.prototype.hasOwnProperty.call(value, 'statusLine'),
  };
}

export function buildClaudeStatusLineCommand(
  bridgePath: string,
  runtimePath = process.execPath,
  platform: NodeJS.Platform = process.platform,
  args: readonly string[] = [],
): string {
  if (platform === 'win32') {
    // Claude uses Git Bash or PowerShell on Windows, never cmd.exe syntax.
    // An encoded PowerShell entry point works through either shell and keeps
    // paths, spaces and forwarded commands out of the outer shell parser.
    const program = [
      "$ErrorActionPreference='Stop'",
      "$env:ELECTRON_RUN_AS_NODE='1'",
      '$OutputEncoding=New-Object System.Text.UTF8Encoding($false)',
      '[Console]::InputEncoding=$OutputEncoding',
      '[Console]::OutputEncoding=$OutputEncoding',
      '$am_input=[Console]::In.ReadToEnd()',
      `$am_input | & ${quotePowerShell(runtimePath.replace(/\\/g, '/'))} ${quotePowerShell(bridgePath.replace(/\\/g, '/'))} ${args.map(quotePowerShell).join(' ')}`,
      'exit $LASTEXITCODE',
    ].join('; ') + (args.includes('--agentmeter-managed') ? `\n# ${args.join(' ')}` : '');
    return `powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(program, 'utf16le').toString('base64')}`;
  }
  const runtime = quoteForShell(runtimePath, platform);
  const bridge = quoteForShell(bridgePath, platform);
  return `ELECTRON_RUN_AS_NODE=1 ${runtime} ${bridge}${args.length ? ' ' + args.join(' ') : ''}`;
}

export function quotePowerShell(value: string): string { return `'${value.replace(/'/g, "''")}'`; }

export async function installClaudeStatusLineBridge(
  extensionPath: string,
  destinationPath = getClaudeBridgeInstallPath(),
): Promise<string> {
  const sourcePath = join(
    extensionPath,
    'dist',
    'claude-statusline-bridge.js',
  );
  const temporaryPath = `${destinationPath}.${randomUUID()}.tmp`;

  await mkdir(dirname(destinationPath), { recursive: true, mode: 0o700 });

  try {
    await copyFile(sourcePath, temporaryPath);
    await chmod(temporaryPath, 0o700);
    await rename(temporaryPath, destinationPath);
  } finally {
    await unlink(temporaryPath).catch(() => undefined);
  }

  return destinationPath;
}

export function mergeClaudeStatusLineSettings(
  settings: Record<string, unknown>,
  command: string,
): Record<string, unknown> {
  return {
    ...settings,
    statusLine: {
      type: 'command',
      command,
      refreshInterval: 60,
    },
  };
}

export async function writeClaudeSettings(
  settingsPath: string,
  settings: Record<string, unknown>,
  backupExisting: boolean,
  expectedRevision?: string,
): Promise<ClaudeSettingsWriteResult> {
  await mkdir(dirname(settingsPath), { recursive: true, mode: 0o700 });

  const current = await readClaudeSettings(settingsPath);
  if (current.linked || (expectedRevision && current.revision !== expectedRevision)) {
    throw new Error('Claude settings changed or are linked.');
  }

  let backupPath: string | null = null;
  if (backupExisting && current.exists) {
    backupPath = `${settingsPath}.agentmeter-backup-${Date.now()}-${randomUUID()}.json`;
    await writeFile(backupPath, await readFile(settingsPath), { flag: 'wx', mode: 0o600 });
  }

  const temporaryPath = `${settingsPath}.${randomUUID()}.tmp`;
  try {
    await writeFile(
      temporaryPath,
      `${JSON.stringify(settings, null, 2)}\n`,
      { encoding: 'utf8', mode: 0o600 },
    );
    await chmod(temporaryPath, 0o600);
    const latest = await readClaudeSettings(settingsPath);
    if (latest.linked || latest.revision !== current.revision) {
      throw new Error('Claude settings changed while preparing the update.');
    }
    await rename(temporaryPath, settingsPath);
  } finally {
    await unlink(temporaryPath).catch(() => undefined);
  }

  return { backupPath };
}

export function quoteForShell(value: string, platform: NodeJS.Platform): string {
  if (platform === 'win32') {
    return `"${value.replace(/"/g, '\\"')}"`;
  }

  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNodeErrorWithCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === code
  );
}
