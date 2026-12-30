const assert = require("node:assert/strict");
const test = require("node:test");
const vm = require("node:vm");
const { CodexDesktopController } = require("../codex_cdp");
const { QueueReceipts } = require("../queue_receipts");
const { __test } = require("../index");

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";

function desktop() {
  const controller = new CodexDesktopController();
  const state = { thread: A, clicks: [] };
  const fiber = (props, parent) => ({ memoizedProps: props, return: parent });
  function element(tag, parent, owner, attrs = {}, text = "") {
    const node = {
      tag, innerText: text, parentElement: parent, children: [],
      __reactFiber$test: owner,
      getAttribute: key => attrs[key] ?? null,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 20, height: 24 }),
      scrollIntoView() { state.scrolled = node; },
      contains: el => node === el || node.children.some(child => child.contains(el)),
      querySelectorAll(selector) {
        const selectors = selector.split(", ");
        return this.children.flatMap(child => [
          ...(selectors.includes(child.tag) || selectors.includes('[role="' + child.getAttribute("role") + '"]') ? [child] : []),
          ...child.querySelectorAll(selector),
        ]);
      },
    };
    if (parent) parent.children.push(node);
    return node;
  }
  const list = fiber({ messages: [], isQueueingEnabled: true });
  const footer = element("footer", null, list);
  // Windows preflights the real editor before queueing to avoid replacing
  // an existing local draft or an inline Plan mention.
  const composer = element("form", null, fiber({}));
  composer.closest = () => footer;
  const editor = element("textarea", composer, fiber({}));
  editor.closest = () => null;
  editor.value = "";
  const marker = { getAttribute: () => state.thread, parentElement: footer };
  const document = {
    get hidden() { return state.hidden === true; },
    elementFromPoint: () => state.overlay || state.scrolled,
    querySelectorAll(selector) {
      if (selector === "[data-above-composer-conversation-id]") return [marker];
      if (selector === '[data-thread-scroll-footer="true"]') return [footer];
      if (selector === "[data-codex-composer-root]") return [composer];
      if (selector === '[data-codex-composer="true"], [data-codex-composer]') return [];
      throw new Error(selector);
    },
  };
  const add = (id, text, legacy = false) => {
    const props = legacy ? { messageId: id, messageText: text, isQueueingEnabled: true }
      : { message: { id, text }, position: 1, isQueueingEnabled: true, onDeleteMessage() {}, onSendNowMessage() {} };
    const owner = fiber(props, list);
    const view = fiber({ onDelete() {}, onSendNow() {}, text: text || "image.png" }, owner);
    const root = element("div", footer, owner);
    const body = element("div", root, view);
    element(legacy ? "p" : "div", body, fiber({}, view), legacy ? {} : { role: "group" }, text);
    const controls = element("div", root, view);
    const button = (label, onClick, attrs) => element("button", controls, fiber({ onClick }, view), attrs, label);
    button("排序", () => {}, { "aria-roledescription": "draggable" });
    const guide = button("引导", function guide() {});
    const remove = button("", function remove() {}, { "aria-label": "删除排队的消息" });
    button("更多", () => {}, { "aria-haspopup": "menu" });
    return { root, guide, remove, owner };
  };
  controller.ensureReady = async () => {};
  controller.evaluate = async expression => vm.runInNewContext(expression, { document });
  controller.clickElement = async expression => {
    const target = await controller.evaluate(expression);
    if (!target) throw new Error("CDP target element not found");
    state.clicks.push(target);
  };
  return { controller, state, footer, add, editor };
}

test("Windows 追加消息前拒绝覆盖本机输入框中的草稿", { skip: process.platform !== "win32" }, async () => {
  const { controller, editor } = desktop();
  editor.value = "unfinished";
  controller.resetComposer = async () => assert.fail("must not clear a local draft");
  await assert.rejects(controller.sendMessage({ threadID: A, text: "继续" }), /desktop_draft/);
});

test("兼容旧段落和新版无段落的队列行，排除排序手柄、菜单和无关按钮", async () => {
  const { controller, add, footer } = desktop();
  add("old", "继续", true);
  const row = add("new", "继续");
  row.guide.disabled = true;
  add("attachment", "");
  footer.children.push({ tag: "button", getAttribute: () => null, querySelectorAll: () => [],
    getBoundingClientRect: () => ({ width: 1, height: 1 }),
    __reactFiber$test: { memoizedProps: { message: { id: "unrelated", text: "x" }, isQueueingEnabled: true } } });
  const { items, actions } = JSON.parse(JSON.stringify(await controller.queuedMessageState(A)));
  assert.deepEqual(items.map(item => [item.id, item.content]), [["old", "继续"], ["new", "继续"], ["attachment", "image.png"]]);
  assert.equal(items[1].has_more_actions, true);
  assert.deepEqual(items[1].actions.map(a => [a.label, a.available]), [["引导", false], ["删除排队的消息", true]]);
  assert.deepEqual(actions, []);
});

test("后台队列点击跳过悬停，遮挡或切换线程时不下发点击", async () => {
  const { controller, add, state } = desktop();
  state.hidden = true;
  const row = add("a", "继续");
  const { items } = await controller.queuedMessageState(A);
  const events = [];
  controller.send = async (method, event) => {
    assert.equal(method, "Input.dispatchMouseEvent");
    events.push([event.type, event.x, event.y]);
  };
  const act = () => controller.executeQueuedMessageAction(items[0].actions[0].id, items[0].id, A);
  await act();
  assert.equal(state.scrolled, row.guide);
  assert.deepEqual(events, [["mousePressed", 10, 12], ["mouseReleased", 10, 12]]);
  state.overlay = row.remove;
  await assert.rejects(act(), /control_target_stale/);
  state.overlay = null;
  state.thread = B;
  await assert.rejects(act(), /control_target_stale/);
  assert.equal(events.length, 2);
  assert.equal(state.clicks.length, 0);
});

test("单条动作只命中指定消息，切换线程、禁用或移除后拒绝旧动作", async () => {
  const { controller, add, footer, state } = desktop();
  const first = add("a", "继续");
  const last = add("b", "继续");
  const { items } = await controller.queuedMessageState(A);
  const act = (index, action) => controller.executeQueuedMessageAction(items[index].actions[action].id, items[index].id, A);
  await act(1, 1);
  assert.equal(state.clicks[0], last.remove);
  await act(0, 0);
  assert.equal(state.clicks[1], first.guide);
  state.overlay = first.remove;
  await assert.rejects(act(1, 1), /control_target_stale/);
  state.overlay = null;
  last.remove.disabled = true;
  await assert.rejects(act(1, 1), /control_target_stale/);
  footer.children.shift();
  await assert.rejects(act(0, 0), /control_target_stale/);
  state.thread = B;
  await assert.rejects(act(1, 0), /control_target_stale/);
  await assert.rejects(controller.queuedMessageState(A), /control_target_stale/);
  assert.equal(state.clicks.length, 2);
});

test("串行发送两条同文追加消息，按原生新增 ID 分别关联，消费后清理", async () => {
  const { controller, add, footer } = desktop();
  controller.resetComposer = controller.insertText = async () => {};
  controller.waitForComposerSendReady = async () => ({ submission_kind: "queue" });
  controller.clickComposerPrimaryButton = async () => {
    add("native-" + footer.children.length, "继续");
    return { submission_kind: "queue" };
  };
  add("old", "继续");
  for (const clientMessageID of ["panel", "glasses"]) {
    const receipt = await controller.sendMessage({ threadID: A, clientMessageID, text: "继续" });
    assert.equal(receipt.outcome, "queue_visible");
  }
  const queue = await controller.queuedMessageState(A);
  assert.deepEqual(Array.from(queue.items, item => item.client_message_id), [undefined, "panel", "glasses"]);
  assert.notEqual(__test.queueDirectSignature(queue), __test.queueDirectSignature(await controller.queuedMessageState()));
  footer.children.splice(1, 1);
  const next = await controller.queuedMessageState(A);
  assert.deepEqual(Array.from(next.items, item => item.client_message_id), [undefined, "glasses"]);
  footer.children.length = 0;
  assert.equal(await controller.queuedMessageState(A), null);
  assert.equal(controller.queueReceipts.threads.size, 0);
});

test("延迟挂载仅关联本线程的唯一新项，不按正文认领旧项或改写控制 ID", () => {
  const receipts = new QueueReceipts();
  const old = { id: "old", content: "继续" };
  const added = { id: "new", content: "继续" };
  const queue = { items: [old, added], actions: [] };
  receipts.record(A, "client", "继续", new Set(["old"]), { outcome: "queue_pending" });
  assert.equal(receipts.project(B, queue), queue);
  assert.equal(receipts.project(A, { items: [old] }).items[0], old);
  const projected = receipts.project(A, queue);
  assert.deepEqual(projected.items, [old, { ...added, client_message_id: "client" }]);
  assert.equal(added.client_message_id, undefined);
  assert.equal(receipts.project(A, null), null);
  assert.equal(receipts.project(A, queue), queue);
});

test("前一条同文消息尚未确认时，新提交期间出现的单行不错误归属任一方", async () => {
  const { controller, add } = desktop();
  controller.queueReceipts.record(A, "first", "继续", new Set(), { outcome: "queue_pending" });
  controller.resetComposer = controller.insertText = async () => {};
  controller.waitForComposerSendReady = async () => ({ submission_kind: "queue" });
  controller.clickComposerPrimaryButton = async () => {
    add("unknown", "继续");
    return { submission_kind: "queue" };
  };
  await controller.sendMessage({ threadID: A, clientMessageID: "second", text: "继续" });
  const queue = await controller.queuedMessageState(A);
  assert.equal(queue.items[0].client_message_id, undefined);
});

test("同一窗口有多个新增 ID、正文冲突或回执已过期时不绑定", t => {
  t.mock.timers.enable({ apis: ["Date"], now: 10000 });
  for (const items of [[{ id: "x", content: "继续" }, { id: "y", content: "继续" }], [{ id: "x", content: "其他" }], []]) {
    const receipts = new QueueReceipts();
    receipts.record(A, "client", "继续", new Set(), { outcome: "queue_pending" });
    if (!items.length) t.mock.timers.tick(11000);
    const queue = { items };
    assert.equal(receipts.project(A, queue), queue);
    const later = { items: [{ id: "x", content: "继续" }] };
    assert.equal(receipts.project(A, later), later);
  }
});

function managedDraft() {
  const controller = new CodexDesktopController();
  const state = {
    current_thread_id: "", client_thread_id: "client-new-thread:original",
    composer_available: true, composer_text: "", composer_has_attachments: false,
    running: false, waiting_approval: false,
  };
  const payload = { draftFingerprint: state.client_thread_id, text: "首条消息" };
  const actions = [];
  controller.hostConnection = { client: {
    async send(method, params) {
      assert.equal(method, "Input.dispatchMouseEvent");
      actions.push(params.type);
      if (params.type === "mouseReleased") throw new Error("CDP connection lost");
    },
  } };
  controller.ensureReady = controller.resetComposer = () => assert.fail("不能重新导航或清空草稿");
  controller.evaluate = async () => ({ ...state });
  controller.focusComposer = async () => {};
  controller.insertText = async text => { actions.push("insert"); state.composer_text = text; };
  controller.attachLocalFile = async () => { actions.push("attach"); state.composer_has_attachments = true; };
  controller.waitForComposerSendReady = async () => ({ submission_kind: "submit" });
  controller.clickComposerPrimaryButton = async () => controller.clickPoint({ x: 1, y: 2 });
  return { controller, state, payload, actions };
}

test("共享匿名草稿在聚焦后变化时保留原内容，不写入或提交", async () => {
  for (const change of [
    { current_thread_id: B }, { client_thread_id: "client-new-thread:other" },
    { composer_text: "本地输入" }, { composer_has_attachments: true },
    { composer_available: false }, { running: true }, { waiting_approval: true },
  ]) {
    const { controller, state, payload, actions } = managedDraft();
    controller.focusComposer = async () => Object.assign(state, change);
    await assert.rejects(controller.sendMessage(payload), { code: "draft_stale" });
    assert.deepEqual(actions, []);
  }
});

test("共享草稿缺少身份时不聚焦，上传附件后误切也不继续写入", async () => {
  const { controller, state, payload, actions } = managedDraft();
  controller.focusComposer = async () => actions.push("focus");
  await assert.rejects(controller.sendMessage({ text: payload.text }), { code: "draft_stale" });
  assert.deepEqual(actions, []);
  controller.attachLocalFile = async () => { actions.push("attach"); state.current_thread_id = B; };
  await assert.rejects(controller.sendMessage({ ...payload, attachments: [{ localPath: "fixture" }] }), { code: "draft_stale" });
  assert.deepEqual(actions, ["focus", "attach"]);
});

test("首发按钮就绪后再次核对匿名草稿，拒绝提交混入的本地编辑", async () => {
  const { controller, state, payload, actions } = managedDraft();
  controller.waitForComposerSendReady = async () => {
    state.composer_text += "本地编辑";
    return { submission_kind: "submit" };
  };
  await assert.rejects(controller.sendMessage(payload), { code: "draft_stale" });
  assert.deepEqual(actions, ["insert"]);
});

test("共享匿名草稿首发仅在原生点击派发后丢失回执时报告结果未知", async () => {
  const { controller, payload, actions } = managedDraft();
  payload.attachments = [{ localPath: "fixture" }];
  await assert.rejects(controller.sendMessage(payload), { code: "delivery_indeterminate" });
  assert.deepEqual(actions, ["attach", "insert", "mouseMoved", "mousePressed", "mouseReleased"]);
  assert.equal(controller.hostConnection.submission, undefined);
  const before = managedDraft();
  before.controller.clickComposerPrimaryButton = async () => { throw new Error("control_target_stale"); };
  await assert.rejects(before.controller.sendMessage(before.payload), /^Error: control_target_stale$/);
  assert.deepEqual(before.actions, ["insert"]);
});
