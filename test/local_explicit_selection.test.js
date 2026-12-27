"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createRequire } = require("node:module");

const SOURCE = "11111111-1111-4111-8111-111111111111";
const TARGET = "22222222-2222-4222-8222-222222222222";
const OTHER = "33333333-3333-4333-8333-333333333333";
const filename = path.resolve(__dirname, "../codex_cdp.js");
const localRequire = createRequire(filename);

// 每个平台使用独立模块上下文；不改全局 process，也不连接任何真实桌面。
function controllerClass(platform) {
  const module = { exports: {} };
  const fakeProcess = Object.create(process);
  Object.defineProperty(fakeProcess, "platform", { value: platform });
  const requireOffline = name => {
    const value = localRequire(name);
    return name === "@rokid-prism/pluginbridge-plugin-sdk/cdp-runtime"
      ? { ...value, sleep: async () => {} } : value;
  };
  vm.runInNewContext(`(function(require,module,exports,__filename,__dirname,process){${fs.readFileSync(filename, "utf8")}\n})`, {})
    (requireOffline, module, module.exports, filename, path.dirname(filename), fakeProcess);
  return module.exports.CodexDesktopController;
}
const classes = new Map(["darwin", "linux", "win32"].map(p => [p, controllerClass(p)]));

function fixture(options = {}) {
  let foreground = options.foreground ?? SOURCE;
  const clicks = [];
  const element = attrs => ({
    getClientRects: () => [1], closest: () => null,
    getBoundingClientRect: () => ({ width: 100, height: 20 }),
    getAttribute: name => attrs[name] ?? null,
    setAttribute: (name, value) => { attrs[name] = value; },
    click() { clicks.push(attrs["data-sidebar-archive-thread-id"]); foreground = TARGET; },
  });
  const row = (native, alias, selected = false, extra = {}) => element({
    "data-app-action-sidebar-thread-id": `local:client-new-thread:${alias}`,
    "data-sidebar-archive-thread-id": native,
    "data-app-action-sidebar-thread-host-id": "local",
    "data-app-action-sidebar-thread-kind": "local",
    "data-app-action-sidebar-thread-selected": String(selected), ...extra,
  });
  const rows = [row(SOURCE, SOURCE, true), row(TARGET, OTHER)];
  options.rows?.(rows, row);
  const blocker = options.blocker;
  const document = {
    querySelectorAll(query) {
      return query.split(",").flatMap(s => {
        s = s.trim();
        if (s === '[data-above-composer-conversation-id]') {
          if (!foreground) return [];
          return [{ ...element({ "data-above-composer-conversation-id": foreground }), parentElement: element({}) }];
        }
        if (s === '[data-app-action-sidebar-thread-row]') return rows;
        if (s === blocker) return [Object.assign(element({}), { value: "unsent" })];
        if (s.endsWith("button")) return [element({ "aria-label": "停止生成" })];
        return [];
      });
    },
  };
  const Controller = classes.get(options.platform || "darwin");
  const controller = Object.create(Controller.prototype);
  controller.options = {};
  controller.hostConnection = {};
  controller.ensureReady = async () => {};
  controller.currentThreadId = async () => options.snapshot ?? foreground;
  controller.isThreadSelected = async id => foreground === id;
  controller.evaluate = async expression => vm.runInNewContext(expression, { document, window: {} });
  controller.openThreadByDeepLink = async () => assert.fail("不应调用系统 deep link");
  return { controller, clicks };
}

async function rejected(options, code = "desktop_busy", explicitSelection = true) {
  const { controller, clicks } = fixture(options);
  await assert.rejects(controller.selectThread(TARGET, "", { explicitSelection }), { code });
  assert.deepEqual(clicks, []);
}

test("显式 macOS 同 Codex 选择通过原生 ID 匹配本地别名，允许 localized Stop", async () => {
  const { controller, clicks } = fixture();
  const result = await controller.selectThread(TARGET, "", { explicitSelection: true });
  assert.equal(result.selected, true);
  assert.deepEqual(clicks, [TARGET]);
});

for (const [name, blocker, code] of [
  ["真实草稿", 'textarea', "desktop_draft"],
  ["附件", '.composer-attachment-surface', "desktop_attachments"],
  ["审批", '[data-codex-approval-surface="true"]', "desktop_busy"],
  ["alertdialog", '[role="alertdialog"]', "desktop_busy"],
  ["权限对话框", '[role="dialog"]', "desktop_busy"],
  ["权限菜单", '[role="menu"]', "desktop_busy"],
  ["模态界面", '[aria-modal="true"]', "desktop_busy"],
  ["通用 Stop", '[data-codex-stop-button]', "desktop_busy"],
  ["typing", '.typing-indicator[data-visible="true"]', "desktop_busy"],
]) test(`显式选择仍拒绝${name}`, () => rejected({ blocker }, code));

test("跨 agent 无前台 Codex marker 时拒绝", () => rejected({ foreground: "" }));
test("源会话在快照后变化时拒绝", () => rejected({ snapshot: OTHER }));
test("隐式切换仍拒绝 localized Stop", () => rejected({}, "desktop_busy", false));
for (const platform of ["linux", "win32"])
  test(`${platform} 显式切换仍拒绝 localized Stop`, () => rejected({ platform }));

for (const [name, mutate, code = "codex_thread_ambiguous"] of [
  ["目标非本地", rows => rows[1].setAttribute("data-app-action-sidebar-thread-host-id", "remote")],
  ["相同原生 ID 对应冲突别名", (rows, row) => rows.push(row(TARGET, TARGET))],
  ["目标别名同时对应不同原生 ID", (rows, row) => rows.push(row(OTHER, OTHER))],
  ["目标禁用", rows => { rows[1].disabled = true; }, "codex_thread_disabled"],
]) test(`显式选择拒绝${name}`, () => rejected({ rows: mutate }, code));

test("源侧栏身份与真实前台不符时保持严格拒绝", () => rejected({ rows: rows => rows.shift() }));
test("共享窗口恢复路径保持严格拒绝", async () => {
  const { controller, clicks } = fixture();
  controller.options.sharedWindowThreadID = () => TARGET;
  assert.equal(await controller.restoreSharedWindowCodexThread(), "desktop_busy");
  assert.deepEqual(clicks, []);
});

test("相同原生 ID 和相同别名的重复侧栏行只点击一次", async () => {
  const { controller, clicks } = fixture({ rows: (rows, row) => rows.push(row(TARGET, OTHER)) });
  assert.equal((await controller.selectThread(TARGET, "", { explicitSelection: true })).selected, true);
  assert.deepEqual(clicks, [TARGET]);
});

test("源会话和目标相同不触发侧栏操作", async () => {
  const { controller, clicks } = fixture({ foreground: TARGET });
  const result = await controller.selectThread(TARGET, "", { explicitSelection: true });
  assert.equal(result.alreadySelected, true);
  assert.deepEqual(clicks, []);
});
