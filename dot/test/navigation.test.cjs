"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const { createRequire } = require("node:module");
const test = require("node:test");
const vm = require("node:vm");
const { navigationExpression } = require("../../shared/desktop-host.cjs");
const { dotNavigation } = require("../navigation.cjs");

function navigationFixture({ entries = [], hub = [], triggerCount = 1, blocked = "", locale = "ru" } = {}) {
  const clicks = [];
  const node = (id, attributes = {}) => {
    const element = { disabled: false, getClientRects: () => [1],
      getAttribute: name => attributes[name] ?? null,
      closest: selector => selector === 'button,a,[role="button"],[role="link"]' ? element : null,
      click: () => clicks.push(id), textContent: locale === "ru" ? "Открыть боковую панель" : "打开侧栏" };
    return element;
  };
  const nodes = {
    '[data-sidebar-destination^="builtin:orbit:"]': entries.map(id => node(id, { "data-sidebar-destination": `builtin:orbit:${id}` })),
    '[data-sidebar-destination="builtin:dot-hub"]': hub.map(id => node(id)),
    '[data-app-shell-sidebar-trigger][aria-expanded="false"]': Array.from({ length: triggerCount }, (_, i) => node(`sidebar-${i}`)),
    '[data-codex-stop-button]': blocked === "busy" ? [node("busy")] : [],
    '.composer-attachment-surface': blocked === "attachment" ? [node("attachment")] : [],
  };
  const context = vm.createContext({ window: {}, document: {
    querySelectorAll: selector => selector.split(",").flatMap(part => nodes[part.trim()] || []),
  } });
  return { clicks, nodes, run: (options) => vm.runInContext(dotNavigation("dot-1", navigationExpression, options), context) };
}

for (const locale of ["ru", "zh"]) test(`native Dot navigation is independent of ${locale} sidebar labels`, () => {
  const f = navigationFixture({ locale, entries: ["dot-1", "other-dot"] });
  assert.equal(f.run(), "dot_entry_clicked");
  assert.deepEqual(f.clicks, ["dot-1"]);
});

test("a visible native Dot hub is used without opening the sidebar", () => {
  const f = navigationFixture({ hub: ["hub"] });
  assert.equal(f.run(), "dot_entry_clicked");
  assert.deepEqual(f.clicks, ["hub"]);
});

test("ambiguous native hubs never open the sidebar or click an entry", () => {
  const f = navigationFixture({ hub: ["hub-1", "hub-2"] });
  assert.equal(f.run(), "ambiguous_dot_entry");
  assert.deepEqual(f.clicks, []);
});

test("sidebar polling cannot repeat a toggle while its native expanded state is stale", () => {
  const f = navigationFixture();
  assert.equal(f.run(), "sidebar_opening");
  for (let i = 0; i < 4; i++) assert.equal(f.run({ allowSidebarOpen: false }), "no_dot_entry");
  assert.deepEqual(f.clicks, ["sidebar-0"]);
});

for (const blocked of ["busy", "attachment"]) test(`navigation keeps ${blocked} protection during sidebar polling`, () => {
  const f = navigationFixture({ entries: ["dot-1"], blocked });
  assert.equal(f.run({ allowSidebarOpen: false }), blocked === "busy" ? "desktop_busy" : "desktop_attachments");
  assert.deepEqual(f.clicks, []);
});

function backendFixture(t, { appearAfter = 4, initial = "sidebar_opening", after = "dot_entry_clicked", lateToggle = false, changeLease = false } = {}) {
  // Use a deterministic clock so the delayed-render tests do not sleep.
  const file = require.resolve("../desktop.cjs");
  const localRequire = createRequire(file);
  const module = { exports: {} };
  const calls = [], delays = [];
  vm.runInThisContext(`(function(require, module, exports) {${fs.readFileSync(file, "utf8")}\n})`, { filename: file })(
    id => id === "node:timers/promises" ? { setTimeout: async ms => { delays.push(ms); } } : localRequire(id), module, module.exports);
  const lease = { phase: "ready", target_id: "target-1", dot_id: "dot-1", room_id: "room-1",
    shared_window: true, workspace: "account-1", cdp_origin: "http://127.0.0.1:9999" };
  let navigationCount = 0, inspections = 0, clicked = false, leaseReads = 0;
  t.mock.method(globalThis, "fetch", async () => ({ ok: true, json: async () => [{
    id: "target-1", type: "page", url: "app://-/index.html", webSocketDebuggerUrl: "ws://127.0.0.1:9999/devtools/page/target-1",
  }] }));
  class PluginAdapterError extends Error { constructor(code, message) { super(message); this.code = code; } }
  const backend = module.exports.createDesktopBackend({
    PluginAdapterError,
    readDotWindowLease: () => ({ ...lease, target_id: changeLease && leaseReads++ > 2 ? "changed" : lease.target_id }),
    withDesktopHostLock: operation => operation(),
    navigateToDot: (id, options) => JSON.stringify({ id, ...options }),
    CdpPageClient: class {
      async connectToPage() {}
      async close() { calls.push("close"); }
      async evaluate(script) {
        if (script.startsWith('{"id"')) {
          const options = JSON.parse(script);
          calls.push(options.allowSidebarOpen ? "open" : "check");
          assert.equal(options.id, lease.dot_id);
          const result = navigationCount++ === 0 ? initial : lateToggle && inspections === 2 ? "sidebar_opening" :
            inspections >= appearAfter ? after : "no_dot_entry";
          if (result === "dot_entry_clicked") clicked = true;
          return result;
        }
        const [, phase] = script.match(/\)\("([a-z_]+)"/u);
        if (phase === "bind_status") return { stage: "no_visible_conversation" };
        inspections++;
        return clicked ? { dotID: lease.dot_id, roomID: lease.room_id, workspace: lease.workspace } : null;
      }
    },
  });
  return { calls, delays, read: () => backend.snapshot({}, { activate: true, statusOnly: true }) };
}

for (const initial of ["sidebar_opening", "no_dot_entry", "dot_entry_unavailable"]) test(`Dot waits through delayed native entry mounting after ${initial}`, async t => {
  const f = backendFixture(t, { initial, appearAfter: 5 });
  assert.equal((await f.read()).dotID, "dot-1");
  const poll = initial === "sidebar_opening" ? "check" : "open";
  assert.deepEqual(f.calls, ["open", poll, poll, poll, poll, "close"]);
  assert.equal(f.delays.length, 5);
});

test("the sidebar toggle can appear after the initial empty shell", async t => {
  const f = backendFixture(t, { initial: "no_dot_entry", lateToggle: true });
  await f.read();
  assert.deepEqual(f.calls, ["open", "open", "check", "check", "close"]);
});

test("missing native Dot entries time out without repeating sidebar clicks", async t => {
  const f = backendFixture(t, { appearAfter: Infinity });
  await assert.rejects(f.read(), { code: "dot_window_unavailable", message: /no_dot_entry, no_visible_conversation/u });
  assert.equal(f.calls.filter(x => x === "open").length, 1);
  assert.equal(f.calls.filter(x => x === "check").length, 18);
});

test("a clicked Dot entry is never clicked again while its surface mounts", async t => {
  const f = backendFixture(t, { initial: "dot_entry_clicked" });
  await f.read();
  assert.deepEqual(f.calls, ["open", "close"]);
});

test("lease changes during navigation stop before another target action", async t => {
  const f = backendFixture(t, { changeLease: true });
  await assert.rejects(f.read(), { code: "dot_window_changed" });
  assert.deepEqual(f.calls, ["open", "close"]);
});

for (const after of ["ambiguous_dot_entry", "desktop_busy", "desktop_attachments"]) test(`sidebar polling stops on ${after}`, async t => {
  const f = backendFixture(t, { appearAfter: 2, after });
  await assert.rejects(f.read(), { code: after === "ambiguous_dot_entry" ? "dot_window_unavailable" : "dot_window_busy" });
  assert.deepEqual(f.calls, ["open", "check", "close"]);
});
