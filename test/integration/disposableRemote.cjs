// UI-host entry point for the controlled Linux SSH scenarios.
const path = require('node:path');
exports.activate = () => require('./singlePackageScenarios.cjs').run({
  reportPath: process.env.AGENTMETER_TEST_REPORT ??
    path.resolve(__dirname, '../../out/integration/remote-scenarios.json'),
});
