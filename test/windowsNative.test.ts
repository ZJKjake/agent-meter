import { describe, expect, it } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve, win32 } from 'node:path';
import { buildSync } from 'esbuild';
import { buildWindowsWorkerLaunch, getWindowsRunPath } from '../src/infrastructure/hosts/remoteWindowsLaunch';
import { decodeRemoteResult, RemoteRequest } from '../src/infrastructure/hosts/remoteWorkerProtocol';

function findPowerShell(name: string): string | undefined {
  if (process.platform !== 'win32') { return undefined; }
  const found = spawnSync('where.exe', [name], { encoding: 'utf8', windowsHide: true });
  return found.status === 0 ? found.stdout.trim().split(/\r?\n/)[0] : undefined;
}

// These are real Windows tests. A skipped test on macOS/Linux proves nothing
// about Windows, and is recorded separately from the portable protocol tests.
describe('native Windows collector startup', () => {
  for (const name of ['powershell.exe', 'pwsh.exe']) {
    const executable = findPowerShell(name);
    it.skipIf(!executable)(`runs the shipped launcher and worker through ${name}`, async () => {
      const parent = resolve('out/native-windows');
      await mkdir(parent, { recursive: true });
      const fixture = await mkdtemp(join(parent, "O'Brien 中文; "));
      const config = join(fixture, 'claude-config');
      await mkdir(config);
      const settings = '{"theme":"native-test","statusLine":{"type":"command","command":"echo existing"}}';
      await writeFile(join(config, 'settings.json'), settings);
      const request: RemoteRequest = { version: 1, id: randomUUID(), operation: 'inspect-claude', clientVersion: 'native-test' };
      const launch = buildWindowsWorkerLaunch(request, executable);
      const source = buildSync({ entryPoints: ['src/infrastructure/hosts/remoteWorker.ts'], bundle: true,
        platform: 'node', format: 'cjs', write: false }).outputFiles[0].text;
      const directory = join(fixture, 'agentmeter-' + request.id);
      // Remove Node from PATH: the production launcher must find the editor's
      // parent Node process instead of depending on an interactive shell setup.
      const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
      const child = spawn(launch.shellPath, launch.shellArgs, { windowsHide: true,
        env: { ...process.env, ...launch.env, TEMP: fixture, TMP: fixture,
          CLAUDE_CONFIG_DIR: config,
          PATH: [join(systemRoot, 'System32'), join(systemRoot, 'System32/WindowsPowerShell/v1.0')].join(';') },
        stdio: ['ignore', 'pipe', 'pipe'] });
      let output = '';
      const completed = new Promise<number | null>((done, fail) => {
        child.once('error', fail);
        child.once('close', done);
      });
      void completed.catch(() => undefined);
      try {
        await new Promise<void>((done, fail) => {
          const timer = setTimeout(() => fail(new Error('Windows collector did not announce its directory')), 15_000);
          const finish = (error?: Error) => { clearTimeout(timer); error ? fail(error) : done(); };
          child.stdout.setEncoding('utf8');
          child.stdout.on('data', (chunk: string) => {
            output += chunk;
            const match = /\x1b\]633;P;Cwd=([^\x07]+)\x07/.exec(output);
            if (!match) { return; }
            try {
              const announced = match[1].replace(/\\x([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
              expect(getWindowsRunPath(announced, request).toLowerCase())
                .toBe('/' + directory.replace(/\\/g, '/').toLowerCase());
              finish();
            } catch (error) { finish(error as Error); }
          });
          child.once('error', finish);
          child.once('exit', (code) => { if (!output.includes('633;P;Cwd=')) { finish(new Error(`Windows launcher exited before metadata: ${code}`)); } });
        });
        expect(await readFile(join(directory, 'owner'), 'utf8')).toBe(request.id);
        // Read the actual directory ACL using each runtime's .NET API. Report
        // the failing step without writing a local path or account SID to CI.
        const aclScript = `
$ErrorActionPreference = 'Stop'
$step = 'read directory permissions'
try {
  $directory = $env:AGENTMETER_NATIVE_DIRECTORY
  if ($PSVersionTable.PSEdition -eq 'Core') {
    $acl = [IO.FileSystemAclExtensions]::GetAccessControl([IO.DirectoryInfo]::new($directory))
  } else {
    $acl = [IO.Directory]::GetAccessControl($directory)
  }
  $step = 'check owner'
  $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
  $owner = $acl.GetOwner([Security.Principal.SecurityIdentifier])
  $step = 'check access rules'
  $rules = $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
  $onlyOwner = $true
  foreach ($rule in $rules) {
    if ($rule.IdentityReference.Value -ne $sid.Value -or $rule.AccessControlType -ne 'Allow') {
      $onlyOwner = $false
    }
  }
  $step = 'report permissions'
  ConvertTo-Json -Compress -InputObject @{
    protected = $acl.AreAccessRulesProtected
    owner = ($owner.Value -eq $sid.Value)
    private = $onlyOwner
    rules = $rules.Count
  }
} catch {
  [Console]::Error.WriteLine($step + ': ' + $_.Exception.GetType().Name)
  exit 1
}
`;
        const acl = spawnSync(executable!, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(aclScript, 'utf16le').toString('base64')],
          { encoding: 'utf8', windowsHide: true, timeout: 10_000, env: { ...process.env, AGENTMETER_NATIVE_DIRECTORY: directory } });
        if (acl.error) { throw acl.error; }
        expect(acl.status, `${name} permission check failed: ${acl.stderr.trim()}`).toBe(0);
        expect(JSON.parse(acl.stdout.trim())).toEqual({ protected: true, owner: true, private: true, rules: 1 });
        await writeFile(join(directory, 'worker.cjs'), source);
        await writeFile(join(directory, 'request.json'), JSON.stringify({ request,
          workerSha256: createHash('sha256').update(source).digest('hex') }));
        await writeFile(join(directory, 'ready'), request.id);
        expect(await completed).toBe(0);
        const result = decodeRemoteResult(JSON.parse(await readFile(join(directory, 'response.json'), 'utf8')), request);
        expect(result.operation).toBe('inspect-claude');
        expect(result).toMatchObject({ hasStatusLine: true });
        expect(await readFile(join(config, 'settings.json'), 'utf8')).toBe(settings);
      } finally {
        if (child.exitCode === null && child.pid) {
          spawnSync('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
          await completed.catch(() => undefined);
        }
        // Only this test's own private fixture is removed.
        expect(win32.dirname(directory)).toBe(fixture);
        await rm(fixture, { recursive: true, force: true });
      }
    }, 35_000);
  }
});
