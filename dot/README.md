# Dot

Dot is a Prism desktop-automation plugin backed by the native ChatGPT Dot main conversation. Dot and Codex use the same Hub-managed ChatGPT window. Dot verifies its room before sending messages or reading history.

The manifest targets Hub 0.1.24 or later and Node 22.13.1 through 22.x. The shared desktop host helper is staged in `shared/desktop-host.cjs` when packaging the plugin.

Run `npm ci && npm test` for the adapter, renderer and protocol checks.

The plugin exposes one pinned conversation. Its durable delivery ledger prevents replaying a Prism message ID after a submit attempt, including across process restarts.

Messages may include local files, images, or attachments without text. Files use CDP disk-backed transport and the bound native composer's paste event, preserving supplied names and MIME metadata. Each file follows the Hub 100 MiB cap; Dot applies its native account and upload limits. Sending waits for every native upload to complete and confirms the exact uploaded file IDs with the native message receipt. Existing native attachment drafts block import; pre-submit cleanup removes only this operation's uploads.

On macOS an eligible send checks the online displays. If all are asleep, Dot requests a brief wake with `caffeinate -u -t 5` and checks for an awake display before editing the composer. A failed wake leaves the message unsubmitted. When display status is unknown, Dot keeps its normal send path without requesting a wake. The five seconds limit the power assertion. macOS controls when the display sleeps again.

Selection, history reads and background polling never request a wake. This does not unlock macOS or change Hub power settings. After waking, Dot rechecks the managed window and conversation, then uses the same single-submit and native receipt checks as an awake send.
