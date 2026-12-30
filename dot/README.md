# Dot

Dot is a Prism desktop-automation plugin backed by the native ChatGPT Dot main conversation. Dot and Codex use the same Hub-managed ChatGPT window. Dot verifies its room before sending messages or reading history.

The manifest targets Hub 0.1.24 or later and Node 22.13.1 through 22.x. The shared desktop host helper is staged in `shared/desktop-host.cjs` when packaging the plugin.

Run `npm ci && npm test` for the adapter, renderer and protocol checks.

The plugin exposes one pinned conversation. Its durable delivery ledger prevents replaying a Prism message ID after a submit attempt, including across process restarts.

Messages may include local files, images, or attachments without text. Files use CDP disk-backed transport and the bound native composer's paste event, preserving supplied names and MIME metadata. Each file follows the Hub 100 MiB cap; Dot applies its native account and upload limits. Sending waits for every native upload to complete and confirms the exact uploaded file IDs with the native message receipt. Existing native attachment drafts block import; pre-submit cleanup removes only this operation's uploads.

On macOS an eligible send checks the online displays. If all are asleep, Dot requests a brief wake with `caffeinate -u -t 5` and checks for an awake display before editing the composer. A failed wake leaves the message unsubmitted. When display status is unknown, Dot keeps its normal send path without requesting a wake. The five seconds limit the power assertion. macOS controls when the display sleeps again.

Selection, history reads and background polling never request a wake. This does not unlock macOS or change Hub power settings. After waking, Dot rechecks the managed window and conversation, then uses the same single-submit and native receipt checks as an awake send.

## Windows x64 setup

Use the Microsoft Store desktop package `OpenAI.Codex_2p2nqsd0c76g0` with `app\ChatGPT.exe`. The Hub must support Windows shared windows. The manifest's `min_hub_version` specifies the protocol baseline only. When Codex is enabled, install its matching companion build with Windows desktop locking before binding Dot.

1. Save any desktop draft. In Hub, use the managed desktop profile and sign in to the account with access to Dot.
2. Bind Dot from the local Hub card. Enable remote access for Dot only if needed. Codex remote access can stay off.
3. Open the single Dot main conversation in Panel. If the desktop is busy or has an unsent draft, finish that operation locally before retrying.

On Windows, some native replies lack a reply link. The plugin verifies the original user message and the Dot sender, waits for typing to finish, and requires one stable reply across two idle snapshots. Conflicting messages or a changed target disable this fallback. History retains attachment names and types without copying temporary download URLs.

## Packaging

`Build Dot plugin` creates `.tar.gz` archives for `macos-arm64`, `macos-x64` and `windows-x64`, plus a Registry descriptor. The Windows job runs on `windows-2022` with Node 22.23.1. The workflow leaves publication and version changes to the release process.

To build the Windows plugin locally on Windows x64, use PowerShell and Node 22.23.1 (the Hub supplies Node at runtime):

```powershell
npm ci --prefix dot --registry=https://registry.npmmirror.com/
node --test test/release_packaging.test.js
npm test --prefix dot
$env:PRISM_PLATFORM = "windows-x64"
node scripts/verify-release.mjs dot
npm prune --omit=dev --prefix dot
$staged = node scripts/stage-release.mjs dot
node scripts/smoke-dot-release.mjs $staged
$archive = "$staged.tar.gz"
tar -C $staged -czf $archive .
$unpacked = Join-Path $env:TEMP ([guid]::NewGuid().ToString())
New-Item -ItemType Directory $unpacked | Out-Null
tar -xzf $archive -C $unpacked
node scripts/smoke-dot-release.mjs $unpacked
Remove-Item -Recurse -Force $unpacked
```

The final file is `release/dot-<manifest-version>-windows-x64.tar.gz`. Keep the manifest and entry point at the archive root. The offline smoke check isolates the user's home and verifies startup plus `adapter.probe` with `available=false`. Live validation requires a Windows machine with a bound desktop window.

For Registry delivery, collect exactly the three matching-version archives into `release-artifacts/`, then run:

```sh
node scripts/create-release-metadata.mjs release-artifacts dot
```

This requires the Windows archive, calculates SHA-256 and size for each archive, and writes the descriptor alongside them. Upload the three archives and descriptor together through the normal Registry release process after the compatible Hub and live Windows checks are ready. Do not use the root Codex `v*` release workflow to publish Dot.
