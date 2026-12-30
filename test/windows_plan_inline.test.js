const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const { CodexDesktopController, __test } = require('../codex_cdp');

function fixture({ suffix = ' ', attrs = {}, extra = [], domAttrs = {}, count = 1 } = {}) {
  const properties = { name: 'plan:plan', displayName: 'Plan', path: 'C:\\Users\\tester\\.codex\\plugins\\plan\\SKILL.md', promptLinkLabel: '', ...attrs };
  const mention = { type: { name: 'skillMention' }, nodeSize: 1, attrs: properties };
  const nodes = [mention, ...(suffix ? [{ type: { name: 'text' }, text: suffix }] : []), ...extra];
  const paragraph = { type: { name: 'paragraph' }, childCount: nodes.length, child: index => nodes[index] };
  const doc = { type: { name: 'doc' }, childCount: 1, child: () => paragraph };
  const attributes = {
    'skill-mention-name': 'plan:plan', 'skill-mention-display-name': 'Plan',
    'skill-mention-path': properties.path, 'data-appearance': 'inline-mention',
    'data-prompt-link-label': '$plan:plan', ...domAttrs,
  };
  const domMention = { getAttribute: name => attributes[name], querySelector: () => ({}) };
  const editor = { querySelectorAll: () => Array.from({ length: count }, () => domMention) };
  const view = { dom: editor, state: { doc } };
  const controller = { view };
  editor.__reactFiber$fixture = { memoizedProps: { composerController: controller } };
  return { editor, controller, view, doc, mention };
}
function read(state, platform = 'win32') {
  return vm.runInNewContext(`(() => { ${__test.windowsPlanMentionSource(platform)} return prismWindowsPlanMention(editor); })()`, state);
}

test('Windows Plan mention resolves native positions and exact body without requiring promptLinkLabel attrs', () => {
  const state = fixture({ suffix: '  User body\nsecond line' });
  const result = read(state);
  assert.equal(result.view, state.view);
  assert.equal(result.doc, state.doc);
  assert.equal(result.from, 1);
  assert.equal(result.to, 2);
  assert.equal(result.suffix, '  User body\nsecond line');
});
for (const suffix of ['', ' ', '\n\t']) {
  test(`Plan placeholder suffix is valid ${JSON.stringify(suffix)}`, () => assert.equal(read(fixture({ suffix })).suffix, suffix));
}
for (const options of [
  { attrs: { name: 'other:plan' } }, { attrs: { path: '' } }, { attrs: { displayName: 'Other' } },
  { domAttrs: { 'skill-mention-path': 'different' } }, { domAttrs: { 'data-prompt-link-label': '' } },
  { count: 0 }, { count: 2 }, { extra: [{ type: { name: 'skillMention' } }] },
]) {
  test(`unconfirmed Plan mention fails closed ${JSON.stringify(options)}`, () => assert.equal(read(fixture(options)), null));
}
test('inline Plan matching is Windows only', () => {
  assert.equal(read(fixture(), 'darwin'), null);
  assert.equal(read(fixture(), 'linux'), null);
});
test('destroyed, ambiguous or structurally changed native editors fail closed', () => {
  const destroyed = fixture(); destroyed.view.isDestroyed = true;
  assert.equal(read(destroyed), null);
  const multi = fixture(); multi.doc.childCount = 2;
  assert.equal(read(multi), null);
  const ambiguous = fixture();
  ambiguous.editor.parentElement = { __reactFiber$fixture: { memoizedProps: { composerController: { view: { dom: ambiguous.editor } } } } };
  assert.equal(read(ambiguous), null);
});

function windowsSetPlanMode() {
  return vm.runInNewContext(`(${CodexDesktopController.prototype.setPlanMode.toString().replace('async setPlanMode', 'async function')})`, {
    process: { platform: 'win32' },
    foregroundScopedExpression: (source, thread) => `scoped:${thread}:${source}`,
    windowsPlanMentionSource: () => 'const prismWindowsPlanMention = () => null;',
    composerEditableElementExpression: () => 'editor',
    composerDraftContentStateSource: () => 'const prismComposerDraftContentState = () => ({});',
    goalPlanDOMHelpersSource: () => '',
    managed: { failure: reason => new Error(reason) }, PLAN_ICON_PREFIX: 'plan-icon',
  });
}
function mockController(enabled = false) {
  const calls = [];
  return {
    calls, ensureReady: async () => {}, goalPlanState: async () => ({ plan_mode: { available: true, enabled } }),
    assertForegroundThread: async thread => calls.push(['thread', thread]),
    openSlashCommand: async (...args) => calls.push(['slash', ...args]),
    waitForControl: async (...args) => calls.push(['wait', ...args]),
    setComposerText: async () => { throw new Error('must not replace the native Plan mention'); },
    evaluate: async () => true,
  };
}
test('Windows enable pins thread and retains slash command mention without text restore', async () => {
  const controller = mockController();
  await windowsSetPlanMode().call(controller, true, 'thread-id');
  assert.deepEqual(controller.calls.filter(call => call[0] === 'slash'), [['slash', 'plan-icon', 'thread-id']]);
  assert.equal(controller.calls.filter(call => call[0] === 'thread').length, 2);
  assert.match(controller.calls.find(call => call[0] === 'wait')[1], /^scoped:thread-id:/);
});
test('Windows enable rejects existing user drafts before command insertion', async () => {
  const controller = mockController();
  controller.evaluate = async () => false;
  await assert.rejects(windowsSetPlanMode().call(controller, true, 'thread-id'), /desktop_draft/);
  assert.equal(controller.calls.some(call => call[0] === 'slash'), false);
});
test('Plan requests already in desired state perform no mutations', async () => {
  for (const enabled of [true, false]) {
    const controller = mockController(enabled);
    await windowsSetPlanMode().call(controller, enabled, 'thread-id');
    assert.deepEqual(controller.calls, []);
  }
});
test('Windows inline disable deletes only confirmed mention and whitespace-only placeholder', async () => {
  const controller = mockController(true);
  let mutation;
  controller.evaluate = async source => {
    if (!source.includes('state.view.dispatch')) return true;
    mutation = source.slice(source.indexOf('(() =>'));
    return true;
  };
  await windowsSetPlanMode().call(controller, false, 'thread-id');
  for (const [suffix, expectedEnd] of [[' ', 3], ['\n\t', 4], [' body ', 2]]) {
    let deleted;
    const view = { state: { tr: { delete: (from, to) => { deleted = [from, to]; return 'transaction'; } } }, dispatch: tr => assert.equal(tr, 'transaction') };
    const runnable = mutation.replace('const prismWindowsPlanMention = () => null;', 'const prismWindowsPlanMention = () => stateFixture;');
    assert.equal(vm.runInNewContext(runnable, { editor: {}, stateFixture: { view, from: 1, to: 2, suffix } }), true);
    assert.deepEqual(deleted, [1, expectedEnd]);
  }
});

test('Windows Plan mutation requires a pinned thread and stops on native failure without retry', async () => {
  const controller = mockController();
  await assert.rejects(windowsSetPlanMode().call(controller, true), /requires a thread id/);
  controller.waitForControl = async () => { throw new Error('plan.enable did not settle'); };
  await assert.rejects(windowsSetPlanMode().call(controller, true, 'thread-id'), /did not settle/);
  assert.equal(controller.calls.filter(call => call[0] === 'slash').length, 1);
});

function submitFixture(state, text, path = state.mention.attrs.path) {
  const window = {}, writes = [];
  const { editor, view } = state;
  editor.isConnected = true;
  view.state.tr = { insertText: (body, from, to) => ({ body, from, to }) };
  view.dispatch = transaction => {
    writes.push(transaction);
    view.state.doc = fixture({ suffix: transaction.body }).doc;
  };
  const ok = vm.runInNewContext(`(() => {
    ${__test.windowsPlanMentionSource('win32')}
    return (${__test.beginWindowsPlanSubmission})(editor, 'guard', text, path, prismWindowsPlanMention);
  })()`, { editor, text, path, window, setTimeout: () => 1, clearTimeout: () => {} });
  return { window, writes, ok };
}

test('Windows Plan sends exact literal text after the native mention and pins the document', () => {
  const state = fixture(), text = '中文 *item*\n  [link](url) + C:\\test';
  const { ok, window, writes } = submitFixture(state, text);
  assert.equal(ok, true);
  assert.deepEqual(writes, [{ body: ' ' + text, from: 2, to: 3 }]);
  assert.equal(window.guard.ready(), true);
  assert.equal(window.guard.matches(state.editor, text), true);
  assert.equal(window.guard.matches(state.editor, text + '!'), false);
  assert.equal(window.guard.matches({}, text), false);
  state.view.state.doc = fixture({ suffix: ' ' + text }).doc;
  assert.equal(window.guard.ready(), false);
  window.guard.restore();
  assert.equal(window.guard, undefined);
});

test('Windows Plan never overwrites a changed path or a native user draft', () => {
  for (const res of [submitFixture(fixture(), 'test', 'changed'), submitFixture(fixture({ suffix: ' draft' }), 'test')]) {
    assert.equal(res.ok, false);
    assert.equal(res.writes.length, 0);
    assert.equal(res.window.guard, undefined);
  }
});

test('Windows Plan attachment-only submission preserves placeholder and invalidates disconnected editors', () => {
  const state = fixture();
  const { ok, window, writes } = submitFixture(state, '');
  assert.equal(ok, true);
  assert.equal(writes.length, 0);
  assert.equal(window.guard.ready(), true);
  state.editor.isConnected = false;
  assert.equal(window.guard.ready(), false);
});
