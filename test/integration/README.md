# Single-extension editor checks

Run `npm test` and `npm run package`. The package command creates one main VSIX;
`.vscode/launch.json` starts only AgentMeter, in the UI extension host.
The manifest and package guards reject both extension dependencies and extension
packs, so neither mechanism can silently add a second extension download.

On Windows, `test/windowsNative.test.ts` also executes the real Windows PowerShell
launcher and, when installed, PowerShell 7. It checks owner-only directory ACLs,
parent Node discovery without Node in PATH, paths containing spaces, Unicode and
shell punctuation, and a round trip through the production worker with isolated
Claude settings. These tests are skipped on other operating systems. Passing
them establishes native bootstrap behavior, not a complete Windows SSH session.

For a fresh-install check, use an isolated editor user-data directory and
extensions directory. Install the main VSIX there, plus the editor's usual SSH
extension when testing SSH. Do not install AgentMeter Local. Disable automatic
extension updates in this disposable profile so the tested bytes stay fixed.

`singlePackage.cjs` runs inside a UI-host test driver. It checks the exact version,
activation, UI placement, lack of a companion dependency, lack of an installed
companion, exactly three unique provider cards, and any supplied provider states.
It records the loaded main bundle hash. For example:

```js
exports.activate = () => require('/path/to/agent-meter/test/integration/run.cjs').run({
  requirePackagedPath: true,
  requireAvailable: ['local:codex'],
  dataProvenance: 'Live signed-in desktop Codex account',
  reportPath: '/path/to/agent-meter/out/integration/local.json',
});
```

`editorCompatibility.cjs` is an `--extensionTestsPath` entry point for testing an
installed VSIX in an actual editor version. Use a minimal UI-host development
test driver to invoke it, set `AGENTMETER_TEST_REPORT` to an ignored report path,
and optionally set `AGENTMETER_EXPECT_EDITOR_VERSION`. It verifies activation,
one card per provider, no helper, and the terminal metadata API required by the
Windows transport. Its metadata test does not start a Windows operating system.
Keep editor user-data paths short (for example, `out/editor-user`): macOS limits
the Unix socket path length, even if the report directory can be longer.

For SSH, test both a remote folder and an empty remote window. Keep the driver
in the **UI** host. A terminal cwd with an empty remote authority can select the
local terminal backend; use a string cwd to target the active remote connection. Use
`workspace:codex` and `workspace:claude-code` for assertions. Cursor remains
`local:cursor`. Never force the production extension into the workspace host.
Loading a bundle through a development wrapper verifies its behavior, but does
not establish VSIX installation or marketplace availability. The
`packagedPathDetected` field checks the path only; record the installation method
separately. `allowInstalledCompanion` is reserved for upgrade checks, not clean
installation acceptance.

`singlePackageProbe.cjs` is a transport experiment. It launches harmless probes
using a hidden terminal and a task and verifies their output through
`workspace.fs`. A successful probe does not establish provider integration.

`singlePackageScenarios.cjs` requires the disposable Linux user `/home/dev` and
the marker `/home/dev/.agentmeter-single-test`. Create these fixtures with
`AGENTMETER_DISPOSABLE_TEST=1 node setupSinglePackageFixtures.cjs` inside a clean
Linux test container as that user. The setup refuses to overwrite existing tools,
settings, caches, or fixtures. It uses controlled Codex JSON-RPC
and Claude cache fixtures to verify remote account selection, retention after
malformed responses, recovery without manual refresh, and remote Claude setup.
It must never run on a normal user's host. Its readings are synthetic and are
labeled in every report. Reset the disposable fixtures before repeating it.

`singlePackageConnection.cjs` coordinates with a local runner through marker
files under its supplied output directory. After `ready-to-pause`, the runner
pauses only the disposable container and writes `paused`. After `ready-to-resume`,
it resumes that container, sets the fixture Codex mode to `55`, and writes
`resumed`. The test checks bounded waiting, last-known readings, and automatic
collection after the host responds again. The runner must always resume its
container in a `finally` block. This test covers a stalled connection; it does
not establish reconnect behavior after the editor's remote session is destroyed.

`automaticClaude.cjs` checks a fresh automatic integration against the same
strict disposable fixture. Prepare a fixture Claude CLI, an existing formatter
that prints `CUSTOM STATUS`, `statusLine.padding: 2`, `theme: "fixture-theme"`,
and no usage cache. It checks the waiting state without a setup command, preserves
the formatter, executes the shipped bridge with synthetic input, and verifies
that only normalized remote usage reaches the card.
It then adds a custom prefix to the managed command and verifies that refresh
preserves the edited settings and the formatter's output.

`singlePackageRecovery.cjs` supports an outer runner that interrupts the guarded
disposable container, restores it, and changes the Codex fixture from `55` to
`72`. Use `connectionKind` to distinguish a stall from a complete disconnect.
The runner writes `disconnected` and `reconnected` and must restore the container
in `finally`, even if the editor restarts or the driver stops. Run a destructive
connection test in an ordinary isolated editor profile with a separately installed
test driver: Extension Development Hosts can terminate their local extension host
when the remote host exits, which changes the test's behavior.

The 2026-09-16 full server-shutdown test passed with the installed package: the
last reading was retained within 18 seconds, one automatic reload recovered the
remote connection, and the new remote reading arrived without a manual refresh.
Both an untitled document and remote-file edits returned with exact contents and
unsaved-tab flags. Resolve the restored tabs for this check; Cursor can report
`TextDocument.isDirty: false` for a restored untitled model while its actual tab
is still dirty. Do not replace the restored editor with a new untitled document.

Fresh installations, remote 0.1.4 migration, helper removal, empty SSH windows,
and automatic Claude integration also passed installed-package checks with the
current runtime on 2026-09-16. Real macOS SSH checks passed with live Codex
usage, both with a folder and with an explicit zero-folder assertion.

Installed-package activation and the terminal metadata API passed in macOS
VS Code 1.93.0, VS Code 1.136.1, and Cursor (VS Code API version 1.128.0), with
automatic terminal shell integration disabled. This covers the minimum API
version locally; SSH in that editor version still needs separate acceptance.

Windows transport has request-isolation, lifecycle, path and bootstrap tests. Its metadata
path was checked through a real hidden SSH terminal, including spaces, an
apostrophe and Unicode. PowerShell syntax and the wrong-platform guard were
executed on macOS. These checks do not establish real Windows OS support;
Windows SSH acceptance and live Claude subscription coverage remain outstanding.

The production dashboard HTML was separately rendered in Chromium at three
sidebar widths in dark and light themes. Refresh, waiting without setup prompts,
and last-known-to-current transitions passed. Keep that distinct from a visual
inspection inside Cursor; desktop inspection was unavailable during validation.

Keep reports, screenshots, keys, and machine-specific notes under ignored `out/`.
Before release, also validate live subscriptions, network disconnect/reconnect,
supported operating systems, editor versions, and clean-registry upgrades from
the published two-package release. Unit tests and successful
packaging do not replace these checks.
