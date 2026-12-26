const profileKey = require('node:crypto').createHash('sha256').update('/home/dev/.claude/settings.json').digest('hex');
const claudeCache = '/home/dev/.agentmeter/profiles/' + profileKey + '/claude-code-usage.json';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const vscode = require('vscode');
const { run } = require('./singlePackage.cjs');

exports.run = async function ({ reportPath }) {
  const report = { dataProvenance: 'Synthetic Claude/Codex fixtures on a disposable Linux SSH host',
    recordedAt: new Date().toISOString(), scenarios: [], passed: false };
  try {
    await fs.mkdir(require('node:path').dirname(reportPath), { recursive: true });
    const root = vscode.workspace.workspaceFolders[0].uri;
    const remote = (p) => root.with({ path: p, query: '', fragment: '' });
    await vscode.workspace.fs.stat(remote('/home/dev/.agentmeter-single-test'));
    const mode = remote('/home/dev/.agentmeter-fixture-mode');
    const cache = remote(claudeCache);
    const originalCache = await vscode.workspace.fs.readFile(cache);
    async function check(name, expected) {
      const result = await run({ reportPath: reportPath.replace('.json', `-${name}.json`),
        dataProvenance: report.dataProvenance, expected });
      report.scenarios.push({ name, passed: result.passed });
      assert(result.passed, `${name}: ${result.error}`);
    }
    await check('connected', {
      cursor: { location: 'local' }, codex: { location: 'workspace', state: 'available', used: 23 },
      'claude-code': { location: 'workspace', state: 'available', used: 61 },
    });
    await vscode.workspace.fs.writeFile(mode, Buffer.from('bad'));
    await vscode.workspace.fs.writeFile(cache, Buffer.from('invalid fixture JSON'));
    await check('failure-retains-reading', {
      codex: { state: 'stale', used: 23, previous: true },
      'claude-code': { state: 'stale', used: 61, previous: true },
    });
    await vscode.workspace.fs.writeFile(mode, Buffer.from('44'));
    await vscode.workspace.fs.writeFile(cache, originalCache);
    // Observe a real automatic retry without issuing a refresh command.
    const retryDeadline = Date.now() + 45000;
    let retried = false;
    while (Date.now() < retryDeadline) {
      try {
        const value = Buffer.from(await vscode.workspace.fs.readFile(remote('/home/dev/.agentmeter-fixture-last-read'))).toString();
        if (value === '44') { retried = true; break; }
      } catch {}
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    assert(retried, 'The scheduler must collect repaired remote usage without a manual refresh');
    report.scenarios.push({ name: 'automatic-retry', passed: true });
    await check('recovered', {
      codex: { state: 'available', used: 44, previous: false },
      'claude-code': { state: 'available', used: 61, previous: false },
    });
    await vscode.commands.executeCommand('agentmeter.configureClaudeCode');
    const settings = JSON.parse(Buffer.from(await vscode.workspace.fs.readFile(remote('/home/dev/.claude/settings.json'))).toString());
    assert(settings.statusLine.command.includes('/home/dev/.agentmeter/claude-statusline-bridge.js'));
    report.scenarios.push({ name: 'claude-setup-targets-remote-host', passed: true });
    const payload = JSON.stringify({ rate_limits: {
      five_hour: { used_percentage: 61, resets_at: Math.floor(Date.now() / 1000) + 18000 },
      seven_day: { used_percentage: 37, resets_at: Math.floor(Date.now() / 1000) + 604800 },
    } });
    await hiddenProcess(root, `${settings.statusLine.command} <<'AGENTMETER_FIXTURE_JSON'\n${payload}\nAGENTMETER_FIXTURE_JSON\n`);
    const writtenCache = JSON.parse(Buffer.from(await vscode.workspace.fs.readFile(cache)).toString());
    assert.deepEqual(Object.keys(writtenCache).sort(), ['provider', 'state', 'updatedAt', 'version', 'windows']);
    assert.equal(writtenCache.windows.find((window) => window.id === 'five-hour').usedPercentage, 61);
    report.scenarios.push({ name: 'installed-claude-bridge-executes-and-sanitizes', passed: true });
    // Removing remote providers must never substitute the available laptop Codex account.
    const cli = remote('/home/dev/.local/bin/codex');
    const savedCli = remote('/home/dev/.local/bin/codex.agentmeter-fixture-save');
    await vscode.workspace.fs.rename(cli, savedCli, { overwrite: false });
    try {
      await vscode.workspace.fs.delete(cache);
      await check('missing-provider', {
        codex: { location: 'workspace', state: 'unsupported', previous: false },
        'claude-code': { location: 'workspace', state: 'setup-required', previous: false },
      });
    } finally {
      await vscode.workspace.fs.rename(savedCli, cli, { overwrite: false });
      await vscode.workspace.fs.writeFile(cache, originalCache);
    }
    report.passed = true;
  } catch (error) { report.error = String(error); }
  await fs.writeFile(reportPath, JSON.stringify(report, null, 2));
  return report;
};

async function hiddenProcess(cwd, command) {
  let terminal;
  let listener;
  let timer;
  try {
    await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Fixture process timed out')), 10000);
      listener = vscode.window.onDidCloseTerminal((closed) => {
        if (closed === terminal) {
          closed.exitStatus?.code === 0 ? resolve() : reject(new Error('Fixture process failed'));
        }
      });
      terminal = vscode.window.createTerminal({ name: 'AgentMeter test fixture', hideFromUser: true,
        cwd, shellPath: '/bin/sh', shellArgs: ['-c', command] });
    });
  } finally { clearTimeout(timer); listener?.dispose(); terminal?.dispose(); }
}
