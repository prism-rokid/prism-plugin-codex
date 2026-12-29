const assert = require("node:assert/strict");
const test = require("node:test");
const vm = require("node:vm");

const { CodexDesktopController, __test } = require("../codex_cdp.js");

const PLAN_ICON_PATH = "M8 3.52051C9.07134 test-path";

function visibleElement(extra = {}) {
  return {
    getBoundingClientRect: () => ({ width: 24, height: 24 }),
    ...extra,
  };
}

function planButton({ slashMenuRow = false } = {}) {
  const button = visibleElement({
    querySelector: (selector) => selector === "svg path"
      ? { getAttribute: (name) => name === "d" ? PLAN_ICON_PATH : "" }
      : null,
  });
  button.closest = (selector) => slashMenuRow && selector.includes("data-list-navigation-item")
    ? button
    : null;
  return button;
}

function goalPathElement(path) {
  return visibleElement({
    querySelector: (selector) => selector === "path"
      ? { getAttribute: (name) => name === "d" ? path : "" }
      : null,
  });
}

function goalButton(path = "", children = []) {
  return visibleElement({
    tagName: "BUTTON",
    children,
    querySelector: (selector) => selector === "svg path" && path
      ? { getAttribute: (name) => name === "d" ? path : "" }
      : null,
  });
}

function goalSpan(text, children = []) {
  return visibleElement({
    tagName: "SPAN",
    innerText: text,
    textContent: text,
    children,
    childNodes: [{ nodeType: 3, nodeValue: text }],
  });
}

function activeGoalCard(objective = "Ship release", { includeEdit = true, wrappedSummary = false, iconPath = "M9.96861 1.91681 current-goal", nativeStatus = "", lifecycle = "pause" } = {}) {
  const goalIcon = goalPathElement(iconPath);
  const summarySpans = [
    goalSpan("Running"),
    { ...goalSpan(`${objective} dot`, [goalSpan(" dot ")]), childNodes: [{ nodeType: 3, nodeValue: objective }] },
    goalSpan("2m"),
  ];
  const summary = wrappedSummary
    ? goalButton(iconPath, [{ tagName: "SPAN", children: [] }, { tagName: "DIV", children: summarySpans }])
    : goalButton("", summarySpans);
  const clear = goalButton("M10.6299 1.33496 clear");
  const pause = goalButton("M10.625 7.91667 pause");
  const edit = goalButton("M4.33496 11 edit");
  const controls = [summary, clear];
  if (lifecycle === "pause") controls.push(pause);
  if (lifecycle === "resume") controls.push(goalButton("M7.96582 7.81836 resume"));
  if (includeEdit) controls.push(edit);
  const row = visibleElement({
    tagName: "DIV",
    children: [],
    querySelectorAll: (selector) => selector === "button" ? controls : [],
  });
  if (nativeStatus) row.__reactFiber$fixture = { memoizedProps: { goal: { status: nativeStatus, objective } } };
  const leading = visibleElement({ tagName: "DIV", parentElement: row, querySelectorAll: () => [] });
  goalIcon.parentElement = leading;
  return { goalIcon, row };
}

function readGoalPlanState(buttons, { goalIcon = null } = {}) {
  const composer = visibleElement({
    querySelectorAll: (selector) => selector === "button" ? buttons : [],
  });
  const document = {
    querySelector: (selector) => selector === "[data-codex-composer-root]" ? composer : null,
    querySelectorAll: (selector) => selector === "[data-codex-composer-root]" ? [composer] : selector === "svg" && goalIcon ? [goalIcon] : [],
  };
  return vm.runInNewContext(
    `(() => { ${__test.goalPlanDOMHelpersSource()} return prismGoalPlanState(); })()`,
    { document },
  );
}

test("slash command plan row is not an active plan indicator", () => {
  const state = readGoalPlanState([planButton({ slashMenuRow: true })]);

  assert.equal(state.plan_mode.available, true);
  assert.equal(state.plan_mode.enabled, false);
});

test("persistent composer plan control is an active plan indicator", () => {
  const state = readGoalPlanState([planButton()]);

  assert.equal(state.plan_mode.available, true);
  assert.equal(state.plan_mode.enabled, true);
});

test("closing an active plan uses the persistent Composer toggle", () => {
  const source = CodexDesktopController.prototype.setPlanMode.toString();

  assert.match(source, /if \(!desired\)/);
  assert.match(source, /prismPlanIndicator\(\)/);
  assert.doesNotMatch(source, /if \(!desired\)[\s\S]{0,500}openSlashCommand/);
});

test("current Goal card reads the direct summary button and new edit icon", () => {
  const state = readGoalPlanState([], activeGoalCard("Ship release"));

  assert.equal(state.goal.status, "running");
  assert.equal(state.goal.objective, "Ship release");
  assert.equal(state.goal.available, true);
});

test("compact Goal card remains running when the Desktop defers its Edit affordance", () => {
  const state = readGoalPlanState([], activeGoalCard("Keep release moving", { includeEdit: false }));

  assert.equal(state.goal.status, "running");
  assert.equal(state.goal.objective, "Keep release moving");
  assert.equal(state.goal.actions.edit, false);
  assert.equal(state.goal.actions.pause, true);
  assert.equal(state.goal.actions.clear, true);
});

test("slash Goal command icon without lifecycle actions is not an active Goal", () => {
  const slashGoalIcon = goalPathElement("M9.96861 1.91681 slash-command");
  slashGoalIcon.parentElement = visibleElement({ tagName: "DIV", querySelectorAll: () => [] });

  const state = readGoalPlanState([], { goalIcon: slashGoalIcon });

  assert.equal(state.goal.status, "none");
  assert.equal(state.goal.objective, "");
  assert.equal(state.goal.available, true);
});

test("Goal submission targets only the unique Goal action inside the composer", () => {
  const expression = __test.goalComposerSubmitElementExpression();

  assert.match(expression, /data-codex-composer-root/);
  assert.match(expression, /submitButtonMode/);
  assert.match(expression, /isResponseInProgress/);
  assert.match(expression, /isQueueingEnabled/);
  assert.match(expression, /actionCandidates\.length !== 1/);
  assert.match(expression, /goal\?\.active/);
  assert.match(expression, /goal\.draft\.trim/);
  assert.doesNotMatch(expression, /明确目标|Set Goal|sendCurrentComposer|GOAL_ICON_PREFIX/);
});

test("Goal controls focus the unique editable composer child, not only the legacy composer attribute", () => {
  const expression = __test.composerEditableElementExpression();

  assert.match(expression, /data-codex-composer-root/);
  assert.match(expression, /\[contenteditable="true"\]/);
  assert.match(expression, /editableCandidates\.length === 1/);
  assert.match(expression, /legacyCandidates\.length === 1/);
  assert.doesNotMatch(expression, /document\.querySelector\('\[data-codex-composer\]'\)/);
});

test("wrapped Goal summary reads objective without status, timer, or decorative dot", () => {
  const state = readGoalPlanState([], activeGoalCard("Validate controls", { wrappedSummary: true }));
  assert.equal(state.goal.objective, "Validate controls");
  assert.equal(state.goal.status, "running");
});

test("new Plan indicator path remains a persistent toggle", () => {
  const button = planButton();
  button.querySelector = () => ({ getAttribute: () => "M8 3.80762 new-plan-path" });
  assert.equal(readGoalPlanState([button]).plan_mode.enabled, true);
});

for (const [commandKey, iconPrefix] of [["goal", "M9.96861 1.91681"], ["plan-mode", "M8 3.52051C9.07134"]]) {
  test(`iconless ${commandKey} command resolves by native row ownership`, async () => {
    const controller = Object.create(CodexDesktopController.prototype);
    const row = visibleElement({ querySelector: () => null });
    row.__reactFiber$fixture = { key: null, return: { key: null, return: { key: commandKey } } };
    const unrelated = visibleElement({ querySelector: () => null });
    unrelated.__reactFiber$fixture = { key: "other-command" };
    const context = { document: { querySelectorAll: () => [unrelated, row] } };
    controller.options = {};
    controller.setComposerText = async () => {};
    controller.waitFor = async (source) => { assert.equal(vm.runInNewContext(source, context), true); };
    controller.dispatchDomPointerClick = async (source) => { assert.equal(vm.runInNewContext(source, context), row); };
    await controller.openSlashCommand(iconPrefix);
  });
}

test("goal clear ignores a transient unmounted card and returns the settled snapshot", async () => {
  const controller = Object.create(CodexDesktopController.prototype);
  controller.options = { actionTimeoutMs: 1500 };
  controller.ensureReady = async () => {};
  controller.dispatchDomPointerClick = async () => {};
  const paused = { status: "paused", actions: { resume: true } };
  const absent = { status: "none", objective: "" };
  const states = [paused, absent, paused, absent, absent, absent];
  controller.goalPlanState = async () => ({ goal: states.shift() || paused });
  assert.equal(await controller.controlGoal("goal.clear"), absent);
  assert.equal(states.length, 0);
});

for (const iconPath of ["M8 0.8125c0.2875 target-light-16", "M10 1c0.35938 target-light-20"]) {
  test(`modern Goal icon ${iconPath.split(" ").slice(0, 2).join(" ")} retains wrapped objective and lifecycle`, () => {
    const state = readGoalPlanState([], activeGoalCard("Modern objective", { iconPath, wrappedSummary: true }));
    assert.equal(state.goal.status, "running");
    assert.equal(state.goal.objective, "Modern objective");
    assert.equal(state.goal.actions.pause, true);
    assert.equal(state.goal.actions.clear, true);
  });
}

for (const nativeStatus of ["active", "paused", "blocked", "usageLimited", "budgetLimited", "complete"]) {
  test(`native Goal status ${nativeStatus} projects to the supported remote contract`, () => {
    const lifecycle = nativeStatus === "active" ? "pause" : ["paused", "blocked", "usageLimited"].includes(nativeStatus) ? "resume" : "";
    const state = readGoalPlanState([], activeGoalCard("Durable objective", { nativeStatus, lifecycle, includeEdit: false, wrappedSummary: true }));
    assert.equal(state.goal.native_status, nativeStatus);
    assert.equal(state.goal.status, nativeStatus === "active" ? "running" : "paused");
    assert.equal(state.goal.objective, "Durable objective");
    assert.equal(state.goal.actions.pause, lifecycle === "pause");
    assert.equal(state.goal.actions.resume, lifecycle === "resume");
    assert.equal(state.goal.actions.clear, true);
    const { __test: adapterTest } = require("../index.js");
    const detail = adapterTest.goalDetailFromRuntime({ goal: state.goal });
    assert.equal(detail.status, state.goal.status);
    assert.equal(detail.actions.some(action => action.id === "goal.set"), false);
    assert.equal(detail.actions.some(action => action.id === "goal.clear"), true);
    assert.equal(detail.actions.some(action => action.id === "goal.pause"), lifecycle === "pause");
    assert.equal(detail.actions.some(action => action.id === "goal.resume"), lifecycle === "resume");
  });
}

test("an existing Goal with no lifecycle control is retained as inactive, never reported running", () => {
  const state = readGoalPlanState([], activeGoalCard("Completed objective", { lifecycle: "" }));
  assert.equal(state.goal.status, "paused");
  assert.equal(state.goal.objective, "Completed objective");
  assert.equal(state.goal.actions.pause, false);
  assert.equal(state.goal.actions.resume, false);
});

test("Goal state never invokes a React owner getter while reading native status", () => {
  let getterCalls = 0;
  const fixture = activeGoalCard("Inactive objective", { lifecycle: "" });
  fixture.row.__reactFiber$fixture = { memoizedProps: Object.defineProperty({}, "goal", { get() { getterCalls += 1; throw new Error("must not read getter"); } }) };
  const state = readGoalPlanState([], fixture);
  assert.equal(getterCalls, 0);
  assert.equal(state.goal.status, "paused");
  assert.equal(state.goal.native_status, undefined);
});

test("ambiguous native Goal owners do not project either private status", () => {
  const fixture = activeGoalCard("Visible objective", { nativeStatus: "complete" });
  fixture.row.__reactFiber$fixture.return = { memoizedProps: { goal: { status: "paused", objective: "Other objective" } } };
  const state = readGoalPlanState([], fixture);
  assert.equal(state.goal.native_status, undefined);
  assert.equal(state.goal.objective, "Visible objective");
  assert.equal(state.goal.status, "running");
});

function goalEditorFixture() {
  const editor = visibleElement({
    matches: () => true, closest: () => null, getAttribute: () => null,
    querySelectorAll: () => [], innerText: "test goal",
  });
  const native = { view: { dom: editor }, getText: () => editor.innerText };
  const mode = { isGoalMode: true, hasGoal: true, onClearGoal() {} };
  editor.__reactFiber$test = { memoizedProps: { composerController: native }, return: { memoizedProps: mode } };
  const turn = { serverInProgress: false, hasMessageContent: true, transitionBlocksSubmit: false };
  const props = { isLoading: false, disabled: false, ariaLabel: "opaque", Icon: {}, onClick() {} };
  const button = visibleElement({
    getAttribute: () => null, hasAttribute: () => false,
    __reactFiber$test: { memoizedProps: props, return: { memoizedProps: { turn, submitDisabled: false } } },
  });
  const root = visibleElement({ querySelectorAll: selector =>
    selector.includes("contenteditable") ? [editor] :
    selector.includes("button") || selector.includes("data-composer-navigation-target") ? [button] : [] });
  editor.parentElement = root;
  const document = { querySelectorAll: selector =>
    selector.includes("data-codex-composer-root") ? [root] :
    selector.includes("data-codex-composer") ? [editor] : [] };
  return { editor, button, turn, mode, props, submit: () =>
    vm.runInNewContext(__test.goalComposerSubmitElementExpression("test goal"), { document }) };
}

test("Goal submit requires current native mode, unchanged objective and a real send button", () => {
  const f = goalEditorFixture();
  assert.equal(f.submit(), f.button);
  f.mode.isGoalMode = false;
  assert.equal(f.submit(), null);
  f.mode.isGoalMode = true;
  f.editor.innerText = "changed";
  assert.equal(f.submit(), null);
  f.editor.innerText = "test goal";
  f.props.voiceStart = true;
  assert.equal(f.submit(), null);
  delete f.props.voiceStart;
  f.turn.serverInProgress = true;
  assert.equal(f.submit(), null);
});

test("Goal rejects occupied editors and a changed conversation before opening the command menu", async () => {
  const c = Object.create(CodexDesktopController.prototype);
  c.ensureReady = async () => {};
  c.openSlashCommand = async () => assert.fail("must not touch an occupied composer");
  const state = { current_thread_id: "target", goal: { available: true, status: "none" },
    composer_available: true, composer_text: "", composer_has_attachments: false };
  for (const change of [{ composer_text: "user draft" }, { composer_has_attachments: true },
    { current_thread_id: "other" }, { running: true }, { waiting_approval: true }]) {
    c.currentThreadRuntimeState = async () => ({ ...state, ...change });
    await assert.rejects(c.setGoal("Keep the draft", "target"), /desktop_draft|control_target_stale/);
  }
});
