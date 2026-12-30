"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const cdp = require("../codex_cdp");
const host = require("../shared/desktop-host.cjs");

const session = { PluginID: "codex", NativeThreadID: "11111111-1111-4111-8111-111111111111" };
const select = { session, action: "conversation.select" };
const drain = () => new Promise(resolve => setImmediate(resolve));
const hang = () => new Promise(() => {});

// Load a fresh adapter using entirely local fixtures. The real controller
// and lock never run, even if the developer's machine is already hosting Dot.
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prism-scheduler-"));
  const root = path.join(dir, ".codex");
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, "session_index.jsonl"), "");
  const previous = { ...process.env };
  Object.assign(process.env, {
    HOME: dir, USERPROFILE: dir, PRISM_CODEX_HOME: root, PRISM_CODEX_APP_PATH: __filename,
    PRISM_CODEX_APP_COMMAND: __filename,
  });
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const state = {
    shared: true,
    locks: [], calls: [], pending: [], selects: [], ready: [], locked: false, busy: false,
    writeRollout() {
      const sessions = path.join(root, "sessions");
      fs.mkdirSync(sessions, { recursive: true });
      fs.writeFileSync(path.join(sessions, "rollout-" + session.NativeThreadID + ".jsonl"), JSON.stringify({
        type: "event_msg", timestamp: new Date().toISOString(), payload: { type: "task_started", turn_id: "test" },
      }) + "\n");
    },
    diagnose: async () => ({ page: true, reachable: true }),
    async prepareHost(scope) {
      state.calls.push(scope);
      return { key: "verified" };
    },
    async ensureReady() {
      const scope = state.options.getDesktopContext();
      state.ready.push(scope);
      assert.equal(state.locked, true);
      assert.equal(scope.prepared.key, "verified");
    },
    async isThreadSelected() { return true; },
    async selectThread(id) { state.selects.push(id); return { selected: true }; },
    async currentThreadRuntimeState() { return {}; },
    async readInteractiveSurface() { return null; },
    async closedComposerControls() { return null; },
    async composerControlState() { return null; },
    async queuedMessageState() { return null; },
    async threadPinned() { return false; },
    async conversationHeaderMenuAvailable() { return false; },
    async close() {},
  };
  t.mock.method(cdp, "usesManagedSharedHost", () => state.shared);
  t.mock.method(cdp, "createCodexDesktopController", options => { state.options = options; return state; });
  t.mock.method(cdp, "diagnoseCodexMainPage", ctx => state.diagnose(ctx));
  t.mock.method(host, "withDesktopHostLock", async (operation, options) => {
    state.locks.push(options);
    if (state.busy && options.skipIfBusy) return;
    assert.equal(state.locked, false);
    state.locked = true;
    try { return await operation(); }
    finally { state.locked = false; }
  });
  const file = require.resolve("../index.js");
  delete require.cache[file];
  const { adapter } = require(file).__test;
  state.adapter = adapter;
  state.tick = async ms => { t.mock.timers.tick(ms); await drain(); };
  state.watch = async () => {
    const signal = new AbortController();
    const stream = adapter.subscribe(session, signal.signal);
    const first = stream.next();
    state.pending.push(async () => { signal.abort(); await first; await stream.return(); });
    await drain();
  };
  t.after(async () => {
    for (const done of state.pending) await done();
    await adapter.close();
    delete require.cache[file];
    for (const key of ["HOME", "USERPROFILE", "PRISM_CODEX_HOME", "PRISM_CODEX_APP_PATH", "PRISM_CODEX_APP_COMMAND"]) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return state;
}

test("Discover returns cooperation metadata while the longer Probe is still running", async t => {
  const s = fixture(t);
  const probes = [];
  s.diagnose = ctx => {
    const gate = Promise.withResolvers();
    probes.push({ ctx, gate });
    return gate.promise;
  };
  const discovery = s.adapter.discover();
  const probe = s.adapter.probe();
  await drain();
  await s.tick(500);
  const result = await discovery;
  assert.equal(result.Verified, false);
  assert.equal(result.SessionHints.desktop_host_coordination, host.desktopHostCoordination);
  assert.equal(result.SessionHints.desktop_host_lock_platform, process.platform);
  assert.equal(probes[0].ctx.signal.aborted, true);
  assert.equal(probes[1].ctx.signal.aborted, false);
  probes[1].gate.resolve({ page: true, reachable: true });
  assert.equal((await probe).Available, true);
  probes[0].gate.resolve({ page: true, reachable: true });
  s.diagnose = hang;
  const delayed = s.adapter.probe();
  await s.tick(1500);
  assert.equal((await delayed).Diagnostics.Code, "host_timeout");
  assert.equal(s.locks.length, 0);
});

test("host conflict neither suggests restart nor leaks native error details", async t => {
  const s = fixture(t);
  s.diagnose = async () => ({ page: false, reachable: true, reason: "workspace_ambiguous" });
  const diagnostic = (await s.adapter.probe()).Diagnostics;
  assert.equal(diagnostic.Code, "workspace_ambiguous");
  assert.deepEqual(diagnostic.Actions, ["recheck"]);
  s.diagnose = async () => { throw new Error("sensitive-path"); };
  const result = await s.adapter.discover();
  assert.equal(result.Verified, false);
  assert.doesNotMatch(result.Detail, /sensitive-path/);
  assert.equal(result.SessionHints.desktop_host_coordination, host.desktopHostCoordination);
});

test("history and status reads do not wait for the desktop when discovery is offline", async t => {
  const s = fixture(t);
  s.diagnose = hang;
  s.prepareHost = hang;
  assert.deepEqual(await s.adapter.readHistory(session, 1), []);
  assert.equal((await s.adapter.readStatus(session)).available, false);
  s.writeRollout();
  assert.equal((await s.adapter.readStatus(session)).status, "running");
  assert.equal(s.ready.length, 0);
  assert.equal(s.locks.length, 0);
});

test("shared status consumes a verified approval until Dot takes the foreground", async t => {
  const s = fixture(t);
  s.writeRollout();
  s.currentThreadRuntimeState = async () => ({
    current_thread_id: session.NativeThreadID, waiting_approval: true, primary_action: "approval",
  });
  await s.watch();
  const status = await s.adapter.readStatus(session);
  assert.equal(status.status, "waiting_approval");
  assert.equal(status.approval_blocked, true);
  assert.equal(status.primary_action, "approval");
  assert.equal(s.ready.length, 1);
  s.ensureReady = async () => { throw Object.assign(new Error("Dot"), { code: "desktop_agent_foreground" }); };
  await s.tick(900);
  assert.equal((await s.adapter.readStatus(session)).status, "running");
  assert.equal(s.locks.length, 2);
});

test("standalone status continues to read the live desktop", async t => {
  const s = fixture(t);
  s.shared = false;
  s.writeRollout();
  s.ensureReady = async () => {};
  s.currentThreadRuntimeState = async () => ({ current_thread_id: session.NativeThreadID, waiting_approval: true });
  assert.equal((await s.adapter.readStatus(session)).status, "waiting_approval");
});

test("Windows and macOS coordinate UI work before Dot creates its first lease", async t => {
  if (!["darwin", "win32"].includes(process.platform)) return t.skip("shared desktop platforms");
  const s = fixture(t);
  s.shared = false;
  const sentinel = new Error("test stops before touching the actual desktop");
  s.ensureReady = async () => { assert.equal(s.locked, true); throw sentinel; };
  await assert.rejects(s.adapter.controlSession(select), error => error === sentinel);
  assert.equal(s.locks.length, 1);
  assert.equal(s.locked, false);
  s.busy = true;
  await s.watch();
  await s.tick(1000);
  assert.ok(s.locks.some(options => options.skipIfBusy === true));
});

test("the first Dot handoff can use only the explicitly requested native thread", async t => {
  const s = fixture(t);
  const requested = [];
  s.ensureReady = async () => {
    requested.push(s.options.canSwitchSharedWindow() ? s.options.sharedWindowThreadID() : null);
    throw new Error("Dot foreground");
  };
  for (const action of ["controls.describe", "menu_session.describe"]) {
    const target = { owner: { kind: "conversation" } };
    await assert.rejects(s.adapter.controlSession({ session, action, target }), /Dot foreground/);
  }
  await assert.rejects(s.adapter.interrupt(session), /Dot foreground/);
  await assert.rejects(s.adapter.resolveApproval({ Session: session, ActionID: "test" }), /Dot foreground/);
  await assert.rejects(s.adapter.openDraft({ DraftID: "draft" }), /Dot foreground/);
  assert.deepEqual(requested, [...Array(4).fill(session.NativeThreadID), null]);
  assert.deepEqual(s.selects, []);
});

test("control interrupts discovery before the watcher takes the lock", async t => {
  const s = fixture(t);
  let watch;
  s.prepareHost = async scope => {
    assert.equal(s.locked, false);
    if (scope.observing) { watch = scope; return hang(); }
    return { key: "verified" };
  };
  await s.watch();
  assert.equal(watch.signal.aborted, false);
  assert.equal((await s.adapter.controlSession(select)).ok, true);
  assert.equal(watch.signal.aborted, true);
  assert.deepEqual(s.selects, [session.NativeThreadID]);
  assert.equal(s.locks.length, 1);
  assert.ok(s.locks[0].timeoutMs > 0 && s.locks[0].timeoutMs <= 4000);
  assert.equal(s.ready[0].signal.aborted, true);
  assert.equal(s.ready[0].active, false);
});

test("busy and Dot foreground skip passively, stuck observer releases the lock by 500 ms", async t => {
  const s = fixture(t);
  s.busy = true;
  await s.watch();
  assert.equal(s.locks[0].skipIfBusy, true);
  assert.equal(s.ready.length, 0);
  s.busy = false;
  s.ensureReady = async () => {
    assert.equal(s.options.canSwitchSharedWindow(), false);
    throw Object.assign(new Error("Dot"), { code: "desktop_agent_foreground" });
  };
  await s.tick(900);
  s.ensureReady = hang;
  await s.tick(900);
  assert.equal(s.locked, true);
  await s.tick(500);
  assert.equal(s.locked, false);
  assert.equal(s.calls.length, 3);
  assert.deepEqual(s.selects, []);
});

test("only subscribed watchers retry after 1, 2, 4, 8, 8 seconds; selection bypasses backoff", async t => {
  const s = fixture(t);
  s.prepareHost = async scope => {
    if (!scope.observing) return { key: "verified" };
    s.calls.push(scope);
    throw Object.assign(new Error("host changed"), { code: "host_changed" });
  };
  await s.watch();
  let attempts = 1;
  for (const ms of [1000, 2000, 4000, 8000, 8000]) {
    await s.tick(ms - 1);
    assert.equal(s.calls.length, attempts);
    await s.tick(1);
    assert.equal(s.calls.length, ++attempts);
  }
  assert.equal((await s.adapter.controlSession(select)).ok, true);
  await s.pending.pop()();
  await s.tick(10000);
  assert.equal(s.calls.length, attempts);
});

test("a successful selection resumes observation with a new passive scope", async t => {
  const s = fixture(t);
  const original = s.prepareHost;
  s.prepareHost = async () => { throw Object.assign(new Error(), { code: "host_stopped" }); };
  await s.watch();
  s.prepareHost = original;
  assert.equal((await s.adapter.controlSession(select)).ok, true);
  assert.equal(s.ready.length, 1);
  const control = s.ready[0];
  assert.equal(control.signal.aborted, true);
  await s.tick(1);
  assert.equal(s.ready.length, 2);
  const observer = s.ready[1];
  assert.equal(observer.active, false);
  assert.equal(observer.observing, true);
  assert.notEqual(observer.signal, control.signal);
  assert.equal(observer.threadID, undefined);
});

test("a selection expiring in the queue never runs, and never releases an in-flight write", async t => {
  const s = fixture(t);
  const gate = Promise.withResolvers();
  s.interrupt = () => gate.promise;
  const write = s.adapter.interrupt(session);
  await drain();
  assert.equal(s.locked, true);
  const failed = assert.rejects(s.adapter.controlSession(select), { code: "host_timeout" });
  await s.tick(4000);
  await failed;
  assert.equal(s.locked, true);
  gate.resolve();
  await write;
  await drain();
  assert.equal(s.locks.length, 1);
  assert.equal((await s.adapter.controlSession(select)).ok, true);
  assert.equal(s.locks.length, 2);
});

test("a late foreground check cannot click the selected row after the deadline", async t => {
  const s = fixture(t);
  const gate = Promise.withResolvers();
  s.isThreadSelected = () => gate.promise;
  const failed = assert.rejects(s.adapter.controlSession(select), { code: "host_timeout" });
  await drain();
  assert.equal(s.locked, true);
  await s.tick(4000);
  await failed;
  assert.equal(s.locked, false);
  gate.resolve(false);
  await drain();
  assert.deepEqual(s.selects, []);
});

test("a local thread change during capture discards the old approval before publication", async t => {
  const s = fixture(t);
  s.writeRollout();
  s.currentThreadRuntimeState = async () => ({
    current_thread_id: session.NativeThreadID, waiting_approval: true, primary_action: "approval",
  });
  const calls = [];
  s.closedComposerControls = async () => { calls.push("closed"); return null; };
  s.isThreadSelected = async id => { calls.push(id); return false; };
  await s.watch();
  assert.deepEqual(calls, ["closed", session.NativeThreadID]);
  assert.equal((await s.adapter.readStatus(session)).status, "running");
  assert.equal(s.locked, false);
});

test("opening a Panel draft reuses the locked controller, submission still rechecks the exact draft", async t => {
  const s = fixture(t);
  const draft = { current_thread_id: "", client_thread_id: "first-draft", composer_available: true,
    composer_text: "", composer_has_attachments: false };
  let opened = false, controls = 0, submits = 0;
  s.currentThreadRuntimeState = async ({ alreadyAttached } = {}) => {
    if (!alreadyAttached) await s.ensureReady();
    return opened ? { ...draft } : { current_thread_id: session.NativeThreadID };
  };
  s.startNewProjectlessThread = async () => { opened = true; };
  s.waitForFreshDraft = async id => assert.equal(id, session.NativeThreadID);
  s.composerControlState = async () => ({});
  s.closedComposerControls = async () => { controls++; return {}; };
  s.sendMessage = async payload => {
    assert.equal(payload.draftFingerprint, "first-draft");
    submits++;
    throw new Error("end before native submission");
  };
  const request = { DraftID: "panel-draft", Message: { PrismMessageID: "p1", Text: "sample" } };
  const result = await s.adapter.openDraft({ DraftID: request.DraftID });
  assert.equal(result.draft_fingerprint, draft.client_thread_id);
  assert.equal(s.ready.length, 2);
  assert.equal(controls, 1);
  draft.client_thread_id = "different";
  await assert.rejects(s.adapter.startDraftWithMessage(request), /draft_stale/);
  draft.client_thread_id = "first-draft";
  draft.composer_text = "local typing";
  await assert.rejects(s.adapter.startDraftWithMessage(request), /draft_stale/);
  assert.equal(submits, 0);
  draft.composer_text = "";
  await assert.rejects(s.adapter.startDraftWithMessage(request), /end before native submission/);
  assert.equal(submits, 1);
  assert.equal(controls, 1);
});
