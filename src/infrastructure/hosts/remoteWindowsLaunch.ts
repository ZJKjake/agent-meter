import { RemoteRequest, parseRemoteRequest } from './remoteWorkerProtocol';

/** Convert terminal metadata to a path on the known remote filesystem. */
export function getWindowsRunPath(path: string, request: RemoteRequest): string {
  parseRemoteRequest(request);
  const normalized = path.replace(/\\/g, '/');
  if (!/^\/?[a-z]:\//i.test(normalized) || /[\x00-\x1f\x7f]/.test(normalized) ||
      normalized.split('/').some((part) => part === '.' || part === '..') ||
      !normalized.endsWith(`/agentmeter-${request.id}`)) {
    throw new Error('Invalid AgentMeter remote directory.');
  }
  return normalized.startsWith('/') ? normalized : '/' + normalized;
}

/** Small fixed launcher; provider requests and the full worker travel over remote fs. */
export function buildWindowsWorkerLaunch(request: RemoteRequest, shell: string | undefined) {
  parseRemoteRequest(request);
  const bootstrap = [
    "const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');",
    "if(process.platform!=='win32')process.exit(75);",
    "const dir=process.env.AGENTMETER_RUN_DIRECTORY,id=process.env.AGENTMETER_RUN_ID;",
    "delete process.env.AGENTMETER_RUN_DIRECTORY;delete process.env.AGENTMETER_RUN_ID;",
    "if(!/^[0-9a-f-]{36}$/.test(id)||path.basename(dir)!=='agentmeter-'+id)process.exit(75);",
    "if(fs.readFileSync(path.join(dir,'owner'),'utf8')!==id)process.exit(75);",
    "const deadline=setTimeout(()=>process.exit(1),20000);",
    "const escape=s=>s.replace(/[\\x00-\\x20;\\\\]/g,c=>'\\\\x'+c.charCodeAt(0).toString(16).padStart(2,'0'));",
    // Public shell-integration metadata gives the UI a remote temp path without
    // reading terminal output, opening a port, or assuming C:\\Users layout.
    "process.stdout.write('\\x1b]633;P;IsWindows=True\\x07\\x1b]633;P;Cwd='+escape(dir.replace(/\\\\/g,'/'))+'\\x07\\x1b]633;A\\x07\\x1b]633;B\\x07');",
    "const read=(name,max)=>{const p=path.join(dir,name);if(fs.statSync(p).size>max)throw Error();const b=fs.readFileSync(p);if(b.length>max)throw Error();return b;};",
    "const poll=setInterval(async()=>{",
    "if(!fs.existsSync(path.join(dir,'ready')))return;clearInterval(poll);",
    "try{if(read('ready',36).toString()!==id)throw Error();",
    "const input=JSON.parse(read('request.json',192*1024).toString());",
    "const source=read('worker.cjs',90*1024);",
    "if(input.request.id!==id||crypto.createHash('sha256').update(source).digest('hex')!==input.workerSha256)throw Error();",
    "await require(path.join(dir,'worker.cjs')).runRemoteRequest(input.request,dir);",
    "}catch{process.exitCode=1;}finally{clearTimeout(deadline);}},50);",
  ].join('');
  const script = [
    "$ErrorActionPreference = 'Stop'",
    'try {',
    "  if ([Environment]::OSVersion.Platform -ne 'Win32NT') { exit 75 }",
    "  $amId = $env:AGENTMETER_RUN_ID",
    "  if ($amId -notmatch '^[0-9a-f-]{36}$') { exit 75 }",
    "  $amRuntime = $null",
    '  $amParentId = $PID',
    '  for ($amDepth = 0; $amDepth -lt 8 -and $amParentId -gt 0; $amDepth++) {',
    '    try { $amParent = Get-CimInstance Win32_Process -Filter ("ProcessId = " + $amParentId) -ErrorAction Stop } catch { break }',
    "    if ($amParent.ExecutablePath -and [IO.Path]::GetFileName($amParent.ExecutablePath) -eq 'node.exe') { $amRuntime = $amParent.ExecutablePath; break }",
    '    $amParentId = $amParent.ParentProcessId',
    '  }',
    "  if (-not $amRuntime) { $amRuntime = (Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source }",
    '  if (-not $amRuntime) { exit 71 }',
    "  $amDirectory = [IO.Path]::Combine([IO.Path]::GetTempPath(), 'agentmeter-' + $amId)",
    '  if (Test-Path -LiteralPath $amDirectory) { exit 75 }',
    // Set the owner-only ACL as part of directory creation, before writing code
    // or sanitized usage. PowerShell 5.1 and 7 expose different .NET overloads.
    '  $amSid = [Security.Principal.WindowsIdentity]::GetCurrent().User',
    '  $amAcl = [Security.AccessControl.DirectorySecurity]::new()',
    '  $amAcl.SetOwner($amSid)',
    '  $amAcl.SetAccessRuleProtection($true, $false)',
    "  $amAcl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($amSid, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow'))",
    "  if ($PSVersionTable.PSEdition -eq 'Core') { [IO.FileSystemAclExtensions]::CreateDirectory($amAcl, $amDirectory) | Out-Null }",
    '  else { [IO.Directory]::CreateDirectory($amDirectory, $amAcl) | Out-Null }',
    '  $amUtf8 = [Text.UTF8Encoding]::new($false)',
    "  [IO.File]::WriteAllText([IO.Path]::Combine($amDirectory, 'owner'), $amId, $amUtf8)",
    "  $amBootstrap = [IO.Path]::Combine($amDirectory, 'bootstrap.cjs')",
    `  [IO.File]::WriteAllBytes($amBootstrap, [Convert]::FromBase64String('${Buffer.from(bootstrap).toString('base64')}'))`,
    '  $env:AGENTMETER_RUN_DIRECTORY = $amDirectory',
    '  & $amRuntime $amBootstrap',
    '  exit $LASTEXITCODE',
    '} catch { exit 1 }',
  ].join('\n');
  return {
    shellPath: shell && /(?:^|[\\/])(?:powershell|pwsh)\.exe$/i.test(shell) ? shell : 'powershell.exe',
    shellArgs: ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    env: { AGENTMETER_RUN_ID: request.id },
  };
}
