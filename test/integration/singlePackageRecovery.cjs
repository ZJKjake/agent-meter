const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const vscode = require('vscode');

// The outer runner stops and restarts ONLY the guarded disposable container.
exports.run = async function ({ directory, connectionKind = 'disconnect' }) {
  const previous = await fs.readFile(path.join(directory, 'progress.json'), 'utf8').then(JSON.parse, () => ({}));
  const report = { ...previous,
    recordedAt: new Date().toISOString(),
    dataProvenance: `Installed VSIX; SSH ${connectionKind} with synthetic remote provider values`,
    checks: previous.checks ?? [], passed: false };
  const remote = (path) => vscode.Uri.from({ scheme: 'vscode-remote', path });
  const signal = (name) => fs.writeFile(path.join(directory, name), 'ready');
  const waitFor = async (check, timeout = 180000) => {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      try { await check(); return; } catch {}
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error('Recovery test timed out');
  };
  const codex = (dashboard) => dashboard.cards.find((card) => card.tool === 'codex');
  try {
    assert.equal(Buffer.from(await vscode.workspace.fs.readFile(remote('/home/dev/.agentmeter-single-test'))).toString(), 'fixture only');
    const extension = vscode.extensions.getExtension('zjkjake.agentmeter');
    assert(extension && extension.extensionKind === vscode.ExtensionKind.UI);
    assert(!vscode.extensions.getExtension('zjkjake.agentmeter-local'));
    report.mainBundleSha256 = require('node:crypto').createHash('sha256')
      .update(await fs.readFile(path.join(extension.extensionPath, 'dist/extension.js'))).digest('hex');
    const resumed = await fs.stat(path.join(directory, 'disconnected')).then(() => true, () => false);
    await fs.appendFile(path.join(directory, 'activations'), 'activated\n');
    const unsavedText = 'AgentMeter recovery test: preserve this unsaved document.\n';
    const remoteText = 'AgentMeter remote file fixture.\nPreserve this unsaved remote edit.\n';
    if (!resumed) {
      const document = await vscode.workspace.openTextDocument({ language: 'plaintext' });
      await vscode.window.showTextDocument(document);
      await vscode.commands.executeCommand('default:type', { text: unsavedText });
      await waitFor(async () => assert(document.isDirty && document.getText() === unsavedText), 5000);
      // Files opened by the editor carry the SSH authority. An empty authority
      // works for direct filesystem probes, but is not a restorable editor URI.
      const remoteFile = vscode.Uri.from({ scheme: 'vscode-remote', authority: 'ssh-remote+agentmeter-single-test',
        path: '/home/dev/agentmeter-recovery-dirty.txt' });
      await vscode.workspace.fs.writeFile(remoteFile, Buffer.from('AgentMeter remote file fixture.\n'));
      const remoteDocument = await vscode.workspace.openTextDocument(remoteFile);
      await vscode.window.showTextDocument(remoteDocument);
      const edit = new vscode.WorkspaceEdit();
      edit.insert(remoteDocument.uri, new vscode.Position(1, 0), 'Preserve this unsaved remote edit.\n');
      assert(await vscode.workspace.applyEdit(edit));
      await waitFor(async () => assert(remoteDocument.isDirty && remoteDocument.getText() === remoteText), 5000);
      report.unsavedUris = [document.uri.toString(), remoteDocument.uri.toString()];
      const initial = codex(await vscode.commands.executeCommand('agentmeter.refresh'));
      assert.equal(initial.providerState, 'available');
      assert.equal(initial.quotas[0].used, 55);
      await signal('ready-to-disconnect');
      await waitFor(() => fs.stat(path.join(directory, 'disconnected')));
      const started = Date.now();
      const failed = codex(await vscode.commands.executeCommand('agentmeter.refresh'));
      report.disconnectedRequestMs = Date.now() - started;
      assert(report.disconnectedRequestMs < 24000);
      assert.equal(failed.providerState, 'stale');
      assert.equal(failed.isPreviousReading, true);
      assert.equal(failed.quotas[0].used, 55);
      report.checks.push('An unavailable SSH host keeps a labeled previous reading within the request deadline');
      await fs.writeFile(path.join(directory, 'progress.json'), JSON.stringify(report));
      await signal('ready-to-reconnect');
    } else {
      report.extensionHostRestarted = true;
      report.checks.push('The editor restarted its extension host; in-memory history was cleared');
      // Resolve the actual restored tabs, as a user selecting them would.
      // openTextDocument(untitledUri) can create a new untitled model instead
      // of resolving a background editor's existing backup.
      report.restoredTabs = vscode.window.tabGroups.all.flatMap(group => group.tabs.map(tab => ({
        label: tab.label, dirty: tab.isDirty, uri: tab.input instanceof vscode.TabInputText ? tab.input.uri.toString() : null,
      })));
      const documents = [];
      for (const group of vscode.window.tabGroups.all) for (const tab of group.tabs) {
        if (tab.input instanceof vscode.TabInputText && ['untitled', 'vscode-remote'].includes(tab.input.uri.scheme)) {
          const editor = await vscode.window.showTextDocument(tab.input.uri, { viewColumn: group.viewColumn, preview: false });
          documents.push(editor.document);
        }
      }
      await waitFor(async () => {
        const tabs = vscode.window.tabGroups.all.flatMap(group => group.tabs);
        for (const contents of [unsavedText, remoteText]) {
          const document = documents.find(document => document.getText() === contents);
          assert(document, 'Restored editor contents must match the unsaved text exactly');
          // Cursor 3.19.13 can expose isDirty=false on a restored untitled
          // TextDocument while its actual editor tab remains dirty. Verify
          // the user-facing editor state, which controls save/close behavior.
          assert(tabs.some(tab => tab.isDirty && tab.input instanceof vscode.TabInputText &&
            tab.input.uri.toString() === document.uri.toString()), 'Restored editor must still be unsaved');
        }
      }, 15000);
      report.checks.push('The editor restored both an untitled document and unsaved remote-file edits with their exact contents');
    }
    await waitFor(() => fs.stat(path.join(directory, 'reconnected')));
    // Wait for scheduler evidence before issuing another refresh command.
    await waitFor(async () => {
      const value = await vscode.workspace.fs.readFile(remote('/home/dev/.agentmeter-fixture-last-read'));
      assert.equal(Buffer.from(value).toString(), '72');
    });
    const recovered = codex(await vscode.commands.executeCommand('agentmeter.refresh'));
    assert.equal(recovered.providerState, 'available');
    assert.equal(recovered.isPreviousReading, undefined);
    assert.equal(recovered.location, 'workspace');
    assert.equal(recovered.quotas[0].used, 72);
    report.checks.push('SSH reconnects and retries automatically, replacing history with the new remote reading');
    report.activationCount = (await fs.readFile(path.join(directory, 'activations'), 'utf8')).trim().split('\n').length;
    report.recoveryMsAfterServerAvailable = Date.now() - (await fs.stat(path.join(directory, 'reconnected'))).mtimeMs;
    assert.equal(report.activationCount, connectionKind === 'stall/resume' ? 1 : 2);
    report.passed = true;
  } catch (error) {
    report.error = String(error);
    report.documentStates = vscode.workspace.textDocuments.map(document => ({ scheme: document.uri.scheme,
      dirty: document.isDirty, length: document.getText().length }));
    report.tabStates = vscode.window.tabGroups.all.flatMap(group => group.tabs.map(tab => ({ label: tab.label, dirty: tab.isDirty })));
    try {
      await Promise.race([vscode.workspace.fs.stat(remote('/bin/sh')),
        new Promise((_, reject) => setTimeout(() => reject(new Error('filesystem still pending')), 5000))]);
    } catch (failure) { report.remoteFilesystemFailure = { name: failure.name, code: failure.code, message: String(failure.message).slice(0, 240) }; }
    try {
      await Promise.race([vscode.workspace.fs.stat(vscode.Uri.from({ scheme: 'vscode-remote',
        authority: 'ssh-remote+agentmeter-single-test', path: '/bin/sh' })),
        new Promise((_, reject) => setTimeout(() => reject(new Error('filesystem still pending')), 3000))]);
    } catch (failure) { report.authorityFilesystemFailure = { name: failure.name, code: failure.code, message: String(failure.message).slice(0, 240) }; }
  }
  await fs.writeFile(path.join(directory, 'result.json'), JSON.stringify(report, null, 2));
};
