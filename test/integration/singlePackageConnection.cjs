// Coordinate with a local test runner that pauses and resumes ONLY its disposable container.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const vscode = require('vscode');
const { run } = require('./singlePackage.cjs');

exports.run = async function ({ directory }) {
  const report = { recordedAt: new Date().toISOString(),
    dataProvenance: 'Synthetic providers on a paused/resumed disposable Linux SSH container',
    scenarios: [], passed: false };
  const check = async (name, expected) => {
    const result = await run({ reportPath: path.join(directory, `${name}.json`),
      dataProvenance: report.dataProvenance, expected });
    assert(result.passed, result.error);
    report.scenarios.push(name);
  };
  const signal = async (name) => fs.writeFile(path.join(directory, name), 'ready');
  try {
    await fs.mkdir(directory, { recursive: true });
    const root = vscode.workspace.workspaceFolders[0].uri;
    const remote = (p) => root.with({ path: p, query: '', fragment: '' });
    await vscode.workspace.fs.stat(remote('/home/dev/.agentmeter-single-test'));
    await check('connected', { codex: { state: 'available', used: 44 },
      'claude-code': { state: 'available', used: 61 } });
    await signal('ready-to-pause');
    await waitFor(async () => fs.stat(path.join(directory, 'paused')), 60000);
    const started = Date.now();
    await check('connection-stalled', { codex: { state: 'stale', used: 44, previous: true },
      'claude-code': { state: 'stale', used: 61, previous: true } });
    report.stalledRequestMs = Date.now() - started;
    assert(report.stalledRequestMs < 24000, 'An unresponsive SSH host must not stall the dashboard');
    await signal('ready-to-resume');
    await waitFor(async () => fs.stat(path.join(directory, 'resumed')), 60000);
    await waitFor(async () => {
      const value = await vscode.workspace.fs.readFile(remote('/home/dev/.agentmeter-fixture-last-read'));
      assert.equal(Buffer.from(value).toString(), '55');
    }, 60000);
    report.scenarios.push('automatic-collection-after-connection-recovers');
    await check('recovered', { codex: { state: 'available', used: 55, previous: false },
      'claude-code': { state: 'available', used: 61, previous: false } });
    report.passed = true;
  } catch (error) { report.error = String(error); }
  await fs.writeFile(path.join(directory, 'result.json'), JSON.stringify(report, null, 2));
};

async function waitFor(check, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { await check(); return; } catch {}
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error('Timed out waiting for the disposable connection test');
}
