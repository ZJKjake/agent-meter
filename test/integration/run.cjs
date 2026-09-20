// Use a UI-host test driver. Reports must stay on the desktop under ignored out/.
const path = require('node:path');
const { run } = require('./singlePackage.cjs');

exports.run = async function (options = {}) {
  const expected = { ...options.expected };
  for (const key of options.requireAvailable ?? []) {
    const [location, tool] = key.split(':');
    expected[tool] = { ...expected[tool], location, state: 'available' };
  }
  for (const [key, state] of Object.entries(options.requireStates ?? {})) {
    const [location, tool] = key.split(':');
    expected[tool] = { ...expected[tool], location, state };
  }
  const result = await run({ ...options, expected,
    reportPath: options.reportPath ?? process.env.AGENTMETER_TEST_REPORT ??
      path.resolve(__dirname, '../../out/integration/report.json'),
    dataProvenance: options.dataProvenance ?? 'Unspecified; activation alone does not prove live provider coverage',
  });
  if (options.requirePackagedPath && !result.packagedPathDetected) {
    throw new Error('Load an installed VSIX to validate packaged activation.');
  }
  if (!result.passed) { throw new Error(result.error); }
  return result;
};
