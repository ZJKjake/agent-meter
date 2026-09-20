import { describe, expect, it } from 'vitest';

const {
  EXPECTED_EXTENSION_ID,
  getManifestErrors,
}: {
  EXPECTED_EXTENSION_ID: string;
  getManifestErrors: (
    manifest: Record<string, unknown>,
    lockfile: Record<string, any>,
  ) => string[];
} = require('../scripts/verify-manifest.js');

describe('release manifest guard', () => {
  it('accepts the established marketplace identity and matching versions', () => {
    expect(
      getManifestErrors(
        { name: 'agentmeter', publisher: 'zjkjake', version: '0.1.2' },
        { version: '0.1.2', packages: { '': { version: '0.1.2' } } },
      ),
    ).toEqual([]);
    expect(EXPECTED_EXTENSION_ID).toBe('zjkjake.agentmeter');
  });

  it('rejects identity drift and a stale lockfile', () => {
    const errors = getManifestErrors(
      { name: 'agentmeter', publisher: 'agentmeter', version: '0.1.2' },
      { version: '0.1.1', packages: { '': { version: '0.1.1' } } },
    );

    expect(errors).toHaveLength(3);
    expect(errors[0]).toContain('zjkjake.agentmeter');
  });

  it.each(['extensionDependencies', 'extensionPack'])('rejects a second download through %s', (field) => {
    const main = require('../package.json');
    const lock = require('../package-lock.json');
    expect(getManifestErrors({ ...main, [field]: ['zjkjake.agentmeter-local'] }, lock))
      .toEqual([`${field} must be empty. AgentMeter must install as one extension.`]);
  });
});

it('runs the single package on the desktop without a companion dependency', () => {
  const main = require('../package.json');
  expect(main.extensionKind).toEqual(['ui', 'workspace']);
  expect(main.extensionDependencies ?? []).toEqual([]);
  expect(main.extensionPack ?? []).toEqual([]);
  expect(main.contributes.configuration.properties['agentmeter.cursor.experimentalPersonalUsage.enabled'].default).toBe(true);
});
