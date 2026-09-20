import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildClaudeStatusLineCommand,
  getClaudeSettingsPath,
  installClaudeStatusLineBridge,
  mergeClaudeStatusLineSettings,
  readClaudeSettings,
  writeClaudeSettings,
} from '../src/infrastructure/claude/claudeSettings';

describe('Claude settings integration', () => {
  it('honors a custom Claude configuration directory', () => {
    expect(getClaudeSettingsPath('/home/fixture', { CLAUDE_CONFIG_DIR: '/configured/claude' }))
      .toBe(join('/configured/claude', 'settings.json'));
    expect(getClaudeSettingsPath('/home/fixture', {})).toBe(join('/home/fixture', '.claude', 'settings.json'));
  });

  it('uses a PowerShell entry point compatible with both Windows Claude shells', () => {
    const command = buildClaudeStatusLineCommand("C:\\Users\\O'Brien\\bridge.js", 'C:\\Program Files\\Cursor\\Cursor.exe', 'win32');
    expect(command).toMatch(/^powershell\.exe .* -EncodedCommand [A-Za-z0-9+/]+=*$/);
    const program = Buffer.from(command.split(' ').at(-1)!, 'base64').toString('utf16le');
    expect(program).toContain("& 'C:/Program Files/Cursor/Cursor.exe' 'C:/Users/O''Brien/bridge.js'");
    expect(program).toContain('[Console]::In.ReadToEnd()');
    expect(program).toContain("$env:ELECTRON_RUN_AS_NODE='1'");
  });

  it('preserves existing settings while replacing statusLine', () => {
    const merged = mergeClaudeStatusLineSettings(
      {
        theme: 'dark',
        permissions: { allow: ['Bash'] },
        statusLine: { type: 'command', command: 'old-command' },
      },
      "ELECTRON_RUN_AS_NODE=1 '/runtime' '/bridge.js'",
    );

    expect(merged).toEqual({
      theme: 'dark',
      permissions: { allow: ['Bash'] },
      statusLine: {
        type: 'command',
        command: "ELECTRON_RUN_AS_NODE=1 '/runtime' '/bridge.js'",
        refreshInterval: 60,
      },
    });
  });

  it('quotes extension paths for statusline shell commands', () => {
    expect(
      buildClaudeStatusLineCommand(
        '/Users/test/Agent Meter/bridge.js',
        '/Applications/Cursor Helper',
        'darwin',
      ),
    ).toBe(
      "ELECTRON_RUN_AS_NODE=1 '/Applications/Cursor Helper' '/Users/test/Agent Meter/bridge.js'",
    );
  });

  it('installs the bridge at a stable path outside the extension version', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'agentmeter-bridge-'));
    const extensionPath = join(directory, 'extension-0.1.1');
    const sourcePath = join(
      extensionPath,
      'dist',
      'claude-statusline-bridge.js',
    );
    const destinationPath = join(
      directory,
      '.agentmeter',
      'claude-statusline-bridge.js',
    );

    try {
      await mkdir(join(extensionPath, 'dist'), { recursive: true });
      await writeFile(sourcePath, 'bridge contents', 'utf8');

      await expect(
        installClaudeStatusLineBridge(extensionPath, destinationPath),
      ).resolves.toBe(destinationPath);
      expect(await readFile(destinationPath, 'utf8')).toBe('bridge contents');

      if (process.platform !== 'win32') {
        expect((await stat(destinationPath)).mode & 0o777).toBe(0o700);
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('backs up existing settings before an atomic replacement', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'agentmeter-settings-'));
    const settingsPath = join(directory, 'settings.json');
    const original = {
      theme: 'dark',
      statusLine: { type: 'command', command: 'old-command' },
    };

    try {
      await writeFile(settingsPath, `${JSON.stringify(original)}\n`, 'utf8');
      const current = await readClaudeSettings(settingsPath);
      const result = await writeClaudeSettings(
        settingsPath,
        mergeClaudeStatusLineSettings(current.settings, 'new-command'),
        true,
      );

      expect(result.backupPath).toBeTruthy();
      expect(JSON.parse(await readFile(settingsPath, 'utf8'))).toMatchObject({
        theme: 'dark',
        statusLine: { command: 'new-command' },
      });
      expect(JSON.parse(await readFile(result.backupPath!, 'utf8'))).toEqual(original);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
