import { createHash } from 'node:crypto';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ClaudeUsageCollector } from '../collectors/claudeUsageCollector';
import { CodexUsageCollector } from '../collectors/codexUsageCollector';
import { CollectorUsageRepository } from '../usage/collectorUsageRepository';
import {
  buildClaudeStatusLineCommand, getClaudeSettingsPath, installClaudeStatusLineBridge,
  mergeClaudeStatusLineSettings, readClaudeSettings, writeClaudeSettings,
} from '../claude/claudeSettings';
import { encodeUsage } from './usageProtocol';
import { parseRemoteRequest } from './remoteWorkerProtocol';
import { ensureClaudeStatusLine } from '../claude/automaticClaudeSetup';

/** Bundled program run on the workspace machine; never reads desktop auth. */
export async function runRemoteRequest(input: unknown, directory: string): Promise<void> {
  const request = parseRemoteRequest(input);
  // The process expires independently if the desktop disconnects mid-request.
  const deadline = setTimeout(() => process.exit(1), 20_000);
  let result: Record<string, unknown>;
  try {
    if (request.operation === 'collect') {
      const repository = new CollectorUsageRepository([
        { tool: 'cursor', collect: async () => ({ tool: 'cursor', state: 'unsupported',
          records: [], message: 'Cursor usage is collected on the desktop.' }) },
        new ClaudeUsageCollector(undefined, undefined, undefined, undefined,
          request.autoConfigureClaude ? () => ensureClaudeStatusLine({ bridgeSource: request.bridgeSource! }) : undefined),
        new CodexUsageCollector(undefined, undefined, request.clientVersion),
      ]);
      result = { usage: encodeUsage(await repository.getUsage(), 'workspace') };
    } else {
      const settingsPath = getClaudeSettingsPath();
      const current = await readClaudeSettings(settingsPath);
      // Only an opaque revision and presence flag leave this machine, never settings.
      const revision = createHash('sha256').update(JSON.stringify({ exists: current.exists,
        settings: current.settings })).digest('hex');
      if (request.operation === 'inspect-claude') {
        result = { hasStatusLine: current.hasStatusLine, revision };
      } else if (revision !== request.expectedRevision ||
                 (current.hasStatusLine && !request.replaceStatusLine)) {
        result = { configured: false };
      } else {
        await mkdir(join(directory, 'dist'), { mode: 0o700 });
        await writeFile(join(directory, 'dist', 'claude-statusline-bridge.js'), request.bridgeSource!,
          { mode: 0o600, flag: 'wx' });
        const bridgePath = await installClaudeStatusLineBridge(directory);
        await writeClaudeSettings(settingsPath, mergeClaudeStatusLineSettings(current.settings,
          buildClaudeStatusLineCommand(bridgePath)), current.hasStatusLine);
        result = { configured: true };
      }
    }
    result = { version: 1, id: request.id, operation: request.operation, ok: true, ...result };
  } catch {
    // Do not serialize provider errors, command output, paths or account information.
    result = { version: 1, id: request.id, operation: request.operation, ok: false };
  }
  try {
    await writeFile(join(directory, 'response.tmp'), JSON.stringify(result), { mode: 0o600, flag: 'wx' });
    await rename(join(directory, 'response.tmp'), join(directory, 'response.json'));
  } finally { clearTimeout(deadline); }
}
