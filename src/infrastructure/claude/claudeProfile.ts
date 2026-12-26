import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export function getClaudeSettingsPath(
  homeDirectory = homedir(),
  environment: NodeJS.ProcessEnv = process.env,
): string {
  return join(environment.CLAUDE_CONFIG_DIR || join(homeDirectory, '.claude'), 'settings.json');
}

export function claudeProfileKey(settingsPath = getClaudeSettingsPath()): string {
  return createHash('sha256').update(resolve(settingsPath)).digest('hex');
}

/** The old shared file has no provenance. Wait for a new status line on upgrade. */
export function getClaudeUsageCachePath(
  homeDirectory = homedir(),
  environment: NodeJS.ProcessEnv = process.env,
): string {
  const profile = claudeProfileKey(getClaudeSettingsPath(homeDirectory, environment));
  return join(homeDirectory, '.agentmeter', 'profiles', profile, 'claude-code-usage.json');
}
