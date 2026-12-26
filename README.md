# AgentMeter

**0.1.6** adds independent provider refreshes, compact cards, profile-specific
Claude usage, and customizable status bar quotas. Install one extension on your
desktop to use it in both local and SSH windows.

AgentMeter shows your **remaining** Cursor, Claude Code, and Codex quotas in
VS Code and Cursor, across local and SSH workspaces. It never combines unrelated
provider limits into one misleading score.

A typical status bar shows the tightest current limit for each active provider.

```text
◌ AgentMeter · Cursor 81% · Claude Code 32% (5-hour) · Codex 75%
```

Click the status bar to open the dashboard. Results appear independently.
AgentMeter checks all providers every five minutes by default. Focus changes
trigger a refresh with a 15-second cooldown. Waiting and temporarily unavailable
providers retry after 30 seconds, then 1, 2 and 4 minutes, bounded by the
regular refresh schedule. Local Claude cache changes trigger a separate check.

### Customize the dashboard

Use the sliders button or **AgentMeter: Customize Dashboard**. All preferences
apply across workspaces.

| Setting | Effect |
| --- | --- |
| `compact` | Compact cards by default. Turn off for larger text and fuller labels. |
| `pinnedProvider` / `hiddenProviders` | Pin a provider or hide selected cards and alerts. Hiding changes the display only. |
| `statusBar.activeOnly` | Show only providers with unexpired readings by default. |
| `statusBar.providers` | Pick the tools shown in the status bar. |
| `statusBar.cursor`, `statusBar.claude-code`, `statusBar.codex` | Prefer a pool or window. If unavailable, show the tightest current limit. |
| `lowQuotaThreshold` | Set a remaining percentage from 1 to 100 for a low-quota alert. Zero turns alerts off. |
| `showPace` | Enable an estimate of percentage points consumed per hour and whether the current pace could exhaust the quota before reset. Off by default. |

Settings use the `agentmeter.` prefix in settings.json. Estimates use at least
three distinct readings spanning ten minutes within the last hour, in the same
quota window. They assume a steady pace. History stays in this editor window's
memory. **Diagnostics** shows where each provider was checked, its status and
the check time. Select a provider to retry it individually.

During a temporary failure, a recent reading stays visible for up to 30 minutes
in the same window, explicitly labeled **Last known** with its original timestamp.
It describes the previous connection, not a confirmed current account reading.
Fresh data replaces it automatically. Sign-out, setup changes, an empty response,
or switching collection hosts clears that history. History stays in memory and
is not restored after restarting the extension.

## Provider support

- **Cursor personal plans:** automatically enabled private adapter. It reads
  the signed-in desktop Cursor session read-only and requests usage directly
  from Cursor. An explicit opt-out is respected. Cursor does not publish a
  stable personal usage API, so plan and API compatibility can change.
- **Claude Code:** automatically connects the official status line on the
  active machine when the CLI is present, preserving an existing formatter and
  unrelated settings. Five-hour and seven-day limits appear when Claude sends
  them. Before the first update, the card says **Waiting for usage**.
- **Codex:** the Codex app-server on the active workspace machine reports the general rate limit's
  windows. Model-specific limits are read but not shown. Authentication
  remains owned by the Codex CLI.

A fresh installation never displays sample usage. Providers explicitly show
`Connected`, `Setup required`, `Sign-in required`, `Unsupported`,
`Waiting for usage`, `Unavailable`, `Stale data`, or `Mock/development data`. Missing or broken
integrations display `—` rather than zero or a guessed value.

## Local and remote workspaces

Install **AgentMeter** once. The editor places the dashboard on your desktop.
An existing SSH installation can move the same package to the desktop
without downloading a companion extension. Local collectors run there. In a remote window, AgentMeter runs independent provider checks through
the editor's existing terminal connection and reads the sanitized results through
the editor's filesystem API. Each short-lived check uses a hidden terminal and
requires no second extension, additional SSH login, or forwarded port.

- **Cursor** always uses the desktop Cursor session, including in remote windows.
- **Claude Code and Codex** use the account on the active workspace machine:
  your computer in a local window, or the SSH/remote machine in a remote window.
  Remote windows skip unused desktop Claude and Codex collection.
- There is always one card per tool. Quotas match when both machines use the
  same account; separate accounts are never combined or substituted for each other.
- A remote provider that needs sign-in or setup shows that state, rather than
  displaying a different local account's usage.
- Setup buttons and Command Palette commands automatically configure the active
  workspace's provider. Cursor setup always stays on the desktop.

Provider authentication stays with the tools: sign in to Cursor on the desktop,
and to Claude Code and Codex on the machine where you run them. AgentMeter
connects the available integrations automatically. It cannot create a provider
account or report quotas that the provider does not expose. Claude subscription
limits generally arrive after the first API response in an eligible session.
Browser-only editors without a local Node extension host cannot run this extension.

### Validation and compatibility

For 0.1.6, automated checks cover quota expiry, partial responses, selective
refreshes, profile separation and reversible setup. The following editor and
SSH results are specific to the **previous 0.1.5 release**.

The 0.1.5 runtime passed installed-package checks on 2026-09-16 in macOS
Cursor 3.19.13:

- Fresh local installation, fresh Linux SSH installation, and SSH with no folder open.
- macOS SSH with live Codex usage, both with a folder and in an empty remote window.
- Automatic migration from a remote 0.1.4 installation to the desktop.
- Activation and usage collection after removing AgentMeter Local from the test profile.
- Automatic remote Claude setup that preserves an existing formatter, executes
  the shipped bridge, and displays sanitized usage in the dashboard. Later user
  edits to its command are preserved when usage refreshes.
- Recovery from both a stalled SSH connection and a fully restarted server.
  The restart test restored an untitled document and remote-file edits with
  exact contents and unsaved-tab flags, then collected the new remote reading
  automatically after one editor reload.

The remote checks use a real SSH connection to a disposable Linux host, with
synthetic Claude/Codex responses. They verify transport and integration behavior,
not every provider subscription. Live desktop Codex and desktop Cursor / Linux
SSH Codex paths have also been exercised. The latter uses the packaged runtime
under a temporary development identity in a signed-in Cursor profile; installed
production-ID checks run separately. Live Claude subscription data and a
visual inspection inside Cursor were not verified in these checks. The production dashboard
HTML has passed separate Chromium render checks in dark and light themes at
280, 380, and 560 pixel sidebar widths, including refresh, waiting, and history
recovery states. Those screenshots do not replace checking the editor itself.

Installed-package activation and the terminal metadata API also passed in
VS Code 1.93.0 (the minimum supported version), VS Code 1.136.1, and Cursor
on macOS, including with automatic terminal shell integration disabled.
These checks verify API behavior, not native Windows execution or visual layout.

The remote collector requires a trusted workspace. POSIX hosts use `/bin/sh`
and can reuse the editor's Node runtime on Linux and macOS. Windows hosts use
PowerShell, a directory created with an owner-only ACL, and the editor's public
terminal shell-integration API. This API requires VS Code 1.93 or later.
A folder does not need to be open. A filesystem ownership check verifies the
collector reached the intended remote machine before it reads accounts or
changes provider settings.

**Windows SSH transport is implemented but still requires a real Windows host
acceptance test.** Windows desktop, WSL, Dev Containers, Codespaces, SSH in the
minimum editor version, and managed corporate policies still need end-to-end
validation. Cursor collection
needs either the editor's `node:sqlite` support or an available SQLite CLI.
Windows startup, request isolation, timeout, cleanup, and Claude command handling
have automated coverage. PowerShell execution on macOS and simulated Windows
APIs do not replace a Windows operating-system test. Native tests for Windows
PowerShell and PowerShell 7 are prepared in CI; both are skipped on this Mac.

An offline provider or disconnected editor cannot supply live usage. AgentMeter
retains clearly labeled recent readings while its extension host remains active.
If the editor restarts that host during an SSH interruption, in-memory history is
cleared and collection starts again when the editor connection is available.
If a previously working remote filesystem remains canceled across repeated
retries, AgentMeter uses the editor's normal reload to reconnect. The recovery
attempt is limited to once per ten minutes and can be disabled with
`agentmeter.remote.autoReconnect`. Provider errors do not trigger editor reloads.

0.1.5 has no AgentMeter Local dependency. Existing editors may retain the old
helper, which 0.1.5 ignores. Keep the published 0.1.4 helper available for users
still running 0.1.4; deleting it would break their dependency. It can be deprecated
while remaining downloadable, and 0.1.5 users can remove their installed old helper.

## Remaining-percentage semantics

All AgentMeter presentation surfaces show remaining percentage:

```text
remaining percentage = 100 - used percentage
```

For example, Cursor reporting `19%` used becomes `81% remaining`. The same
normalized value is used by the status bar, sidebar progress bars, tooltips,
and provider details. The sidebar can still display multiple independent
windows; AgentMeter does not average them.

Cursor displays the separate pools it reports. The combined total is a
fallback only when neither pool is available. Codex displays the current
general-plan windows, which can vary by account. If only a model-specific
limit is supplied, the overall figure stays blank. Claude Code displays the
current five-hour and seven-day windows when supplied.

By default the tightest current quota leads. The status bar names the selected
window when several durations are present. Percentages are rounded for display.
A positive balance below 1% appears as **<1%**. Only a true zero triggers an
exhaustion warning. The warning color reflects the tightest live limit even
when you have selected a different status bar window.

Time labels update every minute without a provider request. Hover over a reset
to see the exact local time. On reset AgentMeter retires the reading and
refreshes the affected provider. Old readings can remain visible as historical
context. The status bar omits expired balances. Claude readings with no reset
time expire after 15 minutes.

## Configure providers

Available integrations connect automatically. Provider-specific controls remain
on cards that need attention. The Command Palette also offers
`AgentMeter: Configure Providers` for manual configuration.

### Cursor personal usage (experimental/private)

The adapter is enabled by default; an existing disabled setting is preserved.
Use `AgentMeter: Configure Cursor (Experimental)` to disable or re-enable it.
When enabled, the adapter:

- opens Cursor's local `state.vscdb` database read-only;
- reads only `cursorAuth/accessToken` for the duration of a refresh;
- sends that token only to `https://api2.cursor.sh` over HTTPS;
- never writes, caches, logs, or uploads the token elsewhere;
- strictly validates Cursor's response and falls back to `—` if the private
  endpoint or schema changes.

Cursor currently exposes separate Cursor Models and Other Models pools, and
both appear in the sidebar. The tighter of the two pools leads by default. Cursor's `totalPercentUsed` roll-up is not shown as a
third bar, because it summarizes the two pools rather than adding a new one. This adapter is not an official Cursor
API integration and can stop working without notice. Disable it at any time by
running the same configuration command.

### Claude Code

AgentMeter installs a stable bridge at `~/.agentmeter/claude-statusline-bridge.js`
on the active machine. Automatic setup preserves an existing status-line command
by forwarding its input and output, along with padding and other settings. It
honors `CLAUDE_CONFIG_DIR`, leaves invalid or explicitly disabled settings alone,
and respects removal of a previously managed status line. Disable automatic setup
with `agentmeter.claude.autoConfigure`. This stops future setup checks.
To undo an installation, run **AgentMeter: Restore Previous Claude Code Status
Line** on the active machine. It restores the saved formatter, keeps unrelated
edits and pauses automatic setup for that profile. If the status line has
changed since installation, the command leaves it alone. Use manual setup to
reconnect.

Automatic setup backs up an existing settings file before the first change.
Both setup modes skip linked settings files. If you manage dotfiles, review
the status line in your dotfiles manager before using a regular settings file.
Backups live beside the original settings file. A private restore record under
`~/.agentmeter` holds the original status line for each configuration.

Claude applies status-line settings without requiring a restart. Usage appears
when Claude next supplies a status update. If manual repair is needed,
`AgentMeter: Configure Claude Code` asks before replacing an existing status line
and creates a timestamped backup.

Claude sends its official status-line JSON to the bridge through stdin. The
bridge stores only rate-limit percentages, reset timestamps, and a cache
timestamp in `~/.agentmeter/profiles/<profile-key>/claude-code-usage.json`.
Each key is derived from the active settings path. After upgrading from
0.1.5 the old shared cache is ignored. Wait for a fresh status update. If
automatic setup is disabled, run **AgentMeter: Configure Claude Code** once
to install the new bridge. Separate profiles require separate
`CLAUDE_CONFIG_DIR` values visible to the editor and the CLI. Session IDs, transcript
paths, project paths, prompts, and credentials are discarded. Old cache data
is visibly marked stale.

### Codex

Install the Codex CLI and run `codex login`, then refresh AgentMeter. AgentMeter
starts `codex app-server --stdio` on each applicable machine, reads the documented rate-limit
response, and closes the process. It never reads or stores Codex credentials.

## Privacy and security

AgentMeter has no telemetry, analytics, account backend, or third-party data
service. In remote windows, normalized usage values and provider status travel through
the editor connection. Credentials stay on the machine that owns them. Claude
also writes the sanitized cache described above.

- No publishing, provider, or session token is included in logs.
- No mock collector is wired into production.
- Cursor's private adapter is read-only, HTTPS-only, can be disabled, and is host-locked to
  `api2.cursor.sh`.
- Claude and Codex authentication remain owned by the tools on the machine where they run.
- Webview content uses a restrictive Content Security Policy and escaped
  provider data.

## Development

Requirements: Node.js 22 and VS Code 1.93+.

```bash
npm ci
npm run build
npm test
npm run package
```

Press `F5` in VS Code to launch an Extension Development Host. The production
dependency wiring is in `src/extension.ts`. Development-only mock collectors
remain available for isolated tests and previews, but are labeled
`Mock/development data` and are never imported by production wiring.

The code is organized around a provider-independent usage model:

```text
src/
├── application/       Dashboard use cases and normalization
├── domain/            Usage records, provider states, and view models
├── infrastructure/
│   ├── claude/        Claude status-line bridge, cache, and settings
│   ├── collectors/    Cursor, Claude Code, and Codex collectors
│   └── usage/         Collector repository and development-only mocks
├── presentation/      Status bar and sidebar UI
└── extension.ts       Production activation and provider setup commands
```

## Install a local build

Install a local build in Cursor:

```bash
cursor --install-extension ./agentmeter-0.1.6.vsix
```

`npm run package` produces one VSIX. Test with an isolated editor profile before
replacing an existing installation. After CI passes, `npm run publish:open-vsx`
packages and publishes only `zjkjake.agentmeter`. It requires `OVSX_PAT` in the
terminal environment; the token is excluded from the packaging subprocess.
