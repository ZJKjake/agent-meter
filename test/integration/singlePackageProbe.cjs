// Run from a disposable UI extension. This probes real editor transport only;
// it neither reads provider credentials nor changes provider configuration.
const vscode = require('vscode');
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

function quote(value) { return "'" + value.replace(/'/g, "'\\''") + "'"; }

exports.run = async function ({ reportPath }) {
  const folder = vscode.workspace.workspaceFolders?.[0];
  const report = {
    recordedAt: new Date().toISOString(),
    extensionHostPlatform: process.platform,
    remoteName: vscode.env.remoteName ?? null,
    folderScheme: folder?.uri.scheme ?? null,
    dataProvenance: 'Transport probe only; no provider account data',
    checks: [],
  };
  try {
    if (!folder) { throw new Error('Probe needs an open workspace folder'); }
    for (const kind of ['terminal', 'task']) {
      const nonce = randomUUID();
      const target = folder.uri.with({ path: `/tmp/agentmeter-probe-${nonce}.json`, query: '', fragment: '' });
      const body = `require('node:fs').writeFileSync(${JSON.stringify(target.path)}, JSON.stringify({nonce:${JSON.stringify(nonce)}, platform:process.platform, node:process.versions.node}), {mode:0o600,flag:'wx'})`;
      const script = `set -eu\numask 077\nnode -e ${quote(body)}`;
      let terminal;
      let execution;
      let listener;
      let timer;
      try {
        const completed = new Promise((resolve, reject) => {
          timer = setTimeout(() => reject(new Error(`${kind} timed out`)), 25000);
          if (kind === 'terminal') {
            listener = vscode.window.onDidCloseTerminal((closed) => {
              if (closed === terminal) { resolve(closed.exitStatus?.code); }
            });
            terminal = vscode.window.createTerminal({
              name: `AgentMeter transport probe ${nonce}`,
              shellPath: '/bin/sh', shellArgs: ['-c', script],
              cwd: folder.uri, hideFromUser: true,
            });
          } else {
            listener = vscode.tasks.onDidEndTaskProcess((event) => {
              if (event.execution.task.name === nonce) { resolve(event.exitCode); }
            });
            const task = new vscode.Task({ type: 'agentmeter-probe' }, folder, nonce,
              'AgentMeter probe', new vscode.ProcessExecution('/bin/sh', ['-c', script]));
            task.presentationOptions = { reveal: vscode.TaskRevealKind.Never, focus: false,
              echo: false, close: true, showReuseMessage: false };
            vscode.tasks.executeTask(task).then((value) => { execution = value; }, reject);
          }
        });
        const exitCode = await completed;
        const result = JSON.parse(Buffer.from(await vscode.workspace.fs.readFile(target)).toString('utf8'));
        if (result.nonce !== nonce) { throw new Error('Mismatched probe response'); }
        report.checks.push({ kind, exitCode, workerPlatform: result.platform, node: result.node,
          passed: exitCode === 0 && (!vscode.env.remoteName || result.platform !== process.platform) });
      } catch (error) {
        report.checks.push({ kind, passed: false, error: String(error) });
      } finally {
        clearTimeout(timer);
        listener?.dispose();
        terminal?.dispose();
        if (execution && vscode.tasks.taskExecutions.includes(execution)) { execution.terminate(); }
        await vscode.workspace.fs.delete(target).catch(() => undefined);
      }
    }
  } catch (error) { report.error = String(error); }
  report.passed = report.checks.length === 2 && report.checks.every((check) => check.passed);
  await fs.mkdir(path.dirname(reportPath), { recursive: true });
  await fs.writeFile(reportPath, JSON.stringify(report, null, 2));
  return report;
};
