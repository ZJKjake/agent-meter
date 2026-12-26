const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const vscode = require('vscode');
const { run } = require('./singlePackage.cjs');

// Invoked by the editor's documented --extensionTestsPath runner. It exercises
// the installed production VSIX; the development test driver contains no product.
exports.run = async function () {
  const reportPath = process.env.AGENTMETER_TEST_REPORT;
  assert(reportPath, 'Supply an ignored report path');
  const report = await run({ reportPath, expected: {},
    dataProvenance: process.env.AGENTMETER_TEST_PROVENANCE || 'Installed production VSIX in an isolated editor profile; provider states reflect this machine, no quota fixtures' });
  try {
    assert(report.passed, report.error);
    assert(report.packagedPathDetected, 'The production extension must be installed from its VSIX');
    assert(!vscode.env.remoteName, 'This compatibility test is for the desktop host');
    if (process.env.AGENTMETER_EXPECT_EDITOR_VERSION) {
      assert.equal(vscode.version, process.env.AGENTMETER_EXPECT_EDITOR_VERSION);
    }
    if (process.env.AGENTMETER_TEST_CODEX_FIXTURE === '1') {
      const dashboard = await vscode.commands.executeCommand('agentmeter.refresh');
      const card = dashboard.cards.find(c => c.tool === 'codex');
      assert.equal(card.status, 'attention');
      assert.equal(card.quotas.find(q => q.isHeadline)?.used, 99.6);
      assert(card.quotas.some(q => q.isStale && q.used === 100));
      report.quotaFixturePassed = true;
    }
    report.editorVersion = vscode.version;
    report.editorName = vscode.env.appName;
    report.nodeVersion = process.versions.node;
    assert.equal(typeof vscode.window.onDidChangeTerminalShellIntegration, 'function');
    const received = await new Promise((resolve, reject) => {
      let terminal;
      let listener;
      let closed;
      const timer = setTimeout(() => finish(new Error('Shell integration metadata timed out')), 12_000);
      const finish = (error, cwd) => {
        clearTimeout(timer); listener?.dispose(); closed?.dispose(); terminal?.dispose();
        error ? reject(error) : resolve(cwd);
      };
      listener = vscode.window.onDidChangeTerminalShellIntegration((event) => {
        if (event.terminal === terminal && event.shellIntegration.cwd?.path.endsWith('/AgentMeter API probe')) {
          finish(undefined, event.shellIntegration.cwd.path);
        }
      });
      closed = vscode.window.onDidCloseTerminal((event) => {
        if (event === terminal) { finish(new Error('Metadata probe terminal exited early')); }
      });
      const metadata = '\u001b]633;P;IsWindows=True\u0007\u001b]633;P;Cwd=C:/Users/AgentMeter\\x20API\\x20probe\u0007\u001b]633;A\u0007\u001b]633;B\u0007';
      terminal = vscode.window.createTerminal({ name: 'AgentMeter API test', hideFromUser: true, isTransient: true,
        shellPath: process.execPath, shellArgs: ['-e', `process.stdout.write(${JSON.stringify(metadata)});setTimeout(()=>{},10000);`],
        env: { ELECTRON_RUN_AS_NODE: '1' } });
    });
    report.shellMetadata = received;
    report.shellIntegrationPassed = true;
    report.visualVerification = false;
  } catch (error) {
    report.passed = false;
    report.error = String(error);
  }
  await fs.mkdir(path.dirname(reportPath), { recursive: true });
  await fs.writeFile(reportPath, JSON.stringify(report, null, 2));
  assert(report.passed, report.error);
};
