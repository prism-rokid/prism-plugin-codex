"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createDesktopBackend } = require("../desktop.cjs");
const { createDotAdapter, nativeSession } = require("../adapter.cjs");
const { PluginAdapterError } = require("../stdio.cjs");

function fixture(t, prepareDisplayForSend) {
  const lease = { phase: "ready", shared_window: true, target_id: "target", dot_id: "dot",
    room_id: "room", workspace: "workspace", host_pid: 1, cdp_origin: "http://127.0.0.1:9999" };
  const state = { dotID: "dot", roomID: "room", workspace: "workspace", canSend: true,
    targetID: "target", messages: [], history: { loaded: true } };
  const calls = [];
  t.mock.method(globalThis, "fetch", async () => ({ ok: true, json: async () => [
    { id: "target", type: "page", url: "app://-/index.html", webSocketDebuggerUrl: "ws://127.0.0.1:9999/devtools/page/target" },
  ] }));
  const backend = createDesktopBackend({
    PluginAdapterError, readDotWindowLease: () => ({ ...lease }), withDesktopHostLock: (operation) => operation(),
    prepareDisplayForSend: async () => {
      calls.push("display");
      return prepareDisplayForSend(lease, state);
    },
    CdpPageClient: class {
      async connectToPage() {}
      async close() {}
      async evaluate(script) {
        const [, phase] = script.match(/\)\("([a-z_]+)"/u);
        calls.push(phase);
        if (phase === "inspect_status" || phase === "inspect") return structuredClone(state);
        if (phase === "fill") return { previousDraft: "", writtenDraft: "hello" };
        if (phase === "send") state.messages.push({ id: "sent", text: "hello", self: true, confirmed: true, role: "user" });
        return true;
      }
    },
  });
  const adapter = createDotAdapter({ backend, PluginAdapterError, settings: { pollMs: 1, deliveryMs: 1000 } });
  const send = () => adapter.send(nativeSession(state), { PrismMessageID: "p1", Text: "hello" });
  return { state, backend, calls, send };
}

test("only a real Dot send prepares the display, rechecks the transcript and clicks exactly once", async (t) => {
  const f = fixture(t, () => "woke");
  await f.backend.snapshot();
  await f.backend.snapshot({}, { activate: true });
  assert.ok(!f.calls.includes("display"));
  f.calls.length = 0;
  assert.equal((await f.send()).NativeMessageID, "sent");
  assert.equal((await f.send()).NativeMessageID, "sent");
  assert.deepEqual(f.calls, ["inspect_status", "inspect", "display", "inspect", "fill", "preflight", "send", "inspect"]);
});

test("a failed wake does not change the draft or reserve the request ID", async (t) => {
  let ready = false;
  const f = fixture(t, () => ready ? "awake" : "failed");
  await assert.rejects(f.send(), { code: "dot_display_asleep" });
  assert.ok(!f.calls.includes("fill"));
  ready = true;
  assert.equal((await f.send()).NativeMessageID, "sent");
  assert.equal(f.calls.filter((x) => x === "send").length, 1);
});

test("Dot refuses a changed host or approval after waking, and never wakes a busy room", async (t) => {
  const f = fixture(t, (lease, state) => {
    if (state.testHostChange) lease.host_pid++;
    else state.approvalPending = true;
    return "woke";
  });
  f.state.typing = true;
  await assert.rejects(f.send(), { code: "dot_busy" });
  assert.ok(!f.calls.includes("display"));
  f.state.typing = false;
  await assert.rejects(f.send(), { code: "dot_approval_pending" });
  f.state.approvalPending = false;
  f.state.testHostChange = true;
  await assert.rejects(f.send(), { code: "dot_window_changed" });
  assert.ok(!f.calls.includes("fill"));
});

test("unknown, online or non-macOS displays never request a wake", async () => {
  const { prepareDisplayForSend } = require("../display.cjs");
  for (const [platform, status] of [["darwin", "unknown"], ["darwin", "awake"], ["linux", "asleep"]]) {
    let checks = 0;
    const result = await prepareDisplayForSend({ platform, read: async () => { checks++; return status; },
      wake: () => assert.fail("unexpected wake") });
    assert.equal(checks, platform === "darwin" ? 1 : 0);
    assert.equal(result, platform === "darwin" ? status : "unknown");
  }
});

test("only a confirmed wake releases the send, and an unavailable wake is bounded", async () => {
  const { prepareDisplayForSend } = require("../display.cjs");
  for (const [states, expected] of [[["asleep", "asleep", "awake"], "woke"], [["asleep"], "failed"], [["asleep", "unknown"], "failed"]]) {
    let wakes = 0, probes = 0;
    const result = await prepareDisplayForSend({ platform: "darwin", read: async () => states[Math.min(probes++, states.length - 1)],
      wake: async () => { wakes++; }, wait: async () => {} });
    assert.equal(wakes, 1);
    assert.ok(probes <= 10);
    assert.equal(result, expected);
  }
  assert.equal(await prepareDisplayForSend({ platform: "darwin", read: async () => "asleep",
    wake: async () => { throw new Error("spawn failed"); } }), "failed");
});

test("the display probe requires a complete set of unique, online, sleeping displays", async () => {
  const vm = require("node:vm");
  const { readDisplayState } = require("../display.cjs");
  const probe = (ids, online, sleeping) => readDisplayState(async (_file, args) => {
    const result = vm.runInNewContext(args.at(-1) + "\nrun()", {
      ObjC: { import() {}, unwrap: id => id }, Ref: () => [],
      $: {
        NSScreen: { screens: { count: String(ids.length), objectAtIndex: i => ({
          deviceDescription: { objectForKey: () => ids[i] },
        }) } },
        CGGetOnlineDisplayList: (_limit, _ids, count) => { count[0] = online.length; return 0; },
        CGDisplayIsOnline: id => online.includes(id), CGDisplayIsAsleep: id => sleeping.includes(id),
      },
    });
    return { stdout: result + "\n" };
  });
  assert.equal(await probe([2, 3], [2, 3], [2, 3]), "asleep");
  assert.equal(await probe([2, 3], [2, 3], [2]), "awake");
  assert.equal(await probe([], [], []), "unknown");
  assert.equal(await probe([2], [2, 3], [2]), "unknown");
  assert.equal(await probe([2, 2], [2, 3], [2, 3]), "unknown");
  assert.equal(await probe([2, 3], [2, 4], [2, 3]), "unknown");
  assert.equal(await readDisplayState(async () => { throw new Error("probe timeout"); }), "unknown");
});
