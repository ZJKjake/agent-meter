import { mkdir, readFile, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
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
  const marker = `${bridgePath}.managed`;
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
    if (current.settings.disableAllHooks === true || current.settings.allowManagedHooksOnly === true) { return false; }
    let previouslyManaged = false;
    try { previouslyManaged = (await readFile(marker, 'utf8')) === 'AgentMeter managed status line v1\n'; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { throw error; } }
    // Deleting a previously managed status line is an explicit user choice.
    if (previouslyManaged && !current.hasStatusLine) { return false; }
    const command = managedClaudeCommand(current.settings.statusLine, bridgePath, options.runtimePath, options.platform);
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
    const previous = current.settings.statusLine as Record<string, unknown> | undefined;
    if (previous?.command === command) {
      if (!previouslyManaged) { await writeFile(marker, 'AgentMeter managed status line v1\n', { mode: 0o600 }); }
      return true;
    }
    // Recheck immediately before writing; do not replace a concurrent edit.
    const latest = await readClaudeSettings(settingsPath);
    if (JSON.stringify(latest.settings) !== JSON.stringify(current.settings)) { return false; }
    await writeClaudeSettings(settingsPath, {
      ...current.settings,
      statusLine: { ...(previous ?? { type: 'command', refreshInterval: 60 }), command },
    }, false);
    await writeFile(marker, 'AgentMeter managed status line v1\n', { mode: 0o600 });
    return true;
  } finally { await rm(lock, { recursive: true, force: true }); }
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
