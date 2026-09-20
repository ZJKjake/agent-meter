import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const {
  environmentWithoutPublishingToken,
}: {
  environmentWithoutPublishingToken: (
    environment: NodeJS.ProcessEnv,
  ) => NodeJS.ProcessEnv;
} = require('../scripts/publish-open-vsx.js');

describe('Open VSX publisher', () => {
  it('stops before packaging or publishing when the token is missing', () => {
    const result = spawnSync(process.execPath, [resolve('scripts/publish-open-vsx.js')], {
      encoding: 'utf8', env: environmentWithoutPublishingToken(), timeout: 5_000,
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr.trim()).toBe('OVSX_PAT is required to publish AgentMeter.');
  });

  it('removes the publishing token from the package environment', () => {
    const environment = environmentWithoutPublishingToken({
      PATH: '/usr/bin',
      OVSX_PAT: 'super-secret-token',
    });

    expect(environment).toEqual({ PATH: '/usr/bin' });
    expect(environment).not.toHaveProperty('OVSX_PAT');
  });
});
