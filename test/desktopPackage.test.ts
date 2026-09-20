import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { strFromU8, unzipSync } from 'fflate';
import { createDesktopPackage } from '../src/infrastructure/installation/desktopPackage';

const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map((p) => rm(p, { recursive: true, force: true }))); });

describe('single extension desktop migration package', () => {
  it('preserves the exact release and runtime bytes, excluding editor metadata and unrelated files', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'agentmeter-self-package-'));
    directories.push(directory);
    const manifest = { ...JSON.parse(await readFile('package.json', 'utf8')), __metadata: { token: 'private-editor-metadata' } };
    await writeFile(join(directory, 'package.json'), JSON.stringify(manifest));
    const files = ['dist/extension.js', 'dist/remote-worker.cjs', 'dist/claude-statusline-bridge.js',
      'media/agentmeter.svg', 'media/agentmeter-icons.woff', 'media/icon.png', 'README.md', 'CHANGELOG.md', 'LICENSE', 'THIRD_PARTY_NOTICES.txt'];
    for (const name of files) {
      await mkdir(dirname(join(directory, name)), { recursive: true });
      await writeFile(join(directory, name), `exact ${name}`);
    }
    await writeFile(join(directory, 'private-settings.json'), 'must not transfer');
    const entries = unzipSync(await createDesktopPackage(directory));
    const packaged = JSON.parse(strFromU8(entries['extension/package.json']));
    expect(packaged.version).toBe(manifest.version);
    expect(packaged.extensionKind).toEqual(['ui', 'workspace']);
    expect(packaged.__metadata).toBeUndefined();
    expect(strFromU8(entries['extension/dist/extension.js'])).toBe('exact dist/extension.js');
    expect(strFromU8(entries['extension.vsixmanifest'])).toContain('Publisher="zjkjake"');
    expect(strFromU8(entries['extension/LICENSE.txt'])).toBe('exact LICENSE');
    expect(Object.keys(entries)).not.toContain('extension/private-settings.json');
    expect(Object.values(entries).map((bytes) => strFromU8(bytes)).join('')).not.toContain('private-editor-metadata');
    manifest.publisher = 'another-publisher';
    await writeFile(join(directory, 'package.json'), JSON.stringify(manifest));
    await expect(createDesktopPackage(directory)).rejects.toThrow('unexpected package');
  });
});
