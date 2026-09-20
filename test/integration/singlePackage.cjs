const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const vscode = require('vscode');

exports.run = async function (options) {
  const report = { recordedAt: new Date().toISOString(), remoteName: vscode.env.remoteName ?? null,
    platform: process.platform, folderCount: vscode.workspace.workspaceFolders?.length ?? 0,
    dataProvenance: options.dataProvenance, checks: [], passed: false };
  const check = (name, value) => { report.checks.push({ name, passed: Boolean(value) }); assert(value, name); };
  try {
    if (options.expectedFolderCount !== undefined) {
      check('Expected workspace folder count', report.folderCount === options.expectedFolderCount);
    }
    const extension = vscode.extensions.getExtension('zjkjake.agentmeter');
    check('AgentMeter is present', extension);
    check('Current package version', extension.packageJSON.version === require('../../package.json').version);
    check('No companion dependency', !extension.packageJSON.extensionDependencies?.length);
    check('No bundled extension pack', !extension.packageJSON.extensionPack?.length);
    report.companionPresent = Boolean(vscode.extensions.getExtension('zjkjake.agentmeter-local'));
    if (!options.allowInstalledCompanion) { check('No companion installed', !report.companionPresent); }
    await extension.activate();
    report.version = extension.packageJSON.version;
    report.extensionKind = extension.extensionKind;
    report.packagedPathDetected = extension.extensionPath.includes(`zjkjake.agentmeter-${report.version}`);
    report.mainBundleSha256 = require('node:crypto').createHash('sha256')
      .update(await fs.readFile(path.join(extension.extensionPath, 'dist/extension.js'))).digest('hex');
    check('AgentMeter activates', extension.isActive);
    check('AgentMeter runs in the desktop host', extension.extensionKind === vscode.ExtensionKind.UI);
    const dashboard = await vscode.commands.executeCommand('agentmeter.refresh');
    check('Exactly one card per provider', dashboard.cards.length === 3 && new Set(dashboard.cards.map((c) => c.tool)).size === 3);
    report.cards = dashboard.cards.map((card) => ({ tool: card.tool, location: card.location ?? 'local',
      state: card.providerState, previous: Boolean(card.isPreviousReading),
      used: card.quotas.map((quota) => quota.used) }));
    for (const [tool, expected] of Object.entries(options.expected ?? {})) {
      const card = report.cards.find((card) => card.tool === tool);
      if (expected.location) { check(`${tool}: correct account location`, card.location === expected.location); }
      if (expected.state) { check(`${tool}: expected state ${expected.state}`, card.state === expected.state); }
      if (expected.used !== undefined) { check(`${tool}: remote fixture value`, card.used.includes(expected.used)); }
      if (expected.previous !== undefined) { check(`${tool}: history state`, card.previous === expected.previous); }
    }
    await vscode.commands.executeCommand('agentmeter.focus');
    report.passed = true;
  } catch (error) { report.error = String(error); }
  await fs.mkdir(path.dirname(options.reportPath), { recursive: true });
  await fs.writeFile(options.reportPath, JSON.stringify(report, null, 2));
  return report;
};
