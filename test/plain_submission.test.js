"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { __test, CodexDesktopController } = require("../codex_cdp");

function fixture() {
  const editor = { isConnected: true };
  const doc = { text: "" };
  const modes = [];
  const controller = {
    view: { dom: editor, state: { doc } },
    plainTextMode: false,
    get persistedTextFormat() { return this.plainTextMode ? "plain" : "markdown"; },
    getPersistedText(doc) { return this.plainTextMode ? doc.text : doc.text.replace(/[.~]/g, "\\$&"); },
    setPlainTextMode(plain) { modes.push(plain); this.plainTextMode = plain; },
  };
  editor.__reactFiber$test = { memoizedProps: { composerController: controller } };
  const renderer = { window: {}, editor, setTimeout(fn) { renderer.expire = fn; }, clearTimeout() {} };
  const begin = () => vm.runInNewContext(`(${__test.beginPlainSubmission})(editor, "k")`, renderer);
  return { editor, doc, controller, renderer, modes, begin };
}

test("native submission preserves dots, tildes, backslashes and newlines without changing the next draft", () => {
  const { editor, doc, controller, renderer, modes, begin } = fixture();
  assert.equal(begin(), true);
  doc.text = "hw.model ~ abc\\.xyz\nC:\\tmp\\1";
  assert.equal(renderer.window.k.matches(editor, doc.text), true);
  assert.equal(renderer.window.k.matches(editor, "other"), false);
  assert.equal(renderer.window.k.matches({}, doc.text), false);
  renderer.window.k.restore();
  assert.deepEqual(modes, [true, false]);
  assert.equal(renderer.window.k, undefined);
  assert.equal(controller.plainTextMode, false);
});

test("never toggle another editor, a legacy composer, or existing plain mode", () => {
  for (const change of [f => { f.controller.view.dom = {}; },
    f => { delete f.controller.setPlainTextMode; }, f => { f.controller.plainTextMode = true; }]) {
    const f = fixture();
    change(f);
    assert.equal(f.begin(), false);
    assert.deepEqual(f.modes, []);
  }
});

test("renderer timeout restores the same controller after disconnect without touching its replacement", () => {
  for (const replace of [true, false]) {
    const f = fixture();
    assert.equal(f.begin(), true);
    if (replace) f.controller.view = {};
    f.renderer.expire();
    assert.deepEqual(f.modes, replace ? [true] : [true, false]);
    assert.equal(f.renderer.window.k, undefined);
  }
});

test("abort before a stale click and restore even when the pre-submit check fails", async () => {
  const c = new CodexDesktopController();
  const events = [];
  c.resetComposer = c.assertForegroundThread = async () => {};
  c.insertText = async () => events.push("insert");
  c.waitForComposerSendReady = async () => ({ submission_kind: "submit" });
  c.clickComposerPrimaryButton = async () => assert.fail("unexpected click");
  c.evaluate = async expr => {
    if (expr.includes("?.restore()")) { events.push("restore"); return; }
    if (expr.includes("?.matches(")) return false;
    return true;
  };
  await assert.rejects(c.sendMessage({ text: "hw.model ~ test" }), { code: "draft_stale" });
  assert.deepEqual(events, ["insert", "restore"]);
});

test("a late local draft is preserved and prevents insertion", () => {
  const f = fixture();
  f.doc.text = "local edits";
  assert.equal(f.begin(), "draft_stale");
  assert.deepEqual(f.modes, []);
});

test("button resolution rejects a changed editor, expired handle or edited document", () => {
  for (const change of [f => f.renderer.expire(), f => { f.controller.plainTextMode = false; },
    f => { f.editor.isConnected = false; }, f => { f.controller.view.state.doc = { text: "another draft" }; }]) {
    const f = fixture();
    f.begin();
    f.doc.text = "~test";
    assert.equal(f.renderer.window.k.ready(), false);
    assert.ok(f.renderer.window.k.matches(f.editor, "~test"));
    assert.ok(f.renderer.window.k.ready());
    change(f);
    assert.ok(!f.renderer.window.k?.ready());
  }
});
