const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const { CodexDesktopController } = require('../codex_cdp');

const cwd = '/fixture/project';
const id = 'opaque-project';
function hazardousProps() {
  const crossOriginWindow = new Proxy({}, {
    get() { throw new Error('SecurityError: cross-origin Window'); },
    getPrototypeOf() { throw new Error('SecurityError: cross-origin Window'); },
    ownKeys() { throw new Error('SecurityError: cross-origin Window'); },
  });
  const props = { irrelevant: crossOriginWindow, children: { props: { project: { path: cwd, projectId: id } } } };
  Object.defineProperty(props, 'projectId', { enumerable: true, get() { throw new Error('getter must never run'); } });
  props.cycle = props;
  return props;
}
function controllerFor(document) {
  const controller = Object.create(CodexDesktopController.prototype);
  controller.ensureReady = async () => {};
  controller.ensureProjectExpanded = async () => ({ expanded: true });
  controller.evaluate = source => vm.runInNewContext(source, { document }, { timeout: 500 });
  controller.waitFor = async () => true;
  let selected;
  controller.clickDomElement = async source => { selected = await controller.evaluate(source); };
  return { controller, selected: () => selected };
}
function button(props, popup = false) {
  return { __reactFiber$fixture: { memoizedProps: props },
    getBoundingClientRect: () => ({ width: 20, height: 20 }),
    getAttribute: () => null, hasAttribute: key => key === 'aria-haspopup' && popup };
}
function fixture({ duplicate = false, wrongPath = false } = {}) {
  const props = hazardousProps();
  props.canStartNewThread = true;
  props.onStartNewThread = () => {};
  if (wrongPath) props.children.props.project.path = '/different';
  const primary = button(props), menu = button(props, true);
  const outside = button(props);
  const row = { __reactProps$fixture: hazardousProps(), querySelectorAll: () => duplicate ? [primary, menu, button(props)] : [primary, menu] };
  const document = { querySelector: () => row,
    querySelectorAll: selector => selector.includes('project-row') ? [row] : [outside, primary, menu] };
  return { ...controllerFor(document), primary, outside };
}
test('project mapping skips cross-origin proxies and getters while reading nested exact cwd data', async () => {
  const f = fixture();
  assert.equal(await f.controller.projectIdForCwd(cwd), id);
});
test('project creation ignores unsafe retained references and buttons outside the exact project row', async () => {
  const f = fixture();
  await f.controller.startNewThreadInProject(cwd);
  assert.equal(f.selected(), f.primary);
  assert.notEqual(f.selected(), f.outside);
});
test('project creation rejects two eligible buttons instead of guessing', async () => {
  const f = fixture({ duplicate: true });
  await f.controller.startNewThreadInProject(cwd);
  assert.equal(f.selected(), null);
});
test('project creation requires both exact opaque identity and cwd', async () => {
  const f = fixture({ wrongPath: true });
  await f.controller.startNewThreadInProject(cwd);
  assert.equal(f.selected(), null);
});
test('project search bounds a broad cyclic retained graph', async () => {
  const props = {};
  for (let i = 0; i < 400; i++) props[i] = { cycle: props };
  props.last = { projectId: id, path: cwd };
  const row = { __reactProps$fixture: props };
  const f = controllerFor({ querySelectorAll: () => [row] });
  await assert.rejects(f.controller.projectIdForCwd(cwd), /codex_project_not_visible_for_cwd/);
});

async function draftFingerprintReader() {
  const controller = Object.create(CodexDesktopController.prototype);
  controller.ensureReady = async () => {};
  let source;
  controller.evaluate = async value => { source = value; return {}; };
  await controller.currentThreadRuntimeState();
  const start = source.indexOf('const anonymousDraftFingerprint =');
  const end = source.indexOf('const clientThreadID =', start);
  assert.ok(start >= 0 && end > start);
  return (owners, currentThreadId = '') => {
    const nodes = Array.from({ length: 100 }, () => ({ memoizedProps: hazardousProps() }));
    nodes.forEach((node, index) => { node.return = nodes[index + 1] || null; });
    for (const [depth, props] of owners) nodes[depth].memoizedProps = props;
    const composer = { parentElement: null, __reactFiber$fixture: nodes[0] };
    return vm.runInNewContext(`(() => { ${source.slice(start, end)} return anonymousDraftFingerprint(); })()`,
      { composer, currentThreadId }, { timeout: 500 });
  };
}

test('anonymous draft fingerprint retains the bounded legacy reader on every platform', async t => {
  for (const platform of ['darwin', 'win32', 'linux']) {
    platformFor(t, platform);
    const read = await draftFingerprintReader();
    assert.equal(read([[40, { clientThreadId: 'opaque-client-fixture' }]]), 'opaque-client-fixture');
    assert.equal(read([[64, { clientThreadId: 'outside-legacy-bound' }]]), '');
  }
});

const draftID = 'client-new-thread:01234567-89ab-cdef-0123-456789abcdef';
const modernDraftOwner = (browserConversationId = draftID) => ({
  browserConversationId, onPendingThreadCreated() {}, onLocalConversationCreated() {},
});

test('macOS anonymous draft identity follows the owner across changing Fiber depths', async t => {
  platformFor(t, 'darwin');
  const read = await draftFingerprintReader();
  for (const depth of [77, 78, 95]) assert.equal(read([[depth, modernDraftOwner()]]), draftID);
  assert.equal(read([[96, modernDraftOwner()]]), '');
  assert.equal(read([[77, modernDraftOwner()]], 'existing-thread'), '');
});

test('macOS anonymous draft identity accepts repeated ownership and refuses conflicts', async t => {
  platformFor(t, 'darwin');
  const read = await draftFingerprintReader();
  assert.equal(read([[77, modernDraftOwner()], [78, modernDraftOwner()]]), draftID);
  const fallback = [40, { clientThreadId: 'legacy-id' }];
  for (const conflictingID of ['client-new-thread:11234567-89ab-cdef-0123-456789abcdef', 'invalid-id', undefined]) {
    assert.equal(read([fallback, [77, modernDraftOwner()], [78, { ...modernDraftOwner(), browserConversationId: conflictingID }]]), '');
  }
});

test('modern draft identity requires the complete owner contract and exact ID format', async t => {
  platformFor(t, 'darwin');
  const read = await draftFingerprintReader();
  for (const invalid of ['client-new-thread:short', draftID + ' ', draftID.replace('client-new-thread:', ''), null]) {
    assert.equal(read([[77, modernDraftOwner(invalid)]]), '');
  }
  for (const key of ['onPendingThreadCreated', 'onLocalConversationCreated']) {
    const owner = modernDraftOwner(); delete owner[key];
    assert.equal(read([[77, owner]]), '');
  }
});

test('modern draft reader skips field getters without executing them', async t => {
  platformFor(t, 'darwin');
  const read = await draftFingerprintReader();
  for (const key of ['browserConversationId', 'onPendingThreadCreated', 'onLocalConversationCreated']) {
    const owner = modernDraftOwner();
    Object.defineProperty(owner, key, { get() { assert.fail('draft owner getter executed'); } });
    assert.equal(read([[77, owner]]), '');
  }
  const inaccessible = new Proxy({}, { getOwnPropertyDescriptor() { throw new Error('unreadable'); } });
  assert.equal(read([[20, inaccessible], [77, modernDraftOwner()]]), '');
  const legacy = {};
  Object.defineProperty(legacy, 'clientThreadId', { enumerable: true, get() { assert.fail('legacy getter executed'); } });
  assert.equal(read([[40, legacy], [41, { clientThreadId: 'legacy-id' }]]), 'legacy-id');
  assert.equal(read([[40, legacy], [77, modernDraftOwner()]]), draftID);
});

test('non-macOS ignores the modern draft contract and preserves legacy fallback', async t => {
  for (const platform of ['win32', 'linux']) {
    platformFor(t, platform);
    const read = await draftFingerprintReader();
    assert.equal(read([[40, modernDraftOwner()]]), '');
    assert.equal(read([[40, { clientThreadId: 'legacy-id' }], [77, modernDraftOwner()]]), 'legacy-id');
  }
});

const platformRestorations = new WeakSet();
function platformFor(t, platform) {
  if (!platformRestorations.has(t)) {
    const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
    t.after(() => Object.defineProperty(process, 'platform', descriptor));
    platformRestorations.add(t);
  }
  Object.defineProperty(process, 'platform', { value: platform });
}

function modernCreationFixture(change = () => {}) {
  const props = {
    project: { path: cwd, projectId: id },
    onStartNewThread() {},
    newThreadDisabledReason: null,
    newThreadLabel: '在此项目创建对话',
  };
  const primary = button(props);
  const attributes = { 'aria-label': props.newThreadLabel };
  primary.getAttribute = key => attributes[key] ?? null;
  const menu = button(props, true);
  const candidates = [menu, primary];
  const row = {
    __reactProps$fixture: { project: { path: cwd, projectId: id } },
    querySelectorAll: () => candidates,
  };
  const f = { props, primary, attributes, candidates, row };
  change(f);
  const document = {
    querySelector: selector => selector === '[data-app-action-sidebar-project-id="opaque-project"]' ? row : null,
    querySelectorAll: () => [row],
  };
  return { ...controllerFor(document), ...f };
}

for (const platform of ['darwin', 'win32', 'linux']) {
  test(`${platform} only enables the modern project action contract on macOS`, async t => {
    platformFor(t, platform);
    const f = modernCreationFixture();
    await f.controller.startNewThreadInProject(cwd);
    assert.equal(f.selected(), platform === 'darwin' ? f.primary : null);
  });
  test(`${platform} retains the legacy project action contract`, async t => {
    platformFor(t, platform);
    const f = fixture();
    await f.controller.startNewThreadInProject(cwd);
    assert.equal(f.selected(), f.primary);
  });
}

for (const [name, change] of Object.entries({
  'different opaque project identity': f => { f.props.project.projectId = 'another-project'; },
  'different project path': f => { f.props.project.path = '/another/project'; },
  'missing project identity': f => { delete f.props.project.projectId; },
  'different accessible name': f => { f.attributes['aria-label'] = '另一个按钮'; },
  'missing accessible name': f => { delete f.attributes['aria-label']; },
  'empty project action label': f => { f.props.newThreadLabel = ''; f.attributes['aria-label'] = ''; },
  'blank project action label': f => { f.props.newThreadLabel = '  '; f.attributes['aria-label'] = '  '; },
  'unavailable project action': f => { f.props.newThreadDisabledReason = 'busy'; },
  'missing disabled-reason contract': f => { delete f.props.newThreadDisabledReason; },
  'missing action handler': f => { delete f.props.onStartNewThread; },
  'legacy false flag still present': f => { f.props.canStartNewThread = false; },
  'legacy undefined flag still present': f => { f.props.canStartNewThread = undefined; },
  'disabled DOM button': f => { f.primary.disabled = true; },
  'aria-disabled DOM button': f => { f.attributes['aria-disabled'] = 'true'; },
  'hidden button': f => { f.primary.getBoundingClientRect = () => ({ width: 0, height: 0 }); },
  'popup button': f => { f.primary.hasAttribute = key => key === 'aria-haspopup'; },
  'ambiguous eligible buttons': f => { f.candidates.push({ ...f.primary }); },
  'project identity only on a separate ancestor': f => {
    delete f.props.project;
    f.primary.__reactFiber$fixture.return = { memoizedProps: { project: { path: cwd, projectId: id } } };
  },
})) {
  test(`macOS modern project creation rejects ${name}`, async t => {
    platformFor(t, 'darwin');
    const f = modernCreationFixture(change);
    await f.controller.startNewThreadInProject(cwd);
    assert.equal(f.selected(), null);
  });
}

test('project creation explicitly requests the creation expansion policy', async () => {
  const f = fixture();
  const calls = [];
  f.controller.ensureProjectExpanded = async (...args) => { calls.push(args); return { expanded: true }; };
  await f.controller.startNewThreadInProject(cwd);
  assert.deepEqual(calls, [[id, { forCreation: true }]]);
});

function expansionFixture({ hasToggle = false, collapsed = true } = {}) {
  const popup = button({}, true), toggle = button({});
  const selectors = [], clicks = [];
  const row = {
    getBoundingClientRect: () => ({ width: 100, height: 30 }),
    getAttribute: () => collapsed ? 'true' : 'false',
    querySelector(selector) {
      selectors.push(selector);
      return selector.includes(':not([aria-haspopup])') ? (hasToggle ? toggle : null) : popup;
    },
  };
  const controller = Object.create(CodexDesktopController.prototype);
  controller.evaluate = async source => vm.runInNewContext(source, { document: { querySelector: () => row } });
  controller.clickElement = async source => { clicks.push(await controller.evaluate(source)); };
  return { controller, popup, toggle, selectors, clicks };
}

for (const platform of ['darwin', 'win32', 'linux']) {
  for (const forCreation of [false, true]) {
    test(`${platform} creation=${forCreation} preserves the scoped project expansion policy`, async t => {
      platformFor(t, platform);
      const f = expansionFixture();
      const result = await f.controller.ensureProjectExpanded(id, { forCreation });
      const excludePopup = platform === 'darwin' && forCreation;
      assert.equal(result.expanded, true);
      assert.equal(result.alreadyExpanded, excludePopup);
      assert.deepEqual(f.clicks, excludePopup ? [] : [f.popup]);
      assert.ok(f.selectors.every(selector => selector === (excludePopup
        ? 'button[aria-expanded]:not([aria-haspopup])' : 'button[aria-expanded]')));
    });
  }
}

test('macOS project creation still expands a real non-popup toggle', async t => {
  platformFor(t, 'darwin');
  const f = expansionFixture({ hasToggle: true });
  const result = await f.controller.ensureProjectExpanded(id, { forCreation: true });
  assert.deepEqual(f.clicks, [f.toggle]);
  assert.equal(result.alreadyExpanded, false);
});

test('macOS project creation leaves an already expanded row untouched', async t => {
  platformFor(t, 'darwin');
  const f = expansionFixture({ collapsed: false, hasToggle: true });
  const result = await f.controller.ensureProjectExpanded(id, { forCreation: true });
  assert.equal(result.alreadyExpanded, true);
  assert.deepEqual(f.selectors, []);
  assert.deepEqual(f.clicks, []);
});
