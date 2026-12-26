import { mkdir, readFile, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { claudeProfileKey, getClaudeUsageCachePath } from './claudeProfile';
import {
  buildClaudeStatusLineCommand, getClaudeBridgeInstallPath, getClaudeSettingsPath,
  quoteForShell, quotePowerShell, readClaudeSettings, writeClaudeSettings,
} from './claudeSettings';

const MANAGED = '--agentmeter-managed';
const FORWARD = '--agentmeter-forward=';

export interface AutomaticClaudeSetupOptions {
  readonly bridgeSource: string;
  readonly settingsPath?: string;
  readonly bridgePath?: string;
  readonly runtimePath?: string;
  readonly platform?: NodeJS.Platform;
  /** Set only after reviewing the current settings in an explicit setup action. */
  readonly expectedRevision?: string;
  readonly restore?: boolean;
}

/** Keep the user's existing status line and its options while collecting usage. */
export function managedClaudeCommand(
  previous: unknown, bridgePath: string, runtimePath = process.execPath,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  let original: string | undefined;
  if (previous !== undefined) {
    if (!previous || typeof previous !== 'object' || Array.isArray(previous)) { return undefined; }
    const status = previous as Record<string, unknown>;
    if (status.type !== 'command' || typeof status.command !== 'string' || !status.command.trim()) { return undefined; }
    let existing = status.command;
    let metadata = existing;
    if (platform === 'win32') {
      const encoded = /^powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand ([A-Za-z0-9+/]+=*)$/.exec(existing);
      if (encoded) {
        existing = Buffer.from(encoded[1], 'base64').toString('utf16le');
        metadata = existing.split('\n# ').pop()!;
      }
    }
    const referencesBridge = existing.includes(quoteForShell(bridgePath, platform)) ||
      (platform === 'win32' && existing.includes(quotePowerShell(bridgePath.replace(/\\/g, '/'))));
    if (referencesBridge && existing.includes(MANAGED)) {
      const match = / --agentmeter-forward=([A-Za-z0-9+/]+=*)$/.exec(metadata);
      if (match) {
        try {
          const value = JSON.parse(Buffer.from(match[1], 'base64').toString('utf8'));
          if (typeof value.command !== 'string') { return undefined; }
          original = value.command;
        } catch { return undefined; }
      } else if (!(metadata === MANAGED || metadata.endsWith(` ${MANAGED}`))) { return undefined; }
      // Only rewrite the exact command we generated. A user may have added
      // shell actions around it; parsing our metadata must not discard them.
      if (!isManagedBridgeCommand(status.command, bridgePath, platform, original)) { return undefined; }
    } else if (referencesBridge && !existing.includes('--agentmeter-')) {
      // Existing AgentMeter 0.1.x bridge: update its editor runtime path.
      if (!isLegacyBridgeCommand(status.command, bridgePath, platform)) { original = status.command; }
    } else {
      original = status.command;
    }
  }
  if (original && Buffer.byteLength(original) > (platform === 'win32' ? 4 : 16) * 1024) { return undefined; }
  const args = original ? [MANAGED, `${FORWARD}${Buffer.from(JSON.stringify({ command: original })).toString('base64')}`] : [MANAGED];
  return buildClaudeStatusLineCommand(bridgePath, runtimePath, platform, args);
}

export async function ensureClaudeStatusLine(options: AutomaticClaudeSetupOptions): Promise<boolean> {
  const settingsPath = options.settingsPath ?? getClaudeSettingsPath();
  const bridgePath = options.bridgePath ?? getClaudeBridgeInstallPath();
  const lock = `${bridgePath}.lock`;
  const marker = `${bridgePath}.${claudeProfileKey(settingsPath)}.managed`;
  await mkdir(dirname(bridgePath), { recursive: true, mode: 0o700 });
  try { await mkdir(lock, { mode: 0o700 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      // A terminated worker can leave its empty lock. It has a 20-second
      // process deadline; allow recovery later without removing any contents.
      try {
        if (Date.now() - (await stat(lock)).mtimeMs < 120_000) { return false; }
        await rmdir(lock);
        await mkdir(lock, { mode: 0o700 });
      } catch { return false; }
    } else {
      throw error;
    }
  }
  try {
    const current = await readClaudeSettings(settingsPath);
    const manual = options.expectedRevision !== undefined;
    if (current.linked || (manual && current.revision !== options.expectedRevision)) { return false; }
    const previous = current.settings.statusLine as Record<string, unknown> | undefined;
    const state = await readMarker(marker);
    const unchanged = state && state.fingerprint === fingerprint(previous);
    if (options.restore) {
      if (!manual || !state || !unchanged || state.disabled) { return false; }
      const restored = { ...current.settings };
      if (state.original === undefined) { delete restored.statusLine; }
      else { restored.statusLine = state.original; }
      await writeClaudeSettings(settingsPath, restored, true, current.revision);
      await writeMarker(marker, { disabled: true });
      if (!options.settingsPath) { await rm(getClaudeUsageCachePath(), { force: true }).catch(() => undefined); }
      return true;
    }
    if (current.settings.disableAllHooks === true || current.settings.allowManagedHooksOnly === true) { return false; }
    // A removed or edited command belongs to the user. An explicit action can re-enable setup.
    if (!manual && state && (state.disabled || !unchanged)) { return false; }
    if (!manual && !state && !current.hasStatusLine && !process.env.CLAUDE_CONFIG_DIR) {
      try {
        if (await readFile(bridgePath + '.managed', 'utf8') === 'AgentMeter managed status line v1\n') {
          return false;
        }
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { throw error; } }
    }
    const command = managedClaudeCommand(manual ? undefined : previous, bridgePath, options.runtimePath, options.platform);
    if (!command) { return false; }
    let installed: string | undefined;
    try { installed = await readFile(bridgePath, 'utf8'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { throw error; } }
    if (installed !== options.bridgeSource) {
      const temporary = `${bridgePath}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, options.bridgeSource, { mode: 0o700, flag: 'wx' });
        await rename(temporary, bridgePath);
      } finally { await rm(temporary, { force: true }).catch(() => undefined); }
    }
    const statusLine = previous?.command === command ? previous : {
      ...(manual || !previous ? { type: 'command', refreshInterval: 60 } : previous), command,
    };
    const original = unchanged ? state.original : originalStatus(previous, bridgePath, options.platform);
    if (previous?.command !== command) {
      await writeClaudeSettings(settingsPath, { ...current.settings, statusLine },
        current.exists && (!unchanged || manual), current.revision);
    }
    if (!unchanged || previous?.command !== command) {
      await writeMarker(marker, { fingerprint: fingerprint(statusLine), original });
    }
    return true;
  } finally { await rm(lock, { recursive: true, force: true }); }
}

interface SetupMarker {
  readonly disabled?: boolean;
  readonly fingerprint?: string;
  readonly original?: unknown;
}

function fingerprint(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value) ?? '').digest('hex');
}

async function readMarker(path: string): Promise<SetupMarker | undefined> {
  try {
    const marker = JSON.parse(await readFile(path, 'utf8'));
    if (marker?.disabled !== true && typeof marker?.fingerprint !== 'string') {
      throw new Error('Invalid Claude setup record.');
    }
    return marker;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') { return undefined; }
    throw error;
  }
}

async function writeMarker(path: string, marker: SetupMarker): Promise<void> {
  const temporary = path + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temporary, JSON.stringify(marker), { flag: 'wx', mode: 0o600 });
    await rename(temporary, path);
  } finally { await rm(temporary, { force: true }).catch(() => undefined); }
}

/** Recover the formatter preserved by a pre-0.1.6 managed command on upgrade. */
function originalStatus(previous: Record<string, unknown> | undefined, bridgePath: string,
  platform: NodeJS.Platform = process.platform): unknown {
  if (typeof previous?.command !== 'string') { return previous; }
  const command = previous.command;
  if (isLegacyBridgeCommand(command, bridgePath, platform)) { return undefined; }
  let metadata = command;
  if (platform === 'win32' && command.includes(' -EncodedCommand ')) {
    metadata = Buffer.from(command.split(' ').at(-1)!, 'base64').toString('utf16le').split('\n# ').at(-1)!;
  }
  const match = / --agentmeter-forward=([A-Za-z0-9+/]+=*)$/.exec(metadata);
  try {
    const original = match ? JSON.parse(Buffer.from(match[1], 'base64').toString('utf8')).command : undefined;
    if (isManagedBridgeCommand(command, bridgePath, platform, original)) {
      return original ? { ...previous, command: original } : undefined;
    }
  } catch { /* Preserve the user's exact formatter if the metadata is unfamiliar. */ }
  return previous;
}

function isManagedBridgeCommand(command: string, bridgePath: string, platform: NodeJS.Platform, original?: string): boolean {
  let runtime: string;
  if (platform === 'win32') {
    const encoded = /^powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand ([A-Za-z0-9+/]+=*)$/.exec(command);
    if (!encoded) { return false; }
    const program = Buffer.from(encoded[1], 'base64').toString('utf16le');
    const invocation = /\$am_input \| & ('(?:[^']|'')*') /.exec(program);
    if (!invocation) { return false; }
    runtime = invocation[1].slice(1, -1).replace(/''/g, "'");
  } else {
    const prefix = 'ELECTRON_RUN_AS_NODE=1 ';
    const bridgeAt = command.lastIndexOf(` ${quoteForShell(bridgePath, platform)} ${MANAGED}`);
    if (!command.startsWith(prefix) || bridgeAt <= prefix.length) { return false; }
    const quoted = command.slice(prefix.length, bridgeAt);
    runtime = quoted.slice(1, -1).replaceAll("'\\''", "'");
    if (quoteForShell(runtime, platform) !== quoted) { return false; }
  }
  const args = original ? [MANAGED, `${FORWARD}${Buffer.from(JSON.stringify({ command: original })).toString('base64')}`] : [MANAGED];
  return buildClaudeStatusLineCommand(bridgePath, runtime, platform, args) === command;
}

function isLegacyBridgeCommand(command: string, bridgePath: string, platform: NodeJS.Platform): boolean {
  const prefix = platform === 'win32' ? 'set "ELECTRON_RUN_AS_NODE=1" && ' : 'ELECTRON_RUN_AS_NODE=1 ';
  const suffix = ` ${quoteForShell(bridgePath, platform)}`;
  if (!command.startsWith(prefix) || !command.endsWith(suffix)) { return false; }
  const runtime = command.slice(prefix.length, -suffix.length);
  return platform === 'win32' ? /^"[^"\r\n]+"$/.test(runtime) : /^'[^'\r\n]+'$/.test(runtime);
}
