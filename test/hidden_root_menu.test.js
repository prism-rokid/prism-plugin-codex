const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const { CodexDesktopController, __test } = require('../codex_cdp');

function fixture() {
  const rect = { left: 10, top: 20, width: 60, height: 30 };
  const target = {
    isConnected: true, disabled: false,
    getBoundingClientRect: () => ({ ...rect }),
    getAttribute: () => null,
    closest: () => null,
    contains: el => el === target,
  };
  const root = { ...target, contains: el => el === target || el === root };
  const marker = { parentElement: root, getAttribute: () => 'thread-a' };
  const state = { targets: [target], roots: [root], markers: [marker], hit: target };
  const context = vm.createContext({
    window: { innerWidth: 800, innerHeight: 600 }, location: { href: 'http://local/thread-a' },
    document: {
      hidden: true, visibilityState: 'hidden',
      querySelectorAll(selector) {
        if (selector === '[data-codex-composer-root]') return state.roots;
        if (selector === '[data-above-composer-conversation-id]') return state.markers;
        return state.targets;
      },
      elementFromPoint: () => state.hit,
    },
  });
  const run = (validate = false) => vm.runInContext(__test.hiddenRootMenuClickExpression('permission', 'token', validate), context);
  return { rect, target, root, marker, state, context, run };
}

test('hidden root snapshot validates the same owner and is consumed exactly once', () => {
  const f = fixture();
  assert.deepEqual(JSON.parse(JSON.stringify(f.run())), { x: 40, y: 35 });
  assert.ok(f.run(true));
  assert.equal(f.run(true), null);
});

for (const [name, change] of Object.entries({
  ambiguousTarget: f => f.state.targets.push({ ...f.target }),
  ambiguousComposer: f => f.state.roots.push({ ...f.root }),
  wrongOwner: f => { f.root.contains = () => false; },
  disabled: f => { f.target.disabled = true; },
  ariaDisabled: f => { f.target.getAttribute = () => 'true'; },
  inert: f => { f.target.closest = () => ({}); },
  detached: f => { f.target.isConnected = false; },
  obscured: f => { f.state.hit = {}; },
  outsideViewport: f => { f.rect.left = -100; },
  invalidRect: f => { f.rect.left = NaN; },
  visibleWindow: f => { f.context.document.hidden = false; },
  inconsistentWindow: f => { f.context.document.visibilityState = 'visible'; },
  ambiguousSession: f => f.state.markers.push({ ...f.marker }),
})) {
  test(`hidden root refuses ${name} before dispatch`, () => {
    const f = fixture(); change(f); assert.equal(f.run(), null);
  });
}

for (const [name, change] of Object.entries({
  targetReplacement: f => { f.state.targets = [{ ...f.target }]; f.root.contains = () => true; f.state.hit = f.state.targets[0]; f.state.targets[0].contains = () => true; },
  ownerReplacement: f => { f.state.roots = [{ ...f.root }]; },
  moved: f => { f.rect.left += 1; },
  resized: f => { f.rect.width += 1; },
  viewportChanged: f => { f.context.window.innerWidth += 1; },
  sessionChanged: f => { f.marker.getAttribute = () => 'thread-b'; },
  markerRemoved: f => { f.state.markers = []; },
  markerReplaced: f => { f.state.markers = [{ ...f.marker }]; },
  routeChanged: f => { f.context.location.href += '/other'; },
  expired: f => { f.context.window.token.createdAt -= 2001; },
  becameVisible: f => { f.context.document.hidden = false; },
  becameObscured: f => { f.state.hit = {}; },
})) {
  test(`hidden root refuses stale ${name}`, () => {
    const f = fixture(); assert.ok(f.run()); change(f); assert.equal(f.run(true), null);
  });
}

function controller(t, platform = 'darwin') {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: platform });
  t.after(() => Object.defineProperty(process, 'platform', descriptor));
  const c = new CodexDesktopController();
  const f = fixture();
  c.evaluate = async source => source === 'document.hidden' ? f.context.document.hidden : vm.runInContext(source, f.context);
  c.ensureReady = c.closeVisibleMenus = async () => {};
  c.waitFor = async () => {};
  c.events = [];
  c.send = async (method, params) => { c.events.push({ method, ...params }); };
  c.clickElement = async () => { c.events.push('ordinary-click'); };
  return { c, f };
}

const draftFingerprint = 'client-new-thread:12345678-1234-1234-1234-123456789abc';

function draftController(t, platform = 'darwin') {
  const result = controller(t, platform);
  const { c, f } = result;
  c.hostConnection = {};
  f.state.markers = [];
  const props = {
    browserConversationId: draftFingerprint,
    onPendingThreadCreated() {},
    onLocalConversationCreated() {},
  };
  const composer = { ...f.target, __reactFiber$draft: { memoizedProps: props } };
  f.state.composers = [composer];
  f.root.contains = el => el === f.target || el === f.state.composers[0] || el === f.root;
  const querySelectorAll = f.context.document.querySelectorAll;
  f.context.document.querySelectorAll = selector => selector === '[data-codex-composer="true"], [data-codex-composer]'
    ? f.state.composers : querySelectorAll(selector);
  f.context.window.draftClickTarget = f.target;
  return { ...result, composer, props };
}

const draftActions = {
  permission: c => c.openPermissionMenu(draftFingerprint),
  intelligence: c => c.openIntelligenceMenu(draftFingerprint),
  composer: c => c.clickComposerOrQueueElement('window.draftClickTarget', '', draftFingerprint),
};

for (const [name, action] of Object.entries(draftActions)) {
  test(`anonymous draft ${name} uses two guarded snapshots and native press/release`, async t => {
    const { c, f } = draftController(t);
    const evaluate = c.evaluate;
    let snapshots = 0;
    c.evaluate = async source => {
      if (source.includes('const previous = window[key]')) snapshots += 1;
      return evaluate(source);
    };
    await action(c);
    assert.equal(snapshots, 2);
    assert.deepEqual(c.events.map(e => e.type), ['mousePressed', 'mouseReleased']);
    assert.ok(c.events.every(e => e.method === 'Input.dispatchMouseEvent' && e.x === 40 && e.y === 35));
  });
}

for (const [name, change] of Object.entries({
  fingerprintChanged: f => { f.props.browserConversationId = 'client-new-thread:87654321-1234-1234-1234-123456789abc'; },
  composerReplaced: f => { f.f.state.composers = [{ ...f.composer }]; },
  formalThreadAppeared: f => { f.f.state.markers = [f.f.marker]; },
  rootReplaced: f => { f.f.state.roots = [{ ...f.f.root }]; },
  obscured: f => { f.f.state.hit = {}; },
})) {
  for (const action of ['permission', 'composer']) test(`anonymous draft ${action} refuses stale ${name} before mouse dispatch`, async t => {
    const f = draftController(t);
    const evaluate = f.c.evaluate;
    f.c.evaluate = async source => {
      if (source.includes('const previous = window[key]') && source.includes('if (true)')) change(f);
      return evaluate(source);
    };
    await assert.rejects(draftActions[action](f.c), /control_target_stale/);
    assert.deepEqual(f.c.events, []);
  });
}

for (const [name, change] of Object.entries({
  fingerprintMismatch: f => { f.props.browserConversationId = 'client-new-thread:87654321-1234-1234-1234-123456789abc'; },
  composerOutsideRoot: f => { f.f.root.contains = el => el === f.f.target; },
  formalThread: f => { f.f.state.markers = [f.f.marker]; },
})) {
  test(`anonymous draft refuses initial ${name}`, async t => {
    const f = draftController(t);
    change(f);
    await assert.rejects(f.c.openPermissionMenu(draftFingerprint), /control_target_stale/);
    assert.deepEqual(f.c.events, []);
  });
}

test('foreground anonymous draft preserves ordinary clicks', async t => {
  const { c, f } = draftController(t);
  f.context.document.hidden = false;
  await c.openPermissionMenu(draftFingerprint);
  await c.clickComposerOrQueueElement('window.draftClickTarget', '', draftFingerprint);
  assert.deepEqual(c.events, ['ordinary-click', 'ordinary-click']);
});

test('anonymous draft dispatched press failure is never replayed', async t => {
  const { c } = draftController(t);
  c.send = async (method, params) => { c.events.push(params.type); throw new Error('connection closed'); };
  await assert.rejects(c.openIntelligenceMenu(draftFingerprint), /connection closed/);
  assert.deepEqual(c.events, ['mousePressed']);
});

for (const fingerprint of ['', 'client-new-thread:invalid']) {
  test(`anonymous draft without a valid fingerprint preserves ordinary clicks (${fingerprint || 'missing'})`, async t => {
    const { c } = draftController(t);
    await c.openPermissionMenu(fingerprint);
    await c.clickComposerOrQueueElement('window.draftClickTarget', '', fingerprint);
    assert.deepEqual(c.events, ['ordinary-click', 'ordinary-click']);
  });
}

for (const platform of ['win32', 'linux']) {
  test(`anonymous draft ${platform} preserves ordinary clicks`, async t => {
    const { c } = draftController(t, platform);
    await c.openIntelligenceMenu(draftFingerprint);
    await c.clickComposerOrQueueElement('window.draftClickTarget', '', draftFingerprint);
    assert.deepEqual(c.events, ['ordinary-click', 'ordinary-click']);
  });
}

for (const method of ['openPermissionMenu', 'openIntelligenceMenu']) {
  test(`${method} hidden macOS sends only guarded native press/release`, async t => {
    const { c } = controller(t);
    await c[method]();
    assert.deepEqual(c.events.map(e => e.type), ['mousePressed', 'mouseReleased']);
    assert.ok(c.events.every(e => e.method === 'Input.dispatchMouseEvent' && e.x === 40 && e.y === 35));
  });
  test(`${method} never retries after dispatched click when menu does not open`, async t => {
    const { c } = controller(t);
    c.waitFor = async () => { throw new Error('menu timeout'); };
    await assert.rejects(c[method](), /menu timeout/);
    assert.deepEqual(c.events.map(e => e.type), ['mousePressed', 'mouseReleased']);
  });
}

for (const platform of ['win32', 'linux']) {
  test(`${platform} preserves the ordinary click path`, async t => {
    const { c } = controller(t, platform);
    await c.openPermissionMenu();
    assert.deepEqual(c.events, ['ordinary-click']);
  });
}

test('foreground macOS preserves the ordinary click path', async t => {
  const { c, f } = controller(t); f.context.document.hidden = false;
  await c.openIntelligenceMenu();
  assert.deepEqual(c.events, ['ordinary-click']);
});

test('connection changes before the press cancel the hidden click', async t => {
  const { c } = controller(t);
  const evaluate = c.evaluate;
  c.evaluate = async source => {
    const result = await evaluate(source);
    if (source.includes('if (true)')) c.hostConnection = {};
    return result;
  };
  await assert.rejects(c.openPermissionMenu(), /control_target_stale/);
  assert.deepEqual(c.events, []);
});

test('a failed dispatched press is never replayed', async t => {
  const { c } = controller(t);
  c.send = async (method, params) => { c.events.push(params.type); throw new Error('connection closed'); };
  await assert.rejects(c.openIntelligenceMenu(), /connection closed/);
  assert.deepEqual(c.events, ['mousePressed']);
});

test('a concurrent root click cannot duplicate the pending click', async t => {
  const { c } = controller(t);
  let resolve;
  c.send = async (method, params) => {
    c.events.push(params.type);
    if (params.type === 'mousePressed') await new Promise(r => { resolve = r; });
  };
  const pending = c.openIntelligenceMenu();
  while (!resolve) await new Promise(r => setImmediate(r));
  await assert.rejects(c.openPermissionMenu(), /control_target_stale/);
  resolve(); await pending;
  assert.deepEqual(c.events, ['mousePressed', 'mouseReleased']);
});

test('anonymous drafts retain the ordinary menu click path', async t => {
  const { c, f } = controller(t);
  f.state.markers = [];
  await c.openPermissionMenu();
  assert.deepEqual(c.events, ['ordinary-click']);
});
