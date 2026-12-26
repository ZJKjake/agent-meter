const profileKey = require('node:crypto').createHash('sha256').update('/home/dev/.claude/settings.json').digest('hex');
const claudeCache = '/home/dev/.agentmeter/profiles/' + profileKey + '/claude-code-usage.json';
// Run only in a disposable Linux container, as its dedicated /home/dev user.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
assert.equal(process.platform, 'linux');
assert.equal(os.homedir(), '/home/dev');
assert.equal(process.env.AGENTMETER_DISPOSABLE_TEST, '1', 'Explicit disposable-test marker required');
for (const path of ['/home/dev/.local/bin/codex', '/home/dev/.claude/settings.json',
  claudeCache, '/home/dev/.agentmeter-single-test']) {
  assert(!fs.existsSync(path), 'Refusing to overwrite an existing tool, settings, cache or fixture');
}
fs.mkdirSync('/home/dev/.local/bin', { recursive: true });
fs.mkdirSync('/home/dev/.agentmeter', { recursive: true, mode: 0o700 });
fs.writeFileSync('/home/dev/.agentmeter-single-test', 'fixture only', { mode: 0o600, flag: 'wx' });
fs.writeFileSync('/home/dev/.agentmeter-fixture-mode', '23', { mode: 0o600 });
fs.writeFileSync('/home/dev/.local/bin/codex', `#!${process.execPath}
const fs = require('node:fs');
const mode = fs.readFileSync('/home/dev/.agentmeter-fixture-mode', 'utf8').trim();
if (mode === 'bad') { process.stdout.write('null\\n'); setInterval(() => {}, 1000); }
else require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const r = JSON.parse(line);
  if (r.method === 'initialize') process.stdout.write(JSON.stringify({ id: r.id, result: {} }) + '\\n');
  if (r.method === 'account/rateLimits/read') {
    fs.writeFileSync('/home/dev/.agentmeter-fixture-last-read', mode);
    process.stdout.write(JSON.stringify({ id: r.id, result: { rateLimits: { primary: {
      usedPercent: Number(mode), windowDurationMins: 300, resetsAt: 2000000000,
    } } } }) + '\\n');
  }
});
`, { mode: 0o700, flag: 'wx' });
fs.mkdirSync(require('node:path').dirname(claudeCache), { recursive: true, mode: 0o700 });
fs.writeFileSync(claudeCache, JSON.stringify({
  version: 1, provider: 'claude-code', state: 'rate-limits', updatedAt: new Date().toISOString(),
  windows: [
    { id: 'five-hour', usedPercentage: 61, resetAt: new Date(Date.now() + 18000000).toISOString() },
    { id: 'seven-day', usedPercentage: 37, resetAt: new Date(Date.now() + 604800000).toISOString() },
  ],
}), { mode: 0o600, flag: 'wx' });
