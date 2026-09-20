import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { strToU8, zipSync } from 'fflate';

// Repackage only our shipped files, never a workspace, settings, or user data.
const RUNTIME_FILES = [
  'dist/extension.js', 'dist/remote-worker.cjs', 'dist/claude-statusline-bridge.js',
  'media/agentmeter.svg', 'media/agentmeter-icons.woff', 'media/icon.png',
] as const;

/** The exact installed release can move to the desktop without another download. */
export async function createDesktopPackage(extensionPath: string): Promise<Uint8Array> {
  const manifest = JSON.parse(await readFile(join(extensionPath, 'package.json'), 'utf8'));
  if (manifest.publisher !== 'zjkjake' || manifest.name !== 'agentmeter' ||
      !/^\d+\.\d+\.\d+$/.test(manifest.version) ||
      manifest.extensionKind?.join() !== 'ui,workspace' ||
      manifest.extensionDependencies?.length || manifest.extensionPack?.length) {
    throw new Error('AgentMeter cannot migrate an unexpected package.');
  }
  delete manifest.__metadata;
  delete manifest._metadata;
  const entries: Record<string, Uint8Array> = {
    'extension/package.json': strToU8(JSON.stringify(manifest, null, 2)),
  };
  await Promise.all(RUNTIME_FILES.map(async (name) => {
    entries[`extension/${name}`] = await readFile(join(extensionPath, name));
  }));
  for (const [target, candidates] of [
    ['readme.md', ['readme.md', 'README.md']],
    ['changelog.md', ['changelog.md', 'CHANGELOG.md']],
    ['LICENSE.txt', ['LICENSE.txt', 'LICENSE']],
    ['THIRD_PARTY_NOTICES.txt', ['THIRD_PARTY_NOTICES.txt']],
  ] as const) {
    let found = false;
    for (const name of candidates) {
      try {
        entries[`extension/${target}`] = await readFile(join(extensionPath, name));
        found = true;
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { throw error; }
      }
    }
    if (!found) { throw new Error('AgentMeter package is incomplete.'); }
  }
  entries['extension.vsixmanifest'] = strToU8(`<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011">
  <Metadata>
    <Identity Language="en-US" Id="agentmeter" Version="${xml(manifest.version)}" Publisher="zjkjake" />
    <DisplayName>AgentMeter</DisplayName>
    <Description xml:space="preserve">${xml(manifest.description)}</Description>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="${xml(manifest.engines.vscode)}" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="ui,workspace" />
      <Property Id="Microsoft.VisualStudio.Code.ExecutesCode" Value="true" />
    </Properties>
    <License>extension/LICENSE.txt</License><Icon>extension/media/icon.png</Icon>
  </Metadata>
  <Installation><InstallationTarget Id="Microsoft.VisualStudio.Code" /></Installation>
  <Dependencies />
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/readme.md" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.Changelog" Path="extension/changelog.md" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.License" Path="extension/LICENSE.txt" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Icons.Default" Path="extension/media/icon.png" Addressable="true" />
  </Assets>
</PackageManifest>`);
  entries['[Content_Types].xml'] = strToU8(`<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
${['json', 'js', 'cjs', 'md', 'txt', 'png', 'svg', 'woff', 'vsixmanifest']
  .map((extension) => `<Default Extension=".${extension}" ContentType="application/octet-stream" />`).join('')}
</Types>`);
  return zipSync(entries, { level: 6 });
}

function xml(value: string): string {
  return String(value).replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;',
  })[character]!);
}
