const profileKey = require('node:crypto').createHash('sha256').update('/home/dev/.claude/settings.json').digest('hex');
const claudeCache = '/home/dev/.agentmeter/profiles/' + profileKey + '/claude-code-usage.json';
// Requires the dedicated disposable Linux fixture; never run against a real account.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const vscode = require('vscode');

exports.run = async function ({ reportPath }) {
  const report = { recordedAt: new Date().toISOString(),
    dataProvenance: 'Synthetic official status-line input on a disposable Linux SSH host', checks: [], passed: false };
  const remote = (path) => vscode.Uri.from({ scheme: 'vscode-remote', path });
  const read = async (path) => Buffer.from(await vscode.workspace.fs.readFile(remote(path))).toString('utf8');
  try {
    assert(vscode.env.remoteName, 'A remote window is required');
    assert.equal(await read('/home/dev/.agentmeter-single-test'), 'fixture only');
    const extension = vscode.extensions.getExtension('zjkjake.agentmeter');
    assert(extension && extension.extensionKind === vscode.ExtensionKind.UI);
    assert(!vscode.extensions.getExtension('zjkjake.agentmeter-local'));
    report.mainBundleSha256 = require('node:crypto').createHash('sha256')
      .update(await fs.readFile(require('node:path').join(extension.extensionPath, 'dist/extension.js'))).digest('hex');
    const initial = await vscode.commands.executeCommand('agentmeter.refresh');
    assert.equal(initial.cards.find((card) => card.tool === 'claude-code').providerState, 'waiting');
    const settings = JSON.parse(await read('/home/dev/.claude/settings.json'));
    assert.equal(settings.statusLine.padding, 2);
    assert.equal(settings.theme, 'fixture-theme');
    assert(settings.statusLine.command.includes('--agentmeter-forward='));
    report.checks.push('Automatically connected without a setup command; original settings preserved');

    const input = JSON.stringify({ transcript_path: '/private/fixture', token: 'private-fixture',
      rate_limits: { five_hour: { used_percentage: 61, resets_at: Math.floor(Date.now() / 1000) + 18000 },
        seven_day: { used_percentage: 37, resets_at: Math.floor(Date.now() / 1000) + 604800 } } });
    const output = '/home/dev/.agentmeter-fixture-status-output';
    const executeStatusLine = async (command) => {
      let terminal, listener, timer;
      try {
      await new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Status-line fixture timed out')), 10000);
        listener = vscode.window.onDidCloseTerminal((closed) => {
          if (closed === terminal) {
            closed.exitStatus?.code === 0 ? resolve() : reject(new Error('Status-line fixture failed'));
          }
        });
        terminal = vscode.window.createTerminal({ cwd: '/', shellPath: '/bin/sh',
          shellArgs: ['-c', `{ ${command}; } > ${output} <<'AGENTMETER_FIXTURE'\n${input}\nAGENTMETER_FIXTURE\n`],
          name: 'AgentMeter status-line test', hideFromUser: true, isTransient: true });
      });
      } finally { clearTimeout(timer); listener?.dispose(); terminal?.dispose(); }
    };
    await executeStatusLine(settings.statusLine.command);
    assert.equal(await read(output), 'CUSTOM STATUS');
    const cache = await read(claudeCache);
    assert(!cache.includes('private') && !cache.includes('token') && !cache.includes('transcript'));
    report.checks.push('Installed bridge preserves the existing formatter and stores only normalized usage');
    const dashboard = await vscode.commands.executeCommand('agentmeter.refresh');
    const card = dashboard.cards.find((card) => card.tool === 'claude-code');
    assert.equal(card.location, 'workspace');
    assert.equal(card.providerState, 'available');
    assert.deepEqual(card.quotas.map((quota) => quota.used), [61, 37]);
    report.checks.push('SSH usage appears in the single Claude card after the first status update');

    settings.statusLine.command = "printf 'CUSTOM PREFIX '; " + settings.statusLine.command;
    const edited = JSON.stringify(settings);
    await vscode.workspace.fs.writeFile(remote('/home/dev/.claude/settings.json'), Buffer.from(edited));
    await vscode.commands.executeCommand('agentmeter.refresh');
    assert.equal(await read('/home/dev/.claude/settings.json'), edited);
    await executeStatusLine(settings.statusLine.command);
    assert.equal(await read(output), 'CUSTOM PREFIX CUSTOM STATUS');
    report.checks.push('Later user edits to the managed command survive refresh and still execute');
    report.passed = true;
  } catch (error) { report.error = String(error); }
  await fs.writeFile(reportPath, JSON.stringify(report, null, 2));
  return report;
};
