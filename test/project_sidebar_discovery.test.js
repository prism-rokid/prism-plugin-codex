const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const { CodexDesktopController } = require('../codex_cdp');

const cwd = '/fixture/Prism';
function platformFor(t, value) {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value });
  t.after(() => Object.defineProperty(process, 'platform', descriptor));
}
function fixture({ open = false, path = cwd, retained = true } = {}) {
  const clicks = [], created = [];
  const shellAttributes = { 'data-app-shell-responsive-sidebar': 'false' };
  const shell = { isConnected: true, getAttribute: key => Object.hasOwn(shellAttributes, key) ? shellAttributes[key]
    : ['data-app-shell-sidebar-open', 'data-app-shell-page-sidebar'].includes(key) ? String(open) : null };
  const attributes = { 'aria-controls': 'app-shell-sidebar', 'data-app-shell-sidebar-trigger': 'true', 'data-app-shell-sidebar-toggle': 'true' };
  const toggle = {
    isConnected: true, disabled: false,
    getAttribute: key => key === 'aria-expanded' ? String(open) : attributes[key] ?? null,
    hasAttribute: key => Object.hasOwn(attributes, key),
    getBoundingClientRect: () => ({ width: 20, height: 20 }),
    click() { open = !open; clicks.push(open ? 'open' : 'close'); },
  };
  const shells = [shell], toggles = [toggle];
  const row = { __reactProps$fixture: { project: { path, projectId: 'opaque-prism' } } };
  const rows = [row];
  const panel = { isConnected: true,
    getBoundingClientRect: () => ({ width: open ? 240 : 0, height: open ? 800 : 0 }),
    querySelectorAll: selector => selector === '[data-app-action-sidebar-project-row]' ? rows : [],
  };
  shell.contains = node => node === panel || toggles.includes(node);
  const document = { querySelectorAll(selector) {
    if (selector === '[data-app-shell-sidebar-open]') return shells;
    if (selector === 'button[data-app-shell-sidebar-toggle]') return toggles;
    if (selector === '[data-app-action-sidebar-project-row]') return open || retained ? rows : [];
    return [];
  }, getElementById: id => id === 'app-shell-sidebar' ? panel : null };
  const context = vm.createContext({ document });
  const controller = Object.create(CodexDesktopController.prototype);
  controller.ensureReady = async () => {};
  controller.evaluate = async source => vm.runInContext(source, context, { timeout: 500 });
  controller.startNewThreadInResolvedProject = async (id, path) => { created.push([id, path]); };
  return { controller, clicks, created, shell, toggle, shells, toggles, attributes, shellAttributes, context, panel, rows,
    open: () => open, setOpen: value => { open = value; } };
}

test('macOS discovers exact cwd after opening a closed sidebar and restores it', async t => {
  platformFor(t, 'darwin');
  const f = fixture();
  await f.controller.startNewThreadInProject(cwd);
  assert.deepEqual(f.created, [['opaque-prism', cwd]]);
  assert.deepEqual(f.clicks, ['open', 'close']);
  assert.equal(f.open(), false);
  assert.equal(Object.keys(f.context).some(key => key.startsWith('__prismCreationSidebar_')), false);
});

test('macOS preserves sidebar state on a wrong path and never invokes creation', async t => {
  platformFor(t, 'darwin');
  const f = fixture({ path: '/different/Prism' });
  await assert.rejects(f.controller.startNewThreadInProject(cwd), /codex_project_not_visible_for_cwd/);
  assert.deepEqual(f.created, []);
  assert.deepEqual(f.clicks, ['open', 'close']);
});

test('macOS restores sidebar when exact project creation fails', async t => {
  platformFor(t, 'darwin');
  const f = fixture();
  const failure = new Error('fixture creation failure');
  f.controller.startNewThreadInResolvedProject = async () => { throw failure; };
  await assert.rejects(f.controller.startNewThreadInProject(cwd), error => error === failure);
  assert.deepEqual(f.clicks, ['open', 'close']);
});

for (const [name, change] of Object.entries({
  'ambiguous shell': f => f.shells.push({ ...f.shell }),
  'ambiguous toggle': f => f.toggles.push({ ...f.toggle }),
  'missing controls': f => { delete f.attributes['aria-controls']; },
  'missing trigger contract': f => { delete f.attributes['data-app-shell-sidebar-trigger']; },
  'a responsive sidebar': f => { f.shellAttributes['data-app-shell-responsive-sidebar'] = 'true'; },
  'inconsistent page-sidebar state': f => { f.shellAttributes['data-app-shell-page-sidebar'] = 'true'; },
  'disabled toggle': f => { f.toggle.disabled = true; },
  'popup toggle': f => { f.attributes['aria-haspopup'] = 'menu'; },
  'hidden toggle': f => { f.toggle.getBoundingClientRect = () => ({ width: 0, height: 0 }); },
  'unexpected controlled sidebar': f => { f.attributes['aria-controls'] = 'different-sidebar'; },
  'visible root with closed shell': f => { f.panel.getBoundingClientRect = () => ({ width: 240, height: 800 }); },
  'inconsistent expanded state': f => { f.toggle.getAttribute = () => 'true'; },
})) test(`macOS refuses sidebar recovery with ${name}`, async t => {
  platformFor(t, 'darwin');
  const f = fixture({ path: '/different/Prism' }); change(f);
  await assert.rejects(f.controller.startNewThreadInProject(cwd), /codex_project_not_visible_for_cwd/);
  assert.deepEqual(f.clicks, []);
  assert.deepEqual(f.created, []);
});

for (const [name, change] of Object.entries({
  'the user closes it': f => f.setOpen(false),
  'the shell is replaced': f => { f.shell.isConnected = false; },
  'the toggle is disconnected without a replacement': f => { f.toggle.isConnected = false; },
  'a second toggle appears': f => { f.toggles.push({ ...f.toggle }); },
  'the old toggle is still attached': f => { f.toggles[0] = { ...f.toggle }; },
  'a replacement is outside the original shell': f => {
    f.toggles[0] = { ...f.toggle }; f.toggle.isConnected = false;
    f.shell.contains = node => node === f.panel;
  },
  'a replacement controls another panel': f => {
    f.toggles[0] = { ...f.toggle }; f.toggle.isConnected = false;
    f.attributes['aria-controls'] = 'another-sidebar';
  },
  'a replacement has a popup': f => {
    f.toggles[0] = { ...f.toggle }; f.toggle.isConnected = false;
    f.attributes['aria-haspopup'] = 'menu';
  },
  'the panel is replaced': f => { f.panel.isConnected = false; },
  'a different app replaces project rows': f => { f.rows.length = 0; },
  'the controlled sidebar changes': f => { f.attributes['aria-controls'] = 'another-sidebar'; },
})) test(`macOS avoids restoring sidebar when ${name}`, async t => {
  platformFor(t, 'darwin');
  const f = fixture();
  f.controller.startNewThreadInResolvedProject = async () => change(f);
  await f.controller.startNewThreadInProject(cwd);
  assert.deepEqual(f.clicks, ['open']);
});

test('macOS restores the same sidebar after the draft toolbar remounts', async t => {
  platformFor(t, 'darwin');
  const f = fixture();
  f.controller.startNewThreadInResolvedProject = async () => {
    f.toggles[0] = { ...f.toggle };
    f.toggle.isConnected = false;
    f.toggle.click = () => assert.fail('must not click the detached toolbar');
  };
  await f.controller.startNewThreadInProject(cwd);
  assert.deepEqual(f.clicks, ['open', 'close']);
  assert.equal(f.open(), false);
});

test('macOS refuses to open a replacement page after initial lookup', async t => {
  platformFor(t, 'darwin');
  const f = fixture();
  f.controller.projectIdForCwd = async () => { f.controller.pageTarget = {}; return 'old-id'; };
  await assert.rejects(f.controller.startNewThreadInProject(cwd), /page changed/);
  assert.deepEqual(f.clicks, []);
  assert.deepEqual(f.created, []);
});

test('macOS keeps a visible sidebar untouched', async t => {
  platformFor(t, 'darwin');
  const f = fixture({ open: true });
  await f.controller.startNewThreadInProject(cwd);
  assert.deepEqual(f.clicks, []);
});

test('macOS rechecks a transient missing mapping before changing the sidebar', async t => {
  platformFor(t, 'darwin');
  const f = fixture({ open: true });
  let reads = 0;
  f.controller.projectIdForCwd = async () => {
    if (++reads === 1) throw new Error(`codex_project_not_visible_for_cwd: ${cwd}`);
    return 'opaque-prism';
  };
  await f.controller.startNewThreadInProject(cwd);
  assert.deepEqual(f.clicks, []);
  assert.deepEqual(f.created, [['opaque-prism', cwd]]);
  assert.equal(reads, 2);
});

test('macOS opens a closed sidebar even if retained project data is readable', async t => {
  platformFor(t, 'darwin');
  const f = fixture();
  f.controller.projectIdForCwd = async () => 'opaque-prism';
  f.controller.startNewThreadInResolvedProject = async () => assert.equal(f.open(), true);
  await f.controller.startNewThreadInProject(cwd);
  assert.deepEqual(f.clicks, ['open', 'close']);
});

test('macOS does not retry a project creation error as a discovery error', async t => {
  platformFor(t, 'darwin');
  const f = fixture({ open: true });
  let creates = 0;
  const error = new Error(`codex_project_not_visible_for_cwd: ${cwd}`);
  f.controller.startNewThreadInResolvedProject = async () => { creates++; throw error; };
  await assert.rejects(f.controller.startNewThreadInProject(cwd), value => value === error);
  assert.equal(creates, 1);
  assert.deepEqual(f.clicks, []);
});

test('macOS does not send restoration clicks to a replacement page connection', async t => {
  platformFor(t, 'darwin');
  const f = fixture();
  f.controller.startNewThreadInResolvedProject = async () => { f.controller.ws = {}; };
  await f.controller.startNewThreadInProject(cwd);
  assert.deepEqual(f.clicks, ['open']);
});

for (const platform of ['win32', 'linux']) test(`${platform} retains missing-project behavior`, async t => {
  platformFor(t, platform);
  const f = fixture({ retained: false });
  await assert.rejects(f.controller.startNewThreadInProject(cwd), /codex_project_not_visible_for_cwd/);
  assert.deepEqual(f.clicks, []);
});

test('macOS allows an open sidebar to recover exact mapping within about one second', async t => {
  platformFor(t, 'darwin');
  const f = fixture({ open: true });
  let reads = 0;
  f.controller.projectIdForCwd = async () => {
    if (++reads < 10) throw new Error(`codex_project_not_visible_for_cwd: ${cwd}`);
    return 'settled-project-id';
  };
  await f.controller.startNewThreadInProject(cwd);
  assert.deepEqual(f.clicks, []);
  assert.deepEqual(f.created, [['settled-project-id', cwd]]);
});

test('macOS re-resolves retained project identity after opening the sidebar', async t => {
  platformFor(t, 'darwin');
  const f = fixture();
  let reads = 0;
  f.controller.projectIdForCwd = async () => {
    if (++reads === 1) return 'old-project-id';
    if (reads < 5) throw new Error(`codex_project_not_visible_for_cwd: ${cwd}`);
    return 'settled-project-id';
  };
  await f.controller.startNewThreadInProject(cwd);
  assert.deepEqual(f.created, [['settled-project-id', cwd]]);
  assert.deepEqual(f.clicks, ['open', 'close']);
});

test('macOS bounds an open sidebar mapping retry without clicking or creating', async t => {
  platformFor(t, 'darwin');
  const f = fixture({ open: true, path: '/different/Prism' });
  let reads = 0;
  const read = f.controller.projectIdForCwd.bind(f.controller);
  f.controller.projectIdForCwd = async value => { reads++; return read(value); };
  await assert.rejects(f.controller.startNewThreadInProject(cwd), /codex_project_not_visible_for_cwd/);
  assert.equal(reads, 11);
  assert.deepEqual(f.clicks, []);
  assert.deepEqual(f.created, []);
});

test('macOS aborts discovery when its connection changes before creation', async t => {
  platformFor(t, 'darwin');
  const f = fixture();
  const click = f.toggle.click;
  f.toggle.click = () => { click(); f.controller.pageTarget = {}; };
  await assert.rejects(f.controller.startNewThreadInProject(cwd), /page changed during project discovery/);
  assert.deepEqual(f.created, []);
  assert.deepEqual(f.clicks, ['open']);
});
