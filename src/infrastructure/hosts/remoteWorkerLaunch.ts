import { RemoteRequest, parseRemoteRequest } from './remoteWorkerProtocol';

export function getRemoteRunPath(request: RemoteRequest): string {
  return `/tmp/agentmeter-${parseRemoteRequest(request).id}`;
}

export function getRemoteProbePath(request: RemoteRequest): string {
  return `${getRemoteRunPath(request)}.probe`;
}

/** Fixed shell program. Request values never become executable shell text. */
export function buildRemoteWorkerLaunch(source: string, request: RemoteRequest) {
  parseRemoteRequest(request);
  if (Buffer.byteLength(source) > 90 * 1024) {
    throw new Error('AgentMeter worker exceeds the transport size limit.');
  }
  const bootstrap = [
    "const fs = require('node:fs');",
    "const req = JSON.parse(process.env.AGENTMETER_WORKER_REQUEST);",
    "const source = Buffer.from(process.env.AGENTMETER_WORKER_SOURCE, 'base64');",
    "delete process.env.AGENTMETER_WORKER_REQUEST; delete process.env.AGENTMETER_WORKER_SOURCE;",
    "if (!/^[0-9a-f-]{36}$/.test(req.id)) process.exit(1);",
    "const dir = '/tmp/agentmeter-' + req.id;",
    // The desktop writes this through the remote filesystem first. If the
    // editor misroutes a terminal, stop before reading accounts or settings.
    "try { if (fs.readFileSync(dir + '.probe', 'utf8') !== req.id) process.exit(75); } catch { process.exit(75); }",
    "fs.unlinkSync(dir + '.probe');",
    "fs.mkdirSync(dir, {mode:0o700});",
    "fs.writeFileSync(dir + '/owner', req.id, {mode:0o600, flag:'wx'});",
    "fs.writeFileSync(dir + '/worker.cjs', source, {mode:0o600, flag:'wx'});",
    "require(dir + '/worker.cjs').runRemoteRequest(req, dir).catch(() => {process.exitCode=1;});",
  ].join('');
  return {
    shellPath: '/bin/sh',
    shellArgs: ['-c', [
      'set -eu',
      'umask 077',
      'am_runtime=""',
      // Linux pty hosts are already running a compatible Node. This also works
      // when the user's shell has no Node in PATH; no editor install paths are assumed.
      'if [ -r "/proc/$PPID/exe" ]; then',
      '  am_parent=$(readlink "/proc/$PPID/exe" 2>/dev/null || true)',
      '  case "$am_parent" in */node|*/nodejs) am_runtime="/proc/$PPID/exe" ;; esac',
      'fi',
      // macOS remote hosts have no /proc. Their pty host still identifies the
      // editor's bundled Node, even when the interactive PATH has no Node.
      'if [ -z "$am_runtime" ] && command -v ps >/dev/null 2>&1; then',
      '  am_parent=$(ps -ww -p "$PPID" -o comm= 2>/dev/null || true)',
      '  case "$am_parent" in /*/node|/*/nodejs) [ ! -x "$am_parent" ] || am_runtime="$am_parent" ;; esac',
      'fi',
      'if [ -z "$am_runtime" ]; then am_runtime=$(command -v node || command -v nodejs || true); fi',
      '[ -n "$am_runtime" ] || exit 71',
      `exec "$am_runtime" -e '${bootstrap.replace(/'/g, `'\\''`)}'`,
    ].join('\n')],
    env: {
      AGENTMETER_WORKER_SOURCE: Buffer.from(source).toString('base64'),
      AGENTMETER_WORKER_REQUEST: JSON.stringify(request),
    },
  };
}
