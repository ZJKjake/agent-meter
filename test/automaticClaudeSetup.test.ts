import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureClaudeStatusLine, managedClaudeCommand } from '../src/infrastructure/claude/automaticClaudeSetup';
import { forwardClaudeStatusLine, runClaudeStatuslineBridge } from '../src/infrastructure/claude/claudeStatuslineBridge';
import { quoteForShell } from '../src/infrastructure/claude/claudeSettings';

const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map((p) => rm(p, { recursive: true, force: true }))); });
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'agentmeter-auto-claude-'));
  directories.push(directory);
  return { directory, bridgePath: join(directory, 'bridge.js'), settingsPath: join(directory, 'settings.json'), bridgeSource: '// shipped bridge' };
}

describe('automatic Claude integration', () => {
  it('preserves the original command, arguments and unrelated settings across repeated upgrades', async () => {
    const options = { ...await fixture(), platform: 'linux' as const };
    const original = { type: 'command', command: "printf 'my custom status'", padding: 2, refreshInterval: 30 };
    await writeFile(options.settingsPath, JSON.stringify({ theme: 'dark', statusLine: original, permissions: { allow: ['Read'] } }));
    expect(await ensureClaudeStatusLine({ ...options, runtimePath: '/old editor/node' })).toBe(true);
    const first = JSON.parse(await readFile(options.settingsPath, 'utf8'));
    expect(first.statusLine.padding).toBe(2);
    expect(first.statusLine.refreshInterval).toBe(30);
    expect(first.permissions).toEqual({ allow: ['Read'] });
    const forward = first.statusLine.command.split('--agentmeter-forward=')[1];
    expect(JSON.parse(Buffer.from(forward, 'base64').toString())).toEqual({ command: original.command });
    const before = (await stat(options.settingsPath)).mtimeMs;
    await ensureClaudeStatusLine({ ...options, runtimePath: '/old editor/node' });
    expect((await stat(options.settingsPath)).mtimeMs).toBe(before);
    await ensureClaudeStatusLine({ ...options, runtimePath: '/new editor/node', bridgeSource: '// updated bridge' });
    const updated = JSON.parse(await readFile(options.settingsPath, 'utf8'));
    expect(updated.statusLine.command).toContain('/new editor/node');
    expect(updated.statusLine.command.split('--agentmeter-forward=')[1]).toBe(forward);
    expect(await readFile(options.bridgePath, 'utf8')).toBe('// updated bridge');
  });

  it('remains idempotent when a home directory contains apostrophes', () => {
    const path = "/Users/O'Brien/.agentmeter/bridge.js";
    const first = managedClaudeCommand(undefined, path, '/node', 'darwin');
    expect(managedClaudeCommand({ type: 'command', command: first }, path, '/node', 'darwin')).toBe(first);
  });

  it('preserves additional shell actions around an old bridge command', () => {
    const original = "ELECTRON_RUN_AS_NODE=1 '/node' '/bridge.js' && printf 'custom footer'";
    const command = managedClaudeCommand({ type: 'command', command: original }, '/bridge.js', '/node', 'linux')!;
    const forwarded = command.split('--agentmeter-forward=')[1];
    expect(JSON.parse(Buffer.from(forwarded, 'base64').toString())).toEqual({ command: original });
  });

  it.each(['linux', 'win32'] as const)('leaves a user-edited managed command intact on %s', async (platform) => {
    const options = { ...await fixture(), platform };
    await writeFile(options.settingsPath, JSON.stringify({ statusLine: { type: 'command', command: 'echo original' } }));
    expect(await ensureClaudeStatusLine(options)).toBe(true);
    const settings = JSON.parse(await readFile(options.settingsPath, 'utf8'));
    if (platform === 'win32') {
      const command = settings.statusLine.command as string;
      const program = Buffer.from(command.split(' ').at(-1)!, 'base64').toString('utf16le');
      settings.statusLine.command = command.replace(/[^ ]+$/, Buffer.from("Write-Output 'custom prefix'; " + program, 'utf16le').toString('base64'));
    } else {
      settings.statusLine.command = "printf 'custom prefix'; " + settings.statusLine.command;
    }
    const edited = JSON.stringify(settings);
    await writeFile(options.settingsPath, edited);
    expect(await ensureClaudeStatusLine({ ...options, runtimePath: '/new/runtime', bridgeSource: '// newer bridge' })).toBe(false);
    expect(await readFile(options.settingsPath, 'utf8')).toBe(edited);
    expect(await readFile(options.bridgePath, 'utf8')).toBe(options.bridgeSource);
  });

  it.each(['darwin', 'win32'] as const)('updates its own command with quoted runtime paths on %s', (platform) => {
    const bridge = platform === 'win32' ? "C:\\Users\\O'Brien\\bridge.js" : "/Users/O'Brien/bridge.js";
    const runtime = platform === 'win32' ? "C:\\Users\\O'Brien\\node.exe" : "/Users/O'Brien/node";
    const first = managedClaudeCommand(undefined, bridge, runtime, platform)!;
    const updated = managedClaudeCommand({ type: 'command', command: first }, bridge, runtime + '-new', platform);
    expect(updated).toBe(managedClaudeCommand(undefined, bridge, runtime + '-new', platform));
  });

  it('preserves an existing Windows formatter through encoded commands and runtime upgrades', () => {
    const path = "C:\\Users\\O'Brien\\.agentmeter\\bridge.js";
    const first = managedClaudeCommand({ type: 'command', command: 'bash ~/my-status.sh' }, path, 'C:\\old\\node.exe', 'win32')!;
    expect(managedClaudeCommand({ type: 'command', command: first }, path, 'C:\\old\\node.exe', 'win32')).toBe(first);
    const updated = managedClaudeCommand({ type: 'command', command: first }, path, 'C:\\new\\node.exe', 'win32')!;
    const program = Buffer.from(updated.split(' ').at(-1)!, 'base64').toString('utf16le');
    expect(program).toContain('C:/new/node.exe');
    const original = program.split('\n# ')[1].split('--agentmeter-forward=')[1];
    expect(JSON.parse(Buffer.from(original, 'base64').toString())).toEqual({ command: 'bash ~/my-status.sh' });
  });

  it('respects policy restrictions and removal of a previously managed status line', async () => {
    const options = await fixture();
    for (const policy of ['disableAllHooks', 'allowManagedHooksOnly']) {
      await writeFile(options.settingsPath, JSON.stringify({ [policy]: true }));
      expect(await ensureClaudeStatusLine(options)).toBe(false);
      await expect(stat(options.bridgePath)).rejects.toMatchObject({ code: 'ENOENT' });
    }
    await writeFile(options.settingsPath, '{}');
    expect(await ensureClaudeStatusLine(options)).toBe(true);
    await writeFile(options.settingsPath, '{}');
    expect(await ensureClaudeStatusLine(options)).toBe(false);
    expect(await readFile(options.settingsPath, 'utf8')).toBe('{}');
  });

  it('does not replace malformed or explicitly disabled status lines or invalid settings', async () => {
    const options = await fixture();
    for (const statusLine of [false, null, { type: 'command', command: '' }, { type: 'unknown' }]) {
      const original = JSON.stringify({ statusLine, theme: 'light' });
      await writeFile(options.settingsPath, original);
      expect(await ensureClaudeStatusLine(options)).toBe(false);
      expect(await readFile(options.settingsPath, 'utf8')).toBe(original);
    }
    await writeFile(options.settingsPath, '{invalid');
    await expect(ensureClaudeStatusLine(options)).rejects.toThrow();
    expect(await readFile(options.settingsPath, 'utf8')).toBe('{invalid');
  });

  it('waits for another setup and recovers an empty lock left by a terminated worker', async () => {
    const options = await fixture();
    await mkdir(options.bridgePath + '.lock');
    expect(await ensureClaudeStatusLine(options)).toBe(false);
    const old = new Date(Date.now() - 180_000);
    await utimes(options.bridgePath + '.lock', old, old);
    expect(await ensureClaudeStatusLine(options)).toBe(true);
    await expect(stat(options.bridgePath + '.lock')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('forwards the original status-line input and output while caching only normalized usage', async () => {
    const options = await fixture();
    const script = join(options.directory, 'original.cjs');
    await writeFile(script, "let input=''; process.stdin.on('data',d=>input+=d); process.stdin.on('end',()=>process.stdout.write('CUSTOM '+JSON.parse(input).model.display_name));");
    const input = JSON.stringify({ model: { display_name: 'fixture-model' }, transcript_path: '/private/fixture',
      token: 'private-fixture', rate_limits: { seven_day: { used_percentage: 21, resets_at: 1900000000 } } });
    const cache = join(options.directory, 'usage.json');
    await runClaudeStatuslineBridge(input, cache);
    const command = `${quoteForShell(process.execPath, process.platform)} ${quoteForShell(script, process.platform)}`;
    expect(await forwardClaudeStatusLine(command, input)).toBe('CUSTOM fixture-model');
    const stored = await readFile(cache, 'utf8');
    expect(stored).toContain('21');
    expect(stored).not.toContain('private');
    expect(stored).not.toContain('transcript');
  });
});
