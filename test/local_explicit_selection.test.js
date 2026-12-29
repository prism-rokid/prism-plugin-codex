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
  const draftOptions = options.anonymousDraft;
  let foreground = options.foreground ?? (draftOptions ? "" : SOURCE);
  const clicks = [];
  const evaluations = [];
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
  if (draftOptions) rows.shift();
  options.rows?.(rows, row);
  const blocker = options.blocker;
  const editor = draftOptions ? Object.assign(element({}), {
    value: draftOptions.text ?? "", disabled: Boolean(draftOptions.disabled),
    matches: selector => selector.includes("textarea"), children: [],
    querySelector: () => null,
  }) : null;
  const composer = draftOptions ? Object.assign(element({ "data-codex-composer": "true" }), {
    matches: () => false,
    querySelectorAll: selector => selector.includes("textarea") ? draftOptions.missingEditor ? [] : [editor] : [],
    __reactFiber$fixture: { memoizedProps: {
      browserConversationId: draftOptions.fingerprint ?? `client-new-thread:${OTHER}`,
      onPendingThreadCreated() {}, onLocalConversationCreated() {},
    } },
  }) : null;
  if (draftOptions?.missingOwner) delete composer.__reactFiber$fixture;
  if (draftOptions?.conflictingOwner) composer.__reactFiber$fixture.return = { memoizedProps: {
    browserConversationId: `client-new-thread:${SOURCE}`,
    onPendingThreadCreated() {}, onLocalConversationCreated() {},
  } };
  const document = {
    querySelectorAll(query) {
      return query.split(",").flatMap(s => {
        s = s.trim();
        if (s === '[data-above-composer-conversation-id]') {
          if (!foreground) return [];
          return [{ ...element({ "data-above-composer-conversation-id": foreground }), parentElement: element({}) }];
        }
        if (s === '[data-app-action-sidebar-thread-row]') return rows;
        if (options.fileDraft && s === '.messaging-root [data-role="composer"]') return [Object.assign(element({}), {
          getClientRects: () => options.fileDraft.hiddenComposer ? [] : [1],
          querySelectorAll: selector => selector === 'input[type="file"]' ? [{ files: options.fileDraft.empty ? [] : [{ name: 'pending.txt' }], getClientRects: () => [] }] : [],
        })];
        if (s === '[data-sidebar-destination][aria-current="page"]' && !draftOptions && !foreground && !options.noDestination) return [element({})];
        if (draftOptions && (s === '[data-codex-composer="true"]' || s === '[data-codex-composer]'
          || s === '[data-codex-composer-root]')) return [composer];
        if (draftOptions && (s === 'textarea' || s === '[contenteditable="true"]'
          || s === '[contenteditable="plaintext-only"]')) return s === 'textarea' ? [editor] : [];
        if (s === blocker) return [Object.assign(element({}), { value: "unsent" })];
        if (s.endsWith("button")) return options.localizedStop !== false && (!draftOptions || draftOptions.localizedStop) ? [element({ "aria-label": "停止生成" })] : [];
        return [];
      });
    },
  };
  if (draftOptions) document.querySelector = query => document.querySelectorAll(query)[0] || null;
  const Controller = classes.get(options.platform || "darwin");
  const controller = Object.create(Controller.prototype);
  controller.options = {};
  controller.hostConnection = {};
  controller.ensureReady = async () => {};
  controller.currentThreadId = async () => options.snapshot ?? foreground;
  controller.isThreadSelected = async id => foreground === id;
  controller.evaluate = async expression => {
    evaluations.push(expression);
    return vm.runInNewContext(expression, { document, window: {} });
  };
  controller.openThreadByDeepLink = async () => assert.fail("不应调用系统 deep link");
  return { controller, clicks, evaluations };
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

const draftFingerprint = `client-new-thread:${OTHER}`;

test("显式 macOS 选择可从已核对的空匿名草稿切回唯一已有本地会话", async () => {
  const { controller, clicks } = fixture({ anonymousDraft: {} });
  const result = await controller.selectThread(TARGET, "", { explicitSelection: true, draftFingerprint });
  assert.equal(result.selected, true);
  assert.deepEqual(clicks, [TARGET]);
});

test("显式空草稿选择容许相同原生身份和别名的重复侧栏行", async () => {
  const { controller, clicks } = fixture({ anonymousDraft: {}, rows: (rows, row) => rows.push(row(TARGET, OTHER)) });
  const result = await controller.selectThread(TARGET, "", { explicitSelection: true, draftFingerprint });
  assert.equal(result.selected, true);
  assert.deepEqual(clicks, [TARGET]);
});

async function draftSelectionRefused(options = {}, selection = {}) {
  const { controller, clicks } = fixture({ anonymousDraft: {}, ...options });
  if (options.noHost) {
    controller.hostConnection = null;
    controller.options.getDesktopContext = () => ({ connection: {} });
  }
  let result;
  try {
    result = await controller.selectThread(TARGET, "", { explicitSelection: true, draftFingerprint, ...selection });
  } catch (error) {
    assert.notEqual(error.code, "ERR_ASSERTION", "拒绝不能通过触发深链接断言实现");
    assert.match(String(error.code || error.message), /desktop_|codex_thread_|workspace|draft|not_visible|unavailable|foreground/i);
  }
  assert.notEqual(result?.selected, true);
  assert.deepEqual(clicks, []);
}

for (const [name, options, selection = {}] of [
  ["缺少草稿指纹", {}, { draftFingerprint: "" }],
  ["草稿指纹不匹配", {}, { draftFingerprint: `client-new-thread:${SOURCE}` }],
  ["草稿指纹格式无效", {}, { draftFingerprint: OTHER }],
  ["隐式会话选择", {}, { explicitSelection: false }],
  ["非 macOS Linux", { platform: "linux" }],
  ["非 macOS Windows", { platform: "win32" }],
  ["没有共享宿主", { noHost: true }],
  ["匿名草稿包含正文", { anonymousDraft: { text: "保留这段尚未发送的文字" } }],
  ["编辑器禁用", { anonymousDraft: { disabled: true } }],
  ["缺少可读编辑器", { anonymousDraft: { missingEditor: true } }],
  ["缺少现代草稿 owner", { anonymousDraft: { missingOwner: true } }],
  ["现代草稿 owner 身份冲突", { anonymousDraft: { conflictingOwner: true } }],
  ["当前仍有真实前台会话", { foreground: SOURCE }],
  ["前台快照在读取后改变", { snapshot: SOURCE }],
  ["侧栏仍选中了本地源会话", { rows: (rows, row) => rows.unshift(row(SOURCE, SOURCE, true)) }],
  ["目标别名对应冲突原生身份", { rows: (rows, row) => rows.push(row(OTHER, OTHER)) }],
  ["目标原生身份对应冲突别名", { rows: (rows, row) => rows.push(row(TARGET, TARGET)) }],
  ["目标非本地", { rows: rows => rows[0].setAttribute("data-app-action-sidebar-thread-host-id", "remote") }],
  ["目标禁用", { rows: rows => { rows[0].disabled = true; } }],
  ["localized Stop", { anonymousDraft: { localizedStop: true } }],
  ["附件", { blocker: '.composer-attachment-surface' }],
  ["审批", { blocker: '[data-codex-approval-surface="true"]' }],
  ["alertdialog", { blocker: '[role="alertdialog"]' }],
  ["权限对话框", { blocker: '[role="dialog"]' }],
  ["权限菜单", { blocker: '[role="menu"]' }],
  ["模态界面", { blocker: '[aria-modal="true"]' }],
  ["通用 Stop", { blocker: '[data-codex-stop-button]' }],
  ["typing", { blocker: '.typing-indicator[data-visible="true"]' }],
]) {
  test(`显式空草稿选择仍拒绝${name}`, () => draftSelectionRefused(options, selection));
}

// Dot 前台没有 Codex conversation marker，目标项目会话仍保留 client alias。
test("macOS 共享恢复按目标真实 UUID 返回 Dot 后的既有项目会话", async () => {
  const { controller, clicks } = fixture({ foreground: "", localizedStop: false });
  controller.options.sharedWindowThreadID = () => TARGET;
  assert.equal(await controller.restoreSharedWindowCodexThread(), TARGET);
  assert.deepEqual(clicks, [TARGET]);
});

for (const [name, mutate, code = "codex_thread_ambiguous"] of [
  ["非本地目标", rows => rows[1].setAttribute("data-app-action-sidebar-thread-host-id", "remote")],
  ["冲突目标别名", (rows, row) => rows.push(row(TARGET, TARGET))],
  ["别名重用", (rows, row) => rows.push(row(OTHER, OTHER))],
  ["禁用目标", rows => { rows[1].disabled = true; }, "codex_thread_disabled"],
]) test(`macOS Dot 回切拒绝${name}`, async () => {
  const { controller, clicks } = fixture({ foreground: "", localizedStop: false, rows: mutate });
  controller.options.sharedWindowThreadID = () => TARGET;
  assert.equal(await controller.restoreSharedWindowCodexThread(), code);
  assert.deepEqual(clicks, []);
});

for (const [name, blocker, code] of [
  ["草稿", "textarea", "desktop_draft"],
  ["附件", ".composer-attachment-surface", "desktop_attachments"],
  ["审批", '[data-codex-approval-surface="true"]', "desktop_busy"],
  ["对话框", '[role="dialog"]', "desktop_busy"],
  ["菜单", '[role="menu"]', "desktop_busy"],
]) test(`macOS Dot 回切保留${name}保护`, async () => {
  const { controller, clicks } = fixture({ foreground: "", localizedStop: false, blocker });
  controller.options.sharedWindowThreadID = () => TARGET;
  assert.equal(await controller.restoreSharedWindowCodexThread(), code);
  assert.deepEqual(clicks, []);
});

for (const alias of [TARGET, 'local:' + TARGET]) test(`Dot 回切兼容普通原生行 ${alias}`, async () => {
  const { controller, clicks } = fixture({ foreground: "", localizedStop: false, rows: rows => {
    rows[1].setAttribute('data-app-action-sidebar-thread-id', alias);
  } });
  controller.options.sharedWindowThreadID = () => TARGET;
  assert.equal(await controller.restoreSharedWindowCodexThread(), alias);
  assert.deepEqual(clicks, [TARGET]);
});

test("Dot 回切不会绕过正在输入和停止生成保护", async () => {
  for (const options of [{ localizedStop: true }, { localizedStop: false, blocker: '.typing-indicator[data-visible="true"]' }]) {
    const { controller, clicks } = fixture({ foreground: "", ...options });
    controller.options.sharedWindowThreadID = () => TARGET;
    assert.equal(await controller.restoreSharedWindowCodexThread(), "desktop_busy");
    assert.deepEqual(clicks, []);
  }
});

test("没有激活的 Agent 标记时不以空前台 ID 猜测可回切的会话", async () => {
  const { controller, clicks } = fixture({ foreground: "", localizedStop: false, noDestination: true });
  controller.options.sharedWindowThreadID = () => TARGET;
  assert.equal(await controller.restoreSharedWindowCodexThread(), "codex_thread_not_visible");
  assert.deepEqual(clicks, []);
});

for (const alias of [TARGET, 'local:' + TARGET]) test(`Dot 回切在普通行原生身份冲突时拒绝 ${alias}`, async () => {
  const { controller, clicks } = fixture({ foreground: "", localizedStop: false, rows: rows => {
    rows[1].setAttribute('data-app-action-sidebar-thread-id', alias);
    rows[1].setAttribute('data-sidebar-archive-thread-id', OTHER);
  } });
  controller.options.sharedWindowThreadID = () => TARGET;
  assert.equal(await controller.restoreSharedWindowCodexThread(), 'codex_thread_ambiguous');
  assert.deepEqual(clicks, []);
});

for (const native of [null, '', TARGET]) test(`Dot 回切兼容未暴露冲突证据的普通行 ${native}`, async () => {
  const { controller, clicks } = fixture({ foreground: "", localizedStop: false, rows: rows => {
    rows[1].setAttribute('data-app-action-sidebar-thread-id', TARGET);
    rows[1].setAttribute('data-sidebar-archive-thread-id', native);
  } });
  controller.options.sharedWindowThreadID = () => TARGET;
  assert.equal(await controller.restoreSharedWindowCodexThread(), TARGET);
  assert.equal(clicks.length, 1);
});

test('Dot 回切拒绝附件 surface 尚未挂载但隐藏 file input 已有文件的当前 composer', async () => {
  const { controller, clicks } = fixture({ foreground: "", localizedStop: false, fileDraft: {} });
  controller.options.sharedWindowThreadID = () => TARGET;
  assert.equal(await controller.restoreSharedWindowCodexThread(), 'desktop_attachments');
  assert.deepEqual(clicks, []);
});

for (const fileDraft of [{ empty: true }, { hiddenComposer: true }]) test(`Dot 回切忽略无文件或非当前 composer ${JSON.stringify(fileDraft)}`, async () => {
  const { controller, clicks } = fixture({ foreground: "", localizedStop: false, fileDraft });
  controller.options.sharedWindowThreadID = () => TARGET;
  assert.equal(await controller.restoreSharedWindowCodexThread(), TARGET);
  assert.deepEqual(clicks, [TARGET]);
});

for (const platform of ['linux', 'win32']) test(`${platform} 普通行选择不受 macOS 新保护影响`, async () => {
  const { controller, clicks } = fixture({ platform, foreground: "", localizedStop: false, fileDraft: {}, rows: rows => {
    rows[1].setAttribute('data-app-action-sidebar-thread-id', TARGET);
    rows[1].setAttribute('data-sidebar-archive-thread-id', OTHER);
  } });
  controller.options.sharedWindowThreadID = () => TARGET;
  assert.equal(await controller.restoreSharedWindowCodexThread(), TARGET);
  assert.equal(clicks.length, 1);
});

// Regression: a newly created client-alias source can select an older native row.
for (const alias of [TARGET, `local:${TARGET}`]) {
  for (const localizedStop of [false, true]) test(`client alias source selects ordinary target ${alias}, running=${localizedStop}`, async () => {
    const { controller, clicks, evaluations } = fixture({ localizedStop, rows: rows => {
      rows[1].setAttribute('data-app-action-sidebar-thread-id', alias);
    } });
    if (localizedStop) {
      await assert.rejects(controller.selectThread(TARGET, '', { explicitSelection: true }), { code: 'desktop_busy' });
      assert.deepEqual(clicks, []);
    } else {
      assert.equal((await controller.selectThread(TARGET, '', { explicitSelection: true })).selected, true);
      assert.deepEqual(clicks, [TARGET]);
    }
    assert.equal(evaluations.length, 1);
  });
  for (const [name, options, code] of [
    ['draft', { blocker: 'textarea' }, 'desktop_draft'],
    ['attachment', { fileDraft: {} }, 'desktop_attachments'],
    ['remote host', { remote: true }, 'codex_thread_ambiguous'],
    ['remote kind', { remoteKind: true }, 'codex_thread_ambiguous'],
    ['different native', { differentNative: true }, 'codex_thread_ambiguous'],
    ['disabled', { disabled: true }, 'codex_thread_disabled'],
  ]) test(`ordinary target ${alias} preserves ${name} guard`, async () => {
    await rejected({ localizedStop: false, ...options, rows: rows => {
      rows[1].setAttribute('data-app-action-sidebar-thread-id', alias);
      if (options.remote) rows[1].setAttribute('data-app-action-sidebar-thread-host-id', 'remote');
      if (options.remoteKind) rows[1].setAttribute('data-app-action-sidebar-thread-kind', 'remote');
      if (options.differentNative) rows[1].setAttribute('data-sidebar-archive-thread-id', OTHER);
      if (options.disabled) rows[1].disabled = true;
    } }, code);
  });
}

for (const prefix of ['', 'local:']) for (const localizedStop of [false, true]) {
  test(`ordinary source to client target, prefix=${prefix}, running=${localizedStop}`, async () => {
    const { controller, clicks, evaluations } = fixture({ localizedStop, rows: rows => {
      rows[0].setAttribute('data-app-action-sidebar-thread-id', prefix + SOURCE);
    } });
    if (localizedStop) {
      await assert.rejects(controller.selectThread(TARGET, '', { explicitSelection: true }), { code: 'desktop_busy' });
      assert.deepEqual(clicks, []);
    } else {
      assert.equal((await controller.selectThread(TARGET, '', { explicitSelection: true })).selected, true);
      assert.deepEqual(clicks, [TARGET]);
    }
    assert.equal(evaluations.length, 1);
  });
}

test('duplicate ordinary local target rows use existing navigation', async () => {
  const { controller, clicks } = fixture({ localizedStop: false, rows: (rows, row) => {
    rows[1].setAttribute('data-app-action-sidebar-thread-id', 'local:' + TARGET);
    const duplicate = row(TARGET, OTHER);
    duplicate.setAttribute('data-app-action-sidebar-thread-id', 'local:' + TARGET);
    duplicate.getClientRects = () => [];
    rows.push(duplicate);
  } });
  assert.equal((await controller.selectThread(TARGET, '', { explicitSelection: true })).selected, true);
  assert.deepEqual(clicks, [TARGET]);
});

// The project copy may not have its archive ID yet. Only the fully bound
// recent row may be clicked, never its hidden sibling.
function pendingProjectCopy(options = {}) {
  return { localizedStop: false, rows: (rows, row) => {
    if (!options.clientSource) rows[0].setAttribute('data-app-action-sidebar-thread-id', 'local:' + SOURCE);
    const pending = row(options.native ?? null, OTHER, Boolean(options.selected));
    if (options.remote) pending.setAttribute('data-app-action-sidebar-thread-host-id', 'remote');
    if (!options.visible) pending.getClientRects = () => [];
    pending.click = () => assert.fail('an unbound project copy must not be clicked');
    rows.unshift(pending);
  } };
}

for (const clientSource of [true, false]) {
  test(`verified recent row is selectable with hidden unbound project copy, clientSource=${clientSource}`, async () => {
    const { controller, clicks } = fixture(pendingProjectCopy({ clientSource }));
    assert.equal((await controller.selectThread(TARGET, '', { explicitSelection: true })).selected, true);
    assert.deepEqual(clicks, [TARGET]);
  });
  test(`unbound duplicate cannot bypass Stop, clientSource=${clientSource}`, () =>
    rejected({ ...pendingProjectCopy({ clientSource }), localizedStop: true }));
}
for (const options of [{ visible: true }, { remote: true }, { selected: true }, { native: OTHER }, { native: 'unknown' }]) {
  test(`unverified or conflicting project copy fails closed: ${JSON.stringify(options)}`, () =>
    rejected(pendingProjectCopy(options), 'codex_thread_ambiguous'));
}

for (const [name, options, code] of [
  ['draft', { blocker: 'textarea' }, 'desktop_draft'],
  ['attachment', { fileDraft: {} }, 'desktop_attachments'],
  ['approval', { blocker: '[data-codex-approval-surface="true"]' }, 'desktop_busy'],
]) test(`ordinary source to client target preserves ${name}`, async () => {
  await rejected({ localizedStop: false, ...options, rows: rows => {
    rows[0].setAttribute('data-app-action-sidebar-thread-id', 'local:' + SOURCE);
  } }, code);
});
