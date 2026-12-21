"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { CodexDesktopController, diagnoseCodexMainPage } = require("../codex_cdp");

const app = "/Applications/ChatGPT.app/Contents/MacOS/ChatGPT";
const profile = "/Users/Example/Library/Application Support/Codex";
const start = "Mon Dec 21 23:57:51 2026";
function page(id, port = 62000) {
  return {
    type: "page",
    id,
    url: "app://-/index.html",
    webSocketDebuggerUrl: "ws://127.0.0.1:" + port + "/devtools/page/" + id,
  };
}
function lease(pid, id, port = 62000, time = start) {
  return {
    host_pid: pid,
    host_start: time,
    cdp_origin: "http://127.0.0.1:" + port,
    target_id: id,
    shared_window: true,
    phase: "ready",
    binding: "test",
  };
}

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-host-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const host = {
    dir,
    profile,
    app,
    pid: 12031,
    port: 62000,
    start,
    rows: ["9046 Z " + start + " <defunct>", "10636 Z " + start + " <defunct>"],
    targets: [page("new")],
    scans: 0,
    reads: 0,
    args: "--user-data-dir=" + profile + " --remote-debugging-port=0",
    save(name, record) {
      fs.writeFileSync(path.join(dir, name + "-window.json"), JSON.stringify(record));
    },
    async run(file, args, signal) {
      signal.throwIfAborted();
      if (file === "/usr/sbin/lsof") {
        assert.equal(args[args.indexOf("-p") + 1], String(host.pid));
        return "ChatGPT " + host.pid + " tty 1u IPv4 TCP 127.0.0.1:" + host.port + " (LISTEN)";
      }
      assert.equal(file, "/bin/ps");
      if (args.includes("-p")) return host.start + "  " + app + " " + host.args;
      host.scans++;
      return [...host.rows, host.pid + " S " + host.start + "  " + app].join("\n");
    },
    async fetch(url, options) {
      assert.equal(url, "http://127.0.0.1:" + host.port + "/json/list");
      assert.equal(options.redirect, "error");
      host.reads++;
      return { ok: true, json: async () => host.targets };
    },
  };
  host.save("codex", lease(9046, "old-a", 56812));
  host.save("dot", lease(10636, "old-b", 64644));
  return host;
}

test("two zombie leases do not hide the verified replacement or disable shared navigation", async (t) => {
  const host = fixture(t);
  const controller = new CodexDesktopController({ sharedHost: host });
  const before = fs.readdirSync(host.dir).map((file) => fs.readFileSync(path.join(host.dir, file), "utf8"));
  const ready = await controller.prepareHost({});
  assert.equal(ready.target.id, "new");
  assert.equal(ready.pid, 12031);
  assert.deepEqual(await diagnoseCodexMainPage({ sharedHost: host }), { page: true, reachable: true });
  assert.deepEqual(
    fs.readdirSync(host.dir).map((file) => fs.readFileSync(path.join(host.dir, file), "utf8")),
    before,
  );
});

test("PID reuse cannot validate an old window; two live workspaces require a unique verified target", async (t) => {
  const host = fixture(t);
  const check = () => diagnoseCodexMainPage({ sharedHost: host });
  host.targets.push(page("other"));
  host.save("codex", lease(host.pid, "new", host.port, "Tue Dec 22 12:03:01 2026"));
  assert.equal((await check()).reason, "workspace_ambiguous");
  host.save("dot", lease(host.pid, "other"));
  assert.equal((await new CodexDesktopController({ sharedHost: host }).prepareHost()).target.id, "other");
  host.save("codex", lease(host.pid, "new"));
  assert.equal((await check()).reason, "workspace_ambiguous");
  host.rows.push("333 S " + start + "  " + app);
  assert.equal((await check()).reason, "host_ambiguous");
});

test("a stale endpoint, an incorrect WebSocket origin or an unverified launcher never authorizes control", async (t) => {
  const host = fixture(t);
  const check = () => diagnoseCodexMainPage({ sharedHost: host });
  host.args = "";
  assert.equal((await check()).reason, "host_unmanaged");
  host.args = "--user-data-dir=/other --remote-debugging-port=0";
  assert.equal((await check()).reason, "host_unmanaged");
  assert.equal(host.reads, 0);
  host.args = "--user-data-dir=" + profile + " --remote-debugging-port=0";
  host.targets = [page("new", 62001)];
  assert.equal((await check()).reason, "workspace_pending");
  fs.writeFileSync(path.join(host.dir, "codex-window.json"), "{");
  assert.equal((await check()).reason, "host_unverified");
});

test("a delayed workspace is probed once more without launching a second host", async (t) => {
  const host = fixture(t);
  const fetch = host.fetch;
  host.fetch = async (...args) => {
    host.targets = host.reads ? [page("ready")] : [];
    return fetch(...args);
  };
  assert.equal((await new CodexDesktopController({ sharedHost: host }).prepareHost()).target.id, "ready");
  assert.equal(host.reads, 2);
});

test("one shared probe, independent deadlines, cancellation of the last request including stalled response bodies", async (t) => {
  const host = fixture(t);
  const fetch = host.fetch;
  let aborted = 0;
  host.fetch = async (url, opts) => {
    opts.signal.addEventListener("abort", () => aborted++, { once: true });
    await delay(70, undefined, { signal: opts.signal });
    return fetch(url, opts);
  };
  const controller = new CodexDesktopController({ sharedHost: host });
  const fast = controller.prepareHost({ deadline: performance.now() + 20 });
  const others = Array.from({ length: 9 }, () => controller.prepareHost());
  await assert.rejects(fast, { code: "host_timeout" });
  assert.equal(aborted, 0);
  assert.equal((await Promise.all(others)).length, 9);
  assert.equal(host.scans, 1);
  assert.equal(host.reads, 1);
  let stopped = false;
  host.fetch = async (_, { signal }) => ({
    ok: true,
    json: () =>
      new Promise((_, reject) =>
        signal.addEventListener(
          "abort",
          () => {
            stopped = true;
            reject(signal.reason);
          },
          { once: true },
        ),
      ),
  });
  await assert.rejects(controller.prepareHost({ deadline: performance.now() + 30 }), { code: "host_timeout" });
  assert.equal(stopped, true);
  host.fetch = fetch;
  assert.equal((await controller.prepareHost()).pid, host.pid);
});

function sockets(t, { manualOpen = false } = {}) {
  const all = [];
  const original = global.WebSocket;
  global.WebSocket = class {
    constructor(url) {
      all.push(this);
      this.url = url;
      this.readyState = 1;
      if (!manualOpen) queueMicrotask(() => this.onopen());
    }
    send(raw) {
      const { id, method } = JSON.parse(raw);
      this.sent = (this.sent || 0) + 1;
      if (this.stalled) return;
      const result = method === "Runtime.evaluate" ? { result: { value: true } } : {};
      queueMicrotask(() => this.onmessage({ data: JSON.stringify({ id, result }) }));
    }
    close() {
      this.readyState = 3;
    }
  };
  t.after(() => {
    global.WebSocket = original;
  });
  return all;
}

test("20 endpoint changes with concurrent discovery do not reuse even an OPEN socket or replay an old command", async (t) => {
  const host = fixture(t);
  const opened = sockets(t);
  let ctx = {};
  const controller = new CodexDesktopController({ sharedHost: host, getDesktopContext: () => ctx });
  controller.ensureWorkspace = () => controller;
  for (let n = 0; n < 20; n++) {
    host.port++;
    host.targets = [page("target-" + n, host.port)];
    ctx = { prepared: (await Promise.all(Array.from({ length: 10 }, () => controller.prepareHost())))[0] };
    await controller.ensureReady();
    await controller.ensureReady();
    assert.equal(opened.length, n + 1);
    if (n > 0) {
      const previous = opened[n - 1];
      assert.equal(previous.readyState, 3);
      previous.onclose();
      previous.onerror(new Error("late failure"));
      assert.equal(opened[n].readyState, 1);
    }
    assert.equal(await controller.evaluate("true"), true);
    assert.equal(controller.pageTarget.id, "target-" + n);
  }
  assert.equal(host.scans, 40);
  const last = opened.at(-1);
  last.stalled = true;
  ctx.deadline = performance.now() + 30;
  const before = last.sent;
  await assert.rejects(controller.send("Input.dispatchKeyEvent"), { code: "host_timeout" });
  assert.equal(last.sent, before + 1);
  assert.equal(last.readyState, 3);
  assert.equal(ctx.connection.client.pending.size, 0);
  await controller.close();
});

test("a replacement between discovery and lock acquisition cancels the selection", async (t) => {
  const host = fixture(t);
  const opened = sockets(t);
  const ctx = {};
  const controller = new CodexDesktopController({ sharedHost: host, getDesktopContext: () => ctx });
  ctx.prepared = await controller.prepareHost();
  host.targets = [page("replacement")];
  await assert.rejects(controller.ensureReady(), { code: "host_changed" });
  assert.equal(opened.length, 0);
});

test("a passive observer does not activate the Codex surface when Dot owns the window", async (t) => {
  const host = fixture(t);
  sockets(t);
  const controller = new CodexDesktopController({ sharedHost: host, getDesktopContext: () => ({ observing: true }) });
  controller.restoreSharedWindowCodexThread = () => assert.fail("observer attempted navigation");
  await assert.rejects(controller.ensureReady(), { code: "desktop_agent_foreground" });
  await controller.close();
});

test("aborted requests never start discovery or open a renderer", async (t) => {
  const host = fixture(t);
  const opened = sockets(t);
  const ctx = { signal: AbortSignal.abort() };
  const controller = new CodexDesktopController({ sharedHost: host, getDesktopContext: () => ctx });
  await assert.rejects(controller.prepareHost(ctx), { name: "AbortError" });
  await assert.rejects(controller.ensureReady(), { name: "AbortError" });
  assert.equal(host.scans, 0);
  assert.equal(opened.length, 0);
});

test("cancellation during process creation cannot leave an unhandled scan rejection", async (t) => {
  const host = fixture(t);
  const controller = new CodexDesktopController({ sharedHost: host });
  const original = host.run;
  const cancel = new AbortController();
  host.run = async (_file, _args, signal) => {
    cancel.abort();
    await new Promise(resolve => setImmediate(resolve));
    signal.throwIfAborted();
    assert.fail("the last waiter should have cancelled the process");
  };
  await assert.rejects(controller.prepareHost({ signal: cancel.signal }), { name: "AbortError" });
  host.run = original;
  assert.equal((await controller.prepareHost()).pid, host.pid);
  await new Promise(resolve => setImmediate(resolve));
});

test("cancelling one reader during handshake leaves the other reader connected", async (t) => {
  const host = fixture(t);
  const opened = sockets(t, { manualOpen: true });
  const controller = new CodexDesktopController({ sharedHost: host });
  const cancel = new AbortController();
  const first = controller.attachSharedHost(host, { signal: cancel.signal });
  const second = controller.attachSharedHost(host, {});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(opened.length, 1);
  cancel.abort();
  await assert.rejects(first, { name: "AbortError" });
  opened[0].onopen();
  assert.equal((await second).target.id, "new");
  assert.equal(await controller.evaluate("true"), true);
  await controller.close();
});

test("a delayed scan cannot replace a newer connection and concurrent reads use one socket", async (t) => {
  const host = fixture(t);
  const opened = sockets(t);
  const controller = new CodexDesktopController({ sharedHost: host });
  controller.ensureWorkspace = () => controller;
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  const original = host.fetch;
  host.fetch = async () => {
    started.resolve();
    await gate.promise;
    return { ok: true, json: () => [page("delayed")] };
  };
  const delayed = controller.ensureReady();
  await started.promise;
  host.fetch = original;
  const prepared = { key: JSON.stringify([profile, host.pid, start, "http://127.0.0.1:" + host.port, "new"]) };
  const concurrent = Array.from({ length: 10 }, () => controller.attachSharedHost(host, { prepared }));
  await Promise.all(concurrent);
  gate.resolve();
  await assert.rejects(delayed, { code: "host_changed" });
  assert.equal(opened.length, 1);
  assert.equal(controller.pageTarget.id, "new");
  assert.equal(opened[0].readyState, 1);
  await controller.close();
});

test("managed navigation checks for drafts, approval, active work and attachments before any click", async () => {
  const vm = require("node:vm");
  const controller = new CodexDesktopController({ sharedWindowThreadID: () => "new" });
  controller.hostConnection = {};
  let count = 0;
  const visible = {
    getClientRects: () => [1],
    closest: () => null,
    getAttribute: () => "new",
    click: () => {
      count++;
    },
  };
  let blocker;
  controller.evaluate = async (expr) =>
    vm.runInNewContext(expr, {
      document: {
        querySelectorAll(selector) {
          if (blocker === "stopLabel" && selector.includes("button")) {
            return [{ ...visible, getAttribute: () => "停止生成" }];
          }
          if (selector.includes(blocker)) return [{ ...visible, value: "unsent" }];
          if (selector === "[data-app-action-sidebar-thread-row]") return [visible];
          return [];
        },
      },
    });
  for (const [selector, code] of [
    ["textarea", "desktop_draft"],
    ["approval-surface", "desktop_busy"],
    ["data-codex-stop-button", "desktop_busy"],
    ["stopLabel", "desktop_busy"],
    ["composer-attachment", "desktop_attachments"],
  ]) {
    blocker = selector;
    assert.equal(await controller.restoreSharedWindowCodexThread(), code);
    await assert.rejects(controller.clickSidebarThreadRow("new"), { code });
    assert.equal(count, 0);
  }
  blocker = "missing";
  assert.equal(await controller.clickSidebarThreadRow("new"), true);
  assert.equal(count, 1);
});

test("a failed submit or delayed response cannot be replayed on the next connection", async (t) => {
  const host = fixture(t);
  const opened = sockets(t);
  let ctx = {};
  const controller = new CodexDesktopController({ sharedHost: host, getDesktopContext: () => ctx });
  controller.ensureWorkspace = () => controller;
  await controller.ensureReady();
  const old = opened[0];
  old.stalled = true;
  const before = old.sent;
  const submitted = controller.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter" });
  old.readyState = 3;
  old.onclose();
  await assert.rejects(submitted, /closed/);
  assert.equal(old.sent, before + 1);
  ctx = {};
  await controller.ensureReady();
  const current = opened[1];
  const sent = current.sent;
  old.onmessage({ data: JSON.stringify({ id: before + 1, result: {} }) });
  assert.equal(current.sent, sent);
  assert.equal(await controller.evaluate("true"), true);
  assert.equal(current.sent, sent + 1);
  await controller.close();
});

test("a managed target with its own local draft is never cleared or submitted", async () => {
  const controller = new CodexDesktopController();
  controller.hostConnection = {};
  controller.assertForegroundThread = async () => {};
  controller.evaluate = async () => false;
  controller.resetComposer =
    controller.focusComposer =
    controller.insertText =
      () => assert.fail("local editor changed");
  await assert.rejects(controller.sendMessage({ threadID: "target", text: "test" }), { code: "desktop_draft" });
});

test("an interrupted native submit reaches Hub as delivery_indeterminate only after dispatch", async () => {
  const { createStdioServer } = require("@rokid-prism/pluginbridge-plugin-sdk");
  const { deliveryOutput } = require("../index").__test;
  const { PassThrough, Readable } = require("node:stream");
  const packets = [];
  const destination = new PassThrough();
  destination.on("data", (data) => packets.push(JSON.parse(data)));
  const requests = ["before", "after"].map(
    (id) => JSON.stringify({ id, method: "adapter.send", params: { session: {}, message: {} } }) + "\n",
  );
  const events = [];
  const server = createStdioServer(
    {
      async send() {
        const controller = new CodexDesktopController();
        const after = this.started;
        this.started = true;
        controller.hostConnection = {
          client: {
            async send(method, params) {
              events.push(params.type);
              if (params.type === "mouseReleased") throw new Error("CDP connection closed");
            },
          },
        };
        controller.assertForegroundThread = controller.focusComposer = controller.insertText = async () => {};
        controller.evaluate = async () => true;
        controller.waitForComposerSendReady = async () => ({ submission_kind: "submit" });
        controller.clickComposerPrimaryButton = async () => {
          if (!after) throw new Error("control_target_stale");
          await controller.clickPoint({ x: 1, y: 2 });
        };
        return controller.sendMessage({ threadID: "target", text: "sample" });
      },
      async close() {},
    },
    Readable.from(requests),
    deliveryOutput(destination),
  );
  await server.run();
  assert.equal(packets.length, 2);
  assert.equal(packets.find((p) => p.id === "before").error.code, "adapter_error");
  const result = packets.find((p) => p.id === "after");
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "delivery_indeterminate");
  assert.deepEqual(events, ["mouseMoved", "mousePressed", "mouseReleased"]);
});

test("ordinary commands retain the SDK budget after the short connection handshake", async (t) => {
  const host = fixture(t);
  const opened = sockets(t);
  const controller = new CodexDesktopController({ sharedHost: host });
  controller.ensureWorkspace = () => controller;
  await controller.ensureReady();
  const socket = opened[0];
  socket.send = (raw) => {
    const { id } = JSON.parse(raw);
    setTimeout(() => socket.onmessage({ data: JSON.stringify({ id, result: { ok: true } }) }), 2200);
  };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const command = controller.send("Runtime.evaluate");
  t.mock.timers.tick(2250);
  assert.deepEqual(await command, { ok: true });
  await controller.close();
});

test("read-only desktop.bind verifies the exact target and limits the whole handshake", async (t) => {
  const { bindCodexWindow } = require("../codex_cdp");
  const host = fixture(t);
  const target = lease(host.pid, "new");
  const opened = sockets(t);
  await assert.rejects(bindCodexWindow({ ...target, host_pid: host.pid + 1 }, { sharedHost: host }), {
    code: "host_changed",
  });
  assert.equal(opened.length, 0);
  const result = await bindCodexWindow(target, { sharedHost: host });
  assert.equal(result.ok, true);
  assert.equal(opened.length, 1);
  assert.equal(opened[0].sent, 1);
  assert.equal(opened[0].readyState, 3);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let socket;
  global.WebSocket = class {
    constructor() {
      socket = this;
    }
    close() {
      this.readyState = 3;
    }
  };
  const fails = assert.rejects(bindCodexWindow(target, { sharedHost: host }), { code: "host_timeout" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(socket);
  t.mock.timers.tick(2500);
  await fails;
  assert.equal(socket.readyState, 3);
});

test("a missing requested thread cannot be replaced with a different remembered thread", async () => {
  const controller = new CodexDesktopController({ sharedWindowThreadID: () => "requested" });
  controller.hostConnection = {};
  let evaluations = 0;
  controller.evaluate = async () => (++evaluations === 1 ? "codex_thread_not_visible" : "unrelated");
  assert.equal(await controller.restoreSharedWindowCodexThread(), "codex_thread_not_visible");
  assert.equal(evaluations, 1);
  controller.options.sharedWindowThreadID = () => "";
  assert.equal(await controller.restoreSharedWindowCodexThread(), "codex_previous_thread_unavailable");
  assert.equal(evaluations, 1);
});
