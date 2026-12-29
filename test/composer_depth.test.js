const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const { CodexDesktopController } = require('../codex_cdp');

function fixture(depth, mode = 'submit', queue = true, secondOwner = false, modern = false) {
  const events = [];
  const element = (text = '') => ({
    innerText: text,
    getBoundingClientRect: () => ({ width: 20, height: 20 }),
    getAttribute: () => null,
    hasAttribute: () => false,
    matches: () => true,
    querySelectorAll: () => [],
    dispatchEvent: event => { events.push([text, event.type]); },
  });
  const owner = modern
    ? {
      turn: {
        serverInProgress: mode === 'stop',
        hasMessageContent: true,
        transitionBlocksSubmit: false,
      },
      submitDisabled: false,
      isInteractionBlocked: false,
      queuedFollowUpSubmission: queue ? {} : null,
    }
    : { submitButtonMode: mode, isResponseInProgress: mode === 'stop',
      isQueueingEnabled: queue, submitDisabled: false };
  const primary = element('primary');
  primary.__reactFiber$fixture = { memoizedProps: {
    isLoading: false, disabled: false, ariaLabel: 'opaque', Icon: {}, onClick() {},
  } };
  const button = primary.__reactFiber$fixture.memoizedProps;
  const onStop = () => {};
  const modernOwner = {
    turn: { serverInProgress: mode !== 'submit', hasMessageContent: true, isAeon: false },
    followUpAction: queue ? 'queue' : 'steer',
    submitDisabled: false,
    interactionsEnabled: true,
    handleSubmit() {},
    onStop,
  };
  const setModernAction = (action) => {
    button.onClick = action === 'stop' ? onStop : () => {};
    delete button.blockedReasonOpenNonce;
    if (action === 'submit') button.blockedReasonOpenNonce = undefined;
  };
  if (modern) setModernAction(mode === 'stop' ? 'stop' : 'submit');
  let fiber = primary.__reactFiber$fixture;
  for (let i = 1; i <= depth; i++) {
    const props = modern === 'native-submit'
      ? (i === depth - 1 ? { primaryAction: { key: 'send', props: button }, inputInert: false } : {})
      : modern === 'turn' ? (i === depth ? owner : {}) : modern
      ? (i === depth - 1 ? { primaryAction: { props: button }, isInteractionBlocked: false }
        : i === depth ? modernOwner : {})
      : i === depth ? owner : {};
    fiber.return = { memoizedProps: props };
    fiber = fiber.return;
  }
  if (secondOwner) fiber.return = { memoizedProps: { ...owner } };
  if (modern === 'native-submit') {
    button.type = 'submit';
    delete button.blockedReasonOpenNonce;
    primary.getAttribute = key => key === 'type' ? button.type : null;
  }
  const dictation = element();
  // It shares the same owner, but lacks the primary-button contract.
  dictation.__reactFiber$fixture = { memoizedProps: {}, return: fiber };
  const permission = element();
  permission.hasAttribute = key => key === 'data-composer-navigation-target';
  const composer = element('test sentinel');
  composer.querySelectorAll = selector => selector === '[data-composer-navigation-target]'
    ? [permission] : selector === 'button, [role="button"]' ? [dictation, permission, primary] : [];
  const document = { querySelectorAll: selector => selector === '.composer-attachment-surface' ? [] : [composer] };
  const controller = Object.create(CodexDesktopController.prototype);
  controller.ensureReady = async () => {};
  controller.waitFor = async () => true;
  const Event = class { constructor(type) { this.type = type; } };
  controller.evaluate = source => vm.runInNewContext(source, { document, MouseEvent: Event, PointerEvent: Event });
  let clicked;
  controller.clickElement = async source => {
    clicked = await controller.evaluate(source);
    if (!clicked) throw new Error('CDP target element not found');
  };
  return { controller, primary, document, events, setModernAction, getClicked: () => clicked };
}

for (const depth of [26, 60]) {
  for (const [mode, queue, expected] of [['submit', true, 'send'], ['stop', true, 'queue'], ['stop', false, 'guide']]) {
    test(`depth ${depth} resolves ${expected} consistently for readiness and click`, async () => {
      const f = fixture(depth, mode, queue);
      const facts = await f.controller.waitForComposerSendReady(100);
      assert.equal(facts.submission_kind, expected);
      await f.controller.clickComposerPrimaryButton(expected);
      assert.equal(f.getClicked(), f.primary);
    });
  }
  test(`depth ${depth} interrupts only the real Stop button`, async () => {
    const f = fixture(depth, 'stop');
    await f.controller.interrupt();
    assert.equal(f.getClicked(), f.primary);
  });
}

test('deep duplicate owners fail safely and report the reason without input text', async () => {
  const { controller } = fixture(26, 'submit', true, true);
  await assert.rejects(controller.waitForComposerSendReady(1), error => {
    assert.match(error.message, /composer_action_owner_ambiguous/);
    assert.doesNotMatch(error.message, /test sentinel/);
    return true;
  });
  await assert.rejects(controller.clickComposerPrimaryButton(), /control_target_stale/);
});

test('owner beyond the bounded search fails safely', async () => {
  const { controller } = fixture(80);
  await assert.rejects(controller.waitForComposerSendReady(1), /composer_action_owner_ambiguous/);
});

test('the native submit variant can send without the older turn owner', async () => {
  const f = fixture(34, 'submit', false, false, 'native-submit');
  const facts = await f.controller.waitForComposerSendReady(100);
  assert.equal(facts.submission_kind, 'send');
  await f.controller.clickComposerPrimaryButton('send');
  assert.equal(f.getClicked(), f.primary);
  f.primary.disabled = true;
  await assert.rejects(f.controller.clickComposerPrimaryButton('send'), /control_target_stale/);
});

test('a native composer action without submit semantics cannot send', async () => {
  const f = fixture(34, 'submit', false, false, 'native-submit');
  f.primary.__reactFiber$fixture.memoizedProps.type = 'button';
  await assert.rejects(f.controller.clickComposerPrimaryButton('send'), /control_target_stale/);
  assert.equal(f.getClicked(), undefined);
});

for (const [mode, queue, expected] of [['submit', true, 'send'], ['stop', true, 'queue']]) {
  test(`Codex 26.1103 turn owner resolves ${expected} without legacy mode props`, async () => {
    const f = fixture(32, mode, queue, false, 'turn');
    const facts = await f.controller.waitForComposerSendReady(100);
    assert.equal(facts.submission_kind, expected);
    await f.controller.clickComposerPrimaryButton(expected);
    assert.equal(f.getClicked(), f.primary);
  });
}

for (const [mode, queue, expected] of [['submit', false, 'send'], ['follow-up', true, 'queue'], ['follow-up', false, 'guide']]) {
  test(`current Composer resolves ${expected} through the rendered primary action`, async () => {
    const f = fixture(34, mode, queue, false, true);
    const facts = await f.controller.waitForComposerSendReady(100);
    assert.equal(facts.submission_kind, expected);
    await f.controller.clickComposerPrimaryButton(expected);
    assert.equal(f.getClicked(), f.primary);
  });
}

test('current Composer never sends using the Stop or dictation button', async () => {
  const f = fixture(34, 'stop', true, false, true);
  await assert.rejects(f.controller.clickComposerPrimaryButton('queue'), /queue_unavailable/);
  await f.controller.interrupt();
  assert.equal(f.getClicked(), f.primary);
  f.setModernAction('dictation');
  await assert.rejects(f.controller.clickComposerPrimaryButton('queue'), /queue_unavailable/);
});

test('current Composer does not click if the action changes between readiness and click', async () => {
  const f = fixture(34, 'follow-up', true, false, true);
  const evaluate = f.controller.evaluate;
  f.controller.evaluate = (source) => {
    const result = evaluate(source);
    if (source.startsWith('Boolean(')) f.setModernAction('stop');
    return result;
  };
  await assert.rejects(f.controller.clickComposerPrimaryButton('queue'), /CDP target element not found/);
  assert.equal(f.getClicked(), null);
});

for (const queue of [true, false]) {
  test(`committed shared child keeps the current ${queue ? 'queue' : 'guide'} owner`, async () => {
    const f = fixture(4, 'follow-up', queue, false, true);
    const old = [];
    for (let fiber = f.primary.__reactFiber$fixture; fiber; fiber = fiber.return) old.push(fiber);
    const rootState = {};
    const oldRoot = { stateNode: rootState };
    const newRoot = { stateNode: rootState, alternate: oldRoot };
    oldRoot.alternate = newRoot;
    old.at(-1).return = oldRoot;
    const next = old.map(fiber => ({ memoizedProps: { ...fiber.memoizedProps } }));
    for (let i = 0; i < old.length; i++) {
      old[i].alternate = next[i];
      next[i].alternate = old[i];
      next[i].return = next[i + 1] || newRoot;
      old[i].child = i ? old[i - 1] : null;
      next[i].child = i ? next[i - 1] : null;
    }
    oldRoot.child = old.at(-1);
    newRoot.child = next.at(-1);
    // React bailout 将旧 host child 复用于已提交父节点，child.return 仍指向旧父节点。
    next[1].child = old[0];
    next[3].memoizedProps.primaryAction = { props: old[0].memoizedProps };
    // 不应读取未挂载 alternate 的按钮状态。
    next[0].memoizedProps.disabled = true;
    rootState.current = newRoot;
    const facts = await f.controller.waitForComposerSendReady(100);
    assert.equal(facts.submission_kind, queue ? 'queue' : 'guide');
    await f.controller.clickComposerPrimaryButton(queue ? 'queue' : 'guide');
    assert.equal(f.getClicked(), f.primary);
  });
}

test('long committed host trees still identify the submitted button', async () => {
  const f = fixture(30, 'submit', true, false, true);
  const leaf = f.primary.__reactFiber$fixture;
  leaf.stateNode = f.primary;
  // React can keep an alternate on the same DOM button below a deeply nested host.
  let current = leaf;
  while (current.return) current = current.return;
  for (let depth = 0; depth < 300; depth++) current = current.return = { memoizedProps: {} };
  const root = current;
  let child = leaf;
  while (child) {
    child.alternate = { alternate: child, memoizedProps: {} };
    if (child.child) {
      child.child.alternate.return = child.alternate;
      child.alternate.child = child.child.alternate;
    }
    if (child.return) child.return.child = child;
    child = child.return;
  }
  root.stateNode = root.alternate.stateNode = { current: root };
  assert.equal((await f.controller.waitForComposerSendReady(100)).submission_kind, 'send');
  await f.controller.clickComposerPrimaryButton('send');
  assert.equal(f.getClicked(), f.primary);
});


function macIdleFixture() {
  const f = fixture(34, 'submit', false, false, true);
  const button = f.primary.__reactFiber$fixture.memoizedProps;
  let owner, view;
  for (let fiber = f.primary.__reactFiber$fixture; fiber; fiber = fiber.return) {
    if (fiber.memoizedProps.handleSubmit) owner = fiber.memoizedProps;
    if (fiber.memoizedProps.primaryAction) view = fiber.memoizedProps;
  }
  delete button.blockedReasonOpenNonce;
  Object.assign(button, { supportsMorphing: true, followUp: null, blockedReason: null,
    onPreviewClick: undefined, fullBleedIcon: false });
  owner.turn.transitionBlocksSubmit = false;
  let icon = 'M9.33467 16.6663V4.93978L4.6374 9.63704 observed suffix';
  f.primary.getAttribute = key => key === 'aria-label' ? button.ariaLabel : null;
  f.primary.querySelector = () => ({ getAttribute: () => icon });
  return { ...f, button, owner, view, setIcon: value => { icon = value; } };
}
function usePlatform(t, platform) {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: platform });
  t.after(() => Object.defineProperty(process, 'platform', descriptor));
}

test('macOS observed idle text-send is ready and keeps the existing click route in both window states', async t => {
  usePlatform(t, 'darwin');
  for (const hidden of [false, true]) {
    const f = macIdleFixture();
    f.document.hidden = hidden;
    f.controller.send = () => assert.fail('idle-send recognition must not introduce a native dispatch path');
    f.controller.clickComposerTarget = () => assert.fail('unbound send must not use the draft shortcut');
    assert.equal((await f.controller.waitForComposerSendReady(100)).submission_kind, 'send');
    await f.controller.clickComposerPrimaryButton('send');
    assert.equal(f.getClicked(), f.primary);
  }
});

for (const lostReceipt of [false, true]) test(`hidden macOS first text send pins the draft and never replays, lostReceipt=${lostReceipt}`, async t => {
  usePlatform(t, 'darwin');
  const { controller, document, primary, getClicked } = macIdleFixture();
  const root = document.querySelectorAll('[data-codex-composer-root]')[0];
  const draftFingerprint = 'client-new-thread:12345678-1234-1234-1234-123456789abc';
  root.__reactFiber$draft = { memoizedProps: {
    browserConversationId: draftFingerprint, onPendingThreadCreated() {}, onLocalConversationCreated() {},
  } };
  const editor = { ...root, focus() {} };
  const query = root.querySelectorAll;
  root.querySelectorAll = selector => selector.startsWith('textarea,') ? [editor] : query(selector);
  root.contains = el => el === root || el === editor || el === primary;
  for (const [i, el] of [root, editor, primary].entries()) {
    el.isConnected = true;
    el.closest = () => null;
    el.getBoundingClientRect = () => ({ left: i * 20, top: 0, width: 20, height: 20 });
    if (el !== root) el.contains = node => node === el;
  }
  const all = document.querySelectorAll;
  document.querySelectorAll = selector => selector === '[data-above-composer-conversation-id]' ? [] : all(selector);
  Object.assign(document, { hidden: true, visibilityState: 'hidden', elementFromPoint: x => x === 30 ? editor : primary });
  const context = vm.createContext({ document, location: { href: 'app://draft' }, window: { innerWidth: 640, innerHeight: 480 } });
  controller.evaluate = async source => vm.runInContext(source, context);
  const events = [];
  controller.hostConnection = { client: { send: async (method, params) => {
    assert.equal(method, 'Input.dispatchMouseEvent');
    events.push([params.type, params.x]);
    if (lostReceipt && params.x === 50 && params.type === 'mouseReleased') throw new Error('connection lost');
  } } };
  let text = '';
  controller.currentThreadRuntimeState = async () => ({
    client_thread_id: draftFingerprint, composer_available: true, composer_text: text, composer_has_attachments: false,
  });
  controller.insertText = async value => { text = value; };
  controller.waitForComposerSubmission = async () => ({ outcome: 'sent' });
  const pending = controller.sendMessage({ draftFingerprint, text: '首条消息' });
  if (lostReceipt) await assert.rejects(pending, { code: 'delivery_indeterminate' });
  else assert.equal((await pending).outcome, 'sent');
  assert.equal(text, '首条消息');
  assert.equal(controller.hostConnection.submission, undefined);
  assert.equal(getClicked(), undefined);
  assert.deepEqual(events, [['mousePressed', 30], ['mouseReleased', 30], ['mousePressed', 50], ['mouseReleased', 50]]);
});

for (const platform of ['win32', 'linux']) {
  test(`${platform} does not accept the new macOS idle-send contract`, async t => {
    usePlatform(t, platform);
    const f = macIdleFixture();
    await assert.rejects(f.controller.clickComposerPrimaryButton('send'), /queue_unavailable|control_target_stale/);
    assert.equal(f.getClicked(), undefined);
  });
}

test('macOS idle-send refuses incompatible button states and incomplete observed contracts', async t => {
  usePlatform(t, 'darwin');
  const mutations = {
    runningQueue: f => { f.owner.turn.serverInProgress = true; f.owner.followUpAction = 'queue'; },
    runningSteer: f => { f.owner.turn.serverInProgress = true; f.owner.followUpAction = 'steer'; },
    stopCallback: f => { f.button.onClick = f.owner.onStop; },
    preview: f => { f.button.onPreviewClick = () => {}; },
    unnamed: f => { f.button.ariaLabel = ''; },
    emptyTurn: f => { f.owner.turn.hasMessageContent = false; },
    transitionBlocked: f => { f.owner.turn.transitionBlocksSubmit = true; },
    unknownTransition: f => { delete f.owner.turn.transitionBlocksSubmit; },
    stopping: f => { f.owner.isStopping = true; },
    resuming: f => { f.owner.isResumePending = true; },
    followUp: f => { f.button.followUp = 'queue'; },
    noMorphing: f => { f.button.supportsMorphing = false; },
    disabledOwner: f => { f.owner.submitDisabled = true; },
    blockedButton: f => { f.button.blockedReason = 'blocked'; },
    loadingButton: f => { f.button.isLoading = true; },
    disabledDOM: f => { f.primary.disabled = true; },
    disabledView: f => { f.view.isInteractionBlocked = true; },
    disabledInteractions: f => { f.owner.interactionsEnabled = false; },
    differentLabel: f => { f.primary.getAttribute = () => 'another action'; },
    differentIcon: f => { f.setIcon('dictation or resume icon'); },
    missingIcon: f => { f.primary.querySelector = () => null; },
  };
  for (const key of ['followUp', 'blockedReason', 'onPreviewClick', 'fullBleedIcon']) {
    mutations['missing_' + key] = f => { delete f.button[key]; };
  }
  for (const [name, mutate] of Object.entries(mutations)) {
    const f = macIdleFixture(); mutate(f);
    await assert.rejects(f.controller.clickComposerPrimaryButton('send'), /queue_unavailable|control_target_stale/, name);
    assert.equal(f.getClicked(), undefined, name);
  }
});

test('macOS idle-send rejects duplicate eligible buttons and stale actions at click time', async t => {
  usePlatform(t, 'darwin');
  const ambiguous = macIdleFixture();
  const composer = ambiguous.document.querySelectorAll('[data-codex-composer]')[0];
  const query = composer.querySelectorAll;
  composer.querySelectorAll = selector => selector === 'button, [role="button"]'
    ? [...query(selector), { ...ambiguous.primary }] : query(selector);
  await assert.rejects(ambiguous.controller.clickComposerPrimaryButton('send'), /control_target_stale/);
  assert.equal(ambiguous.getClicked(), undefined);
  const stale = macIdleFixture();
  const evaluate = stale.controller.evaluate;
  stale.controller.evaluate = source => {
    const result = evaluate(source);
    if (source.startsWith('Boolean(')) stale.setIcon('changed to another action');
    return result;
  };
  await assert.rejects(stale.controller.clickComposerPrimaryButton('send'), /CDP target element not found/);
  assert.equal(stale.getClicked(), null);
});
