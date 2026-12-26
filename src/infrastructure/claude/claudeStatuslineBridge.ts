import { homedir } from 'node:os';
import { exec } from 'node:child_process';
import { existsSync } from 'node:fs';
import { win32 } from 'node:path';
import {
  createClaudeUsageCache,
  formatClaudeStatusline,
  getClaudeUsageCachePath,
  parseClaudeStatuslineInput,
  writeClaudeUsageCache,
} from './claudeUsage';

export async function runClaudeStatuslineBridge(
  input: string,
  cachePath = getClaudeUsageCachePath(homedir()),
  now = new Date(),
): Promise<string> {
  let value: unknown;
  try {
    value = JSON.parse(input) as unknown;
  } catch {
    return 'AgentMeter Claude | rate limits unavailable';
  }

  const result = parseClaudeStatuslineInput(value, now);
  const cache = createClaudeUsageCache(result, now);

  try {
    await writeClaudeUsageCache(cachePath, cache);
  } catch {
    // A cache write must not blank Claude Code's status line. The collector
    // will continue to use the previous cache, if one exists.
  }

  return formatClaudeStatusline(result, now);
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > 1024 * 1024) { throw new Error('Status line input is too large.'); }
    chunks.push(bytes);
  }

  return Buffer.concat(chunks).toString('utf8');
}

async function main(): Promise<void> {
  const input = await readStdin();
  const output = await runClaudeStatuslineBridge(input);
  const forwarded = process.argv.find((argument) => argument.startsWith('--agentmeter-forward='));
  if (forwarded) {
    try {
      const value = JSON.parse(Buffer.from(forwarded.slice('--agentmeter-forward='.length), 'base64').toString('utf8'));
      if (typeof value.command === 'string' && value.command.length <= 32 * 1024) {
        const original = await forwardClaudeStatusLine(value.command, input);
        process.stdout.write(original);
        return;
      }
    } catch { /* Keep a useful status line when the original command fails. */ }
  }
  process.stdout.write(`${output}\n`);
}

/** Execute only the command already configured by this user, on this machine. */
export function forwardClaudeStatusLine(command: string, input: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const environment = { ...process.env };
    delete environment.ELECTRON_RUN_AS_NODE;
    const child = exec(command, { timeout: 2000, maxBuffer: 64 * 1024, env: environment,
      shell: getClaudeStatusLineShell() }, (error, stdout, stderr) => {
      if (stderr) { process.stderr.write(stderr); }
      if (error && !stdout) { reject(error); } else { resolve(stdout); }
    });
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(input);
  });
}

export function getClaudeStatusLineShell(
  platform: NodeJS.Platform = process.platform,
  environment: NodeJS.ProcessEnv = process.env,
  exists: (path: string) => boolean = existsSync,
): string | undefined {
  if (platform !== 'win32') { return undefined; }
  const candidates = [environment.CLAUDE_CODE_GIT_BASH_PATH,
    ...[environment.ProgramFiles, environment.ProgramW6432, 'C:\\Program Files']
      .filter((path): path is string => Boolean(path)).map((path) => win32.join(path, 'Git', 'bin', 'bash.exe'))];
  return candidates.find((path): path is string => Boolean(path && exists(path))) ?? 'powershell.exe';
}

if (require.main === module) {
  void main().catch(() => { process.stdout.write('AgentMeter Claude | rate limits unavailable\n'); });
}
