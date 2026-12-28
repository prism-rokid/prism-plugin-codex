"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { CodexDesktopController } = require("../codex_cdp.js");

const TARGET = "22222222-2222-4222-8222-222222222222";
function fixture({ ambiguousToggle = false, popupOnly = false } = {}) {
  let sectionCollapsed = true, projectCollapsed = true;
  const events = [];
  const attrs = {
    'data-app-action-sidebar-section-heading': 'Projects',
    'data-app-action-sidebar-project-id': 'project',
  };
  const section = {
    getAttribute: n => n === 'data-app-action-sidebar-section-collapsed' ? String(sectionCollapsed) : attrs[n],
    querySelectorAll: () => [sectionToggle],
  };
  const sectionToggle = {
    getBoundingClientRect: () => ({ width: 20, height: 20 }),
    closest: () => section,
    getAttribute: n => n === 'aria-expanded' ? String(!sectionCollapsed) : null,
    hasAttribute: () => false,
    click: () => { sectionCollapsed = !sectionCollapsed; events.push('section:' + sectionCollapsed); },
  };
  const projectToggle = {
    getBoundingClientRect: () => ({ width: 20, height: 20 }),
    getAttribute: n => n === 'aria-expanded' ? String(!projectCollapsed) : null,
    hasAttribute: () => false,
    click: () => { projectCollapsed = !projectCollapsed; events.push('project:' + projectCollapsed); },
  };
  const row = {
    getBoundingClientRect: () => ({ width: sectionCollapsed ? 0 : 100, height: sectionCollapsed ? 0 : 20 }),
    getAttribute: n => n === 'data-app-action-sidebar-project-collapsed' ? String(projectCollapsed) : attrs[n],
    closest: () => section,
    querySelectorAll: () => popupOnly ? [] : ambiguousToggle ? [projectToggle, projectToggle] : [projectToggle],
    querySelector: () => projectToggle,
  };
  const controller = Object.create(CodexDesktopController.prototype);
  controller.options = { sharedWindowThreadID: () => TARGET, sharedWindowThreadCwd: () => '/repo/project' };
  controller.hostConnection = {};
  controller.projectIdForCwd = async cwd => { assert.equal(cwd, '/repo/project'); return 'project'; };
  controller.evaluate = async expression => vm.runInNewContext(expression, { document: {
    querySelector: () => row, querySelectorAll: () => [row],
  } });
  controller.ensureProjectExpanded = async (id, options) => {
    assert.equal(id, 'project');
    assert.equal(options.forSelection, true);
    assert.equal(sectionCollapsed, false);
    projectToggle.click();
    return { expanded: true, alreadyExpanded: false };
  };
  let calls = 0;
  controller.navigateSharedThread = async () => ++calls === 1 ? 'codex_thread_not_visible' : TARGET;
  return { controller, events, openSection: () => { sectionCollapsed = false; }, collapsed: () => [sectionCollapsed, projectCollapsed] };
}

test('macOS shared return temporarily opens only the exact project section and restores both collapsed states', async t => {
  if (process.platform !== 'darwin') return t.skip('macOS scoped section recovery');
  const f = fixture();
  assert.equal(await f.controller.restoreSharedWindowCodexThread(), TARGET);
  assert.deepEqual(f.events, ['section:false', 'project:false', 'project:true', 'section:true']);
  assert.deepEqual(f.collapsed(), [true, true]);
});

test('macOS shared return restores collapsed states when target selection fails', async t => {
  if (process.platform !== 'darwin') return t.skip('macOS scoped section recovery');
  const f = fixture();
  let calls = 0;
  f.controller.navigateSharedThread = async () => { if (++calls === 1) return 'codex_thread_not_visible'; throw new Error('selection failed'); };
  await assert.rejects(f.controller.restoreSharedWindowCodexThread(), /selection failed/);
  assert.deepEqual(f.collapsed(), [true, true]);
});

for (const options of [{}, { ambiguousToggle: true }, { popupOnly: true }]) {
  test(`selection expansion only clicks a unique non-popup control ${JSON.stringify(options)}`, async () => {
    const f = fixture(options);
    f.openSection();
    f.controller.clickElement = async expression => { const el = await f.controller.evaluate(expression); el.click(); };
    const result = await CodexDesktopController.prototype.ensureProjectExpanded.call(f.controller, 'project', { forSelection: true });
    if (options.ambiguousToggle || options.popupOnly) {
      assert.equal(result.expanded, false);
      assert.deepEqual(f.events, []);
    } else {
      assert.equal(result.expanded, true);
      assert.deepEqual(f.events, ['project:false']);
    }
  });
}
