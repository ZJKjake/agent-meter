const { spawnSync } = require('node:child_process');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const manifest = require('../package.json');
if (manifest.extensionKind?.join() !== 'ui,workspace' || manifest.extensionDependencies?.length || manifest.extensionPack?.length) {
  throw new Error('AgentMeter must prefer the desktop, support automatic migration, and have no extension dependencies.');
}
const result = spawnSync(process.execPath, [
  path.join(root, 'scripts/package.js'), 'package', '--no-dependencies',
  '--out', path.join(root, `agentmeter-${manifest.version}.vsix`),
], { cwd: root, stdio: 'inherit' });
if (result.error) { throw result.error; }
if (result.status !== 0) { process.exit(result.status ?? 1); }
