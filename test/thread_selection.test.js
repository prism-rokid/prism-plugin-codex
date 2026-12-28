const assert = require("node:assert/strict");
const test = require("node:test");

const {
  CodexDesktopController,
  defaultProfileDir,
  isCodexMainPageTarget,
  probeCodexMainPage,
  selectCodexMainPageTarget,
  __test: cdpTest,
} = require("../codex_cdp.js");
const { __test } = require("../index.js");

const THREAD_ID = "11111111-1111-4111-8111-111111111111";

test("Windows Store profile takes precedence when its Codex profile exists", () => {
  const path = require("node:path");
  const root = path.join("fixture", "Roaming");
  const expected = path.join(root, "Codex", "web", "Codex");
  const profile = cdpTest.windowsProfileDir({ APPDATA: root }, (candidate) => candidate === expected);
  assert.equal(profile, expected);
});

test("Windows Store Codex application counts as installed without a manual override", () => {
  const path = require("node:path");
  const storeApp = path.join("fixture", "WindowsApps", "OpenAI.Codex", "app", "ChatGPT.exe");
  const installed = __test.windowsCodexInstalled(
    {},
    (candidate) => candidate === storeApp ? { isFile: () => true } : null,
    () => storeApp,
  );
  assert.equal(installed, true);
});

test("Windows Store profile follows the selected Store installation", () => {
  const profile = cdpTest.windowsProfileDir(
    { APPDATA: "C:\\Users\\test\\AppData\\Roaming" },
    () => true,
    "C:\\Program Files\\WindowsApps\\OpenAI.Codex_1\\app\\ChatGPT.exe",
  );
  assert.equal(profile, require("node:path").join("C:\\Users\\test\\AppData\\Roaming", "Codex", "web", "Codex"));
});

test("classic installation ignores stale Store profiles", () => {
  const profile = cdpTest.windowsProfileDir({ APPDATA: "C:/Users/test/AppData/Roaming" }, () => true, "C:/Apps/Codex/Codex.exe");
  assert.equal(profile, require("node:path").join("C:/Users/test/AppData/Roaming", "Codex"));
});

function selectionController(overrides = {}) {
  const controller = Object.create(CodexDesktopController.prototype);
  controller.ensureReady = async () => {};
  controller.isThreadSelected = async () => false;
  controller.openThreadByDeepLink = async () => {};
  return Object.assign(controller, overrides);
}

test("deep-link selection does not require a title", async () => {
  let selected = "";
  const controller = selectionController({
    openThreadByDeepLink: async (threadID) => {
      selected = threadID;
    },
  });

  if (process.platform === "win32") {
    // Windows switches through the sidebar row and never uses the protocol
    // deep link, which can leave the workspace without its composer.
    assert.deepEqual(await controller.selectThread(THREAD_ID), {
      selected: false,
      alreadySelected: false,
      reason: "thread_row_not_visible",
    });
    assert.equal(selected, "");
    return;
  }
  assert.deepEqual(await controller.selectThread(THREAD_ID), { selected: true, alreadySelected: false });
  assert.equal(selected, THREAD_ID);
});

test("already foreground thread does not invoke the deep link", async () => {
  let calls = 0;
  const controller = selectionController({
    isThreadSelected: async () => true,
    openThreadByDeepLink: async () => {
      calls += 1;
    },
  });
  assert.deepEqual(await controller.selectThread(THREAD_ID), { selected: true, alreadySelected: true });
  assert.equal(calls, 0);
});

test("shared window selection opens the sidebar and expands the requested thread's project", async () => {
  const cwd = require("node:path").resolve("repo", "prism");
  const results = ["sidebar_opening", "codex_thread_not_visible", "workspace:" + THREAD_ID];
  const controller = selectionController({
    options: { sharedWindowThreadID: () => THREAD_ID, sharedWindowThreadCwd: () => cwd },
    evaluate: async (script) => {
      assert.ok(script.endsWith(`("${THREAD_ID}")`));
      return results.shift();
    },
    projectIdForCwd: async (path) => {
      assert.equal(path, cwd);
      return "prism";
    },
    ensureProjectExpanded: async (id) => {
      assert.equal(id, "prism");
      return { expanded: true };
    },
  });
  assert.equal(await controller.restoreSharedWindowCodexThread(), "workspace:" + THREAD_ID);
  assert.equal(results.length, 0);
});

test("shared window selection never expands a project while attachments block navigation", async () => {
  const controller = selectionController({
    options: { sharedWindowThreadID: () => THREAD_ID, sharedWindowThreadCwd: () => "/repo/prism" },
    evaluate: async () => "desktop_attachments",
    projectIdForCwd: async () => assert.fail("must preserve the local attachments"),
  });
  assert.equal(await controller.restoreSharedWindowCodexThread(), "desktop_attachments");
});

test("shared window restores a visible previous thread when the requested row is not mounted", async () => {
  const previousThread = "workspace:22222222-2222-4222-8222-222222222222";
  const controller = selectionController({
    options: { sharedWindowThreadID: () => THREAD_ID },
    evaluate: async (script) => {
      if (script.endsWith(`("${THREAD_ID}")`)) return "codex_thread_not_visible";
      assert.ok(script.endsWith('("")'));
      return previousThread;
    },
  });
  assert.equal(await controller.restoreSharedWindowCodexThread(), previousThread);
});

test("selection timeout returns a structured incomplete result", async () => {
  const controller = selectionController({
    openThreadByDeepLink: async () => {
      throw new Error("deep link select timeout after 4000ms");
    },
  });

  assert.deepEqual(await controller.selectThread(THREAD_ID), {
    selected: false,
    alreadySelected: false,
    reason: "thread_row_not_visible",
  });
});

test("foreground thread detection uses only the main conversation attribute", async () => {
  let script = "";
  const controller = selectionController({
    evaluate: async (source) => {
      script = source;
      return THREAD_ID;
    },
  });

  assert.equal(await controller.currentThreadId(), THREAD_ID);
  assert.match(script, /data-above-composer-conversation-id/);
  assert.doesNotMatch(script, /data-app-action-sidebar-thread/);
  assert.doesNotMatch(script, /window\.location/);
});

test("composer control readiness is a read-only check scoped to the selected thread", async () => {
  const controller = Object.create(CodexDesktopController.prototype);
  let script = "";
  controller.evaluate = async (source) => {
    script = source;
    return { selected: true, composer: true, intelligence: true, permission: true };
  };

  assert.deepEqual(await controller.composerControlReadiness(THREAD_ID), {
    selected: true,
    composer: true,
    intelligence: true,
    permission: true,
  });
  assert.match(script, /data-above-composer-conversation-id/);
  assert.match(script, /data-codex-intelligence-trigger/);
  assert.match(script.replace(/\\"/g, '"'), /data-composer-navigation-target="permissions"/);
  assert.match(script, new RegExp(THREAD_ID));
  assert.doesNotMatch(script, /\.click\(/);
  assert.doesNotMatch(script, /dispatchEvent/);
});

test("watcher snapshots disable menu sampling and never schedule a warm-up", () => {
  const source = require("node:fs").readFileSync(require.resolve("../index.js"), "utf8");
  const watcher = source.slice(source.indexOf("async function pollDesktopWatch"), source.indexOf("function ensureDesktopWatchRunning"));

  assert.match(watcher, /readCodexInteractiveControls\(controller\)/);
  assert.doesNotMatch(watcher, /warmInteractiveControlsIfNeeded/);
  assert.doesNotMatch(watcher, /enqueueDesktopControlMenuWarm/);
});

test("directory diff isolates index changes from confirmed removals", () => {
  const before = [{
    id: THREAD_ID,
    title: "A title",
    cwd: "/tmp/project",
    metadata: { sort_at_ms: "100", pinned: "false" },
  }];
  const initial = __test.desktopDirectoryDiff(new Map(), before);
  assert.equal(initial.added.length, 1);
  const renamed = __test.desktopDirectoryDiff(initial.next, [{ ...before[0], title: "Renamed" }]);
  assert.equal(renamed.added.length, 0);
  assert.equal(renamed.changed.length, 1);
  const removed = __test.desktopDirectoryDiff(renamed.next, []);
  assert.equal(removed.removed.length, 1);
});

test("only the Plugin-wide subscription owns the directory watcher", () => {
  const source = require("node:fs").readFileSync(require.resolve("../index.js"), "utf8");
  const single = source.slice(source.indexOf("async function* subscribe(session"), source.indexOf("async function* subscribePlugin"));
  const wide = source.slice(source.indexOf("async function* subscribePlugin"), source.indexOf("async function interrupt"));

  assert.doesNotMatch(single, /ensureDesktopDirectoryWatchRunning/);
  assert.match(wide, /ensureDesktopDirectoryWatchRunning\(\)/);
  assert.match(wide, /stopDesktopDirectoryWatchWhenIdle\(\)/);
});

test("directory watcher includes Codex rollout files for desktop-originated threads", () => {
  const paths = __test.directoryWatchPaths();
  const sessionsPath = paths.find((value) => value.replace(/\\/g, "/").endsWith("/.codex/sessions"));
  assert(sessionsPath);
  assert.equal(__test.directoryWatchEventIsRelevant(sessionsPath, "new-rollout.jsonl"), true);
});

test("Codex CDP target selection ignores auxiliary pages", () => {
  const targets = [
    { type: "page", url: "data:text/html,about", webSocketDebuggerUrl: "ws://about" },
    { type: "page", url: "app://-/index.html?initialRoute=%2Favatar-overlay", webSocketDebuggerUrl: "ws://overlay" },
    { type: "page", url: "app://-/index.html#auxiliary", webSocketDebuggerUrl: "ws://fragment" },
    { type: "page", url: "app://-/index.html", webSocketDebuggerUrl: "ws://main" },
  ];

  assert.equal(isCodexMainPageTarget(targets[0]), false);
  assert.equal(isCodexMainPageTarget(targets[1]), false);
  assert.equal(isCodexMainPageTarget(targets[2]), false);
  assert.equal(isCodexMainPageTarget(targets[3]), true);
  assert.deepEqual(selectCodexMainPageTarget(targets), targets[3]);
  assert.equal(selectCodexMainPageTarget([targets[0]]), null);
  assert.equal(selectCodexMainPageTarget(targets.slice(0, 3)), null);
});

test("Codex preserves its own desktop target alongside a leased Dot window", () => {
  const codex = { id: "codex", type: "page", url: "app://-/index.html", webSocketDebuggerUrl: "ws://codex" };
  const dot = { id: "dot", type: "page", url: "app://-/index.html", webSocketDebuggerUrl: "ws://dot" };
  assert.equal(selectCodexMainPageTarget([dot, codex], { hostLease: { target_id: "dot" } }), codex);
  assert.equal(selectCodexMainPageTarget([dot, codex], { hostLease: null, preferredID: "codex" }), codex);
  assert.equal(selectCodexMainPageTarget([dot, codex], { hostLease: null }), null);
  assert.equal(selectCodexMainPageTarget([dot, codex], {
    hostLease: { target_id: "codex", shared_window: true }, preferredID: "dot",
  }), codex);
  assert.equal(selectCodexMainPageTarget([dot], { hostLease: { target_id: "dot" } }), null);
});

test("CDP capability probe is a bounded main-page reachability check", () => {
  const source = require("node:fs").readFileSync(require.resolve("../codex_cdp.js"), "utf8");
  assert.equal(typeof probeCodexMainPage, "function");
  const probe = source.slice(source.indexOf("async function probeCodexMainPage"), source.indexOf("function singletonArtifacts"));
  assert.match(probe, /Date\.now\(\) \+ 2000/);
  assert.match(probe, /fetchCdpJSON/);
  assert.match(source, /signal: abort\.signal/);
  assert.match(probe, /selectCodexMainPageTarget/);
  assert.match(probe, /for \(let attempt = 0; attempt < attempts; attempt \+= 1\)/);
  assert.doesNotMatch(probe, /launchManagedTarget/);
  assert.doesNotMatch(probe, /waitForReady/);
});

test("Windows process discovery includes the Microsoft Store Codex host", () => {
  const source = require("node:fs").readFileSync(require.resolve("../codex_cdp.js"), "utf8");
  assert.match(source, /Name='Codex\.exe' OR Name='ChatGPT\.exe'/);
});

test("CDP capability probe tolerates the DevTools target publication race", async () => {
  const originalFetch = global.fetch;
  let calls = 0;
  global.fetch = async () => {
    calls += 1;
    if (calls === 1) return { ok: false };
    return {
      ok: true,
      json: async () => [{ type: "page", url: "app://-/index.html", webSocketDebuggerUrl: "ws://127.0.0.1/devtools/page/1" }],
    };
  };
  try {
    assert.equal(await probeCodexMainPage({ cdpUrl: "http://127.0.0.1:19999", attempts: 2, retryDelayMs: 1 }), true);
    assert.equal(calls, 2);
  } finally {
    global.fetch = originalFetch;
  }
});

test("CDP listener discovery only accepts loopback ports", () => {
  const ports = cdpTest.loopbackListeningPorts([
    "ChatGPT 37074 xin.he 60u IPv4 0x1 0t0 TCP 127.0.0.1:54416 (LISTEN)",
    "ChatGPT 37074 xin.he 61u IPv6 0x2 0t0 TCP [::1]:54417 (LISTEN)",
    "ChatGPT 37074 xin.he 62u IPv4 0x3 0t0 TCP *:54418 (LISTEN)",
  ].join("\n"));
  assert.deepEqual(ports, ["54416", "54417"]);
});

test("普通启动的 Codex 主进程归属平台默认 profile", () => {
  const defaultDir = defaultProfileDir();
  const proc = {
    pid: 101,
    command: "/Applications/ChatGPT.app/Contents/MacOS/ChatGPT --remote-debugging-port=65213",
  };
  assert.equal(cdpTest.processUserDataDir(proc.command), "");
  assert.equal(cdpTest.processMatchesUserDataDir(proc, defaultDir, defaultDir, { platform: "darwin" }), true);
  assert.equal(
    cdpTest.processMatchesUserDataDir(proc, require("node:path").join(defaultDir, "custom"), defaultDir, { platform: "darwin" }),
    false,
  );
});

test("--user-data-dir 参数按完整路径精确匹配", () => {
  const defaultDir = "/tmp/prism-default";
  const commands = [
    "--user-data-dir=/tmp/prism-custom",
    "--user-data-dir /tmp/prism-custom",
    '--user-data-dir="/tmp/prism-custom"',
  ];
  for (const command of commands) {
    const proc = {
      pid: 102,
      command: `/Applications/Codex.app/Contents/MacOS/Codex --remote-debugging-port=0 ${command}`,
    };
    assert.equal(cdpTest.processUserDataDir(proc.command), "/tmp/prism-custom");
    assert.equal(cdpTest.processMatchesUserDataDir(proc, "/tmp/prism-custom", defaultDir, { platform: "darwin" }), true);
    assert.equal(cdpTest.processMatchesUserDataDir(proc, "/tmp/prism-custom-other", defaultDir, { platform: "darwin" }), false);
    assert.equal(cdpTest.processMatchesUserDataDir(proc, defaultDir, defaultDir, { platform: "darwin" }), false);
  }

  // macOS 默认 profile 路径包含空格，ps 输出不会给它加引号。
  const spaced = "/tmp/prism custom";
  const spacedProc = {
    pid: 103,
    command: `/Applications/Codex.app/Contents/MacOS/Codex --user-data-dir=${spaced} --remote-debugging-port=0`,
  };
  assert.equal(cdpTest.processUserDataDir(spacedProc.command), spaced);
  assert.equal(cdpTest.processMatchesUserDataDir(spacedProc, spaced, defaultDir, { platform: "darwin" }), true);
  assert.equal(cdpTest.processMatchesUserDataDir(spacedProc, `${spaced}-other`, defaultDir, { platform: "darwin" }), false);
});

test("多个候选主进程时不猜测 CDP 端口", () => {
  const defaultDir = "/tmp/prism-default";
  const bare = (pid) => ({
    pid,
    command: "/Applications/ChatGPT.app/Contents/MacOS/ChatGPT --remote-debugging-port=0",
  });
  const one = bare(1);
  assert.deepEqual(cdpTest.managedCdpProcessCandidates([one], defaultDir, defaultDir, { platform: "darwin" }), [one]);
  assert.equal(cdpTest.uniqueManagedCdpProcess([one], defaultDir, defaultDir, { platform: "darwin" }), one);
  assert.equal(cdpTest.uniqueManagedCdpProcess([one, bare(2)], defaultDir, defaultDir, { platform: "darwin" }), null);
  assert.equal(cdpTest.uniqueManagedCdpProcess([], defaultDir, defaultDir), null);
  assert.equal(
    cdpTest.uniqueManagedCdpProcess([{ pid: 3, command: "/Applications/ChatGPT.app/Contents/MacOS/ChatGPT" }], defaultDir, defaultDir),
    null,
  );

  // Chromium 子进程会继承主进程的 profile 和 debug 参数，不能算作候选。
  const renderer = {
    pid: 4,
    command: `/Applications/ChatGPT.app/Contents/Frameworks/Helpers/Codex (Aperitif Renderer) --type=renderer --user-data-dir=${defaultDir} --remote-debugging-port=0`,
  };
  assert.deepEqual(cdpTest.managedCdpProcessCandidates([one, renderer], defaultDir, defaultDir, { platform: "darwin" }), [one]);
});

test("CDP listener discovery uses only a uniquely confirmed main process", () => {
  const source = require("node:fs").readFileSync(require.resolve("../codex_cdp.js"), "utf8");
  const discovery = source.slice(source.indexOf("async function managedCdpListURLs"), source.indexOf("async function isCodexRunning"));
  assert.match(discovery, /managedCdpProcessCandidates\(processes, userDataDir/);
  assert.match(discovery, /candidates\.length > 1/);
  assert.doesNotMatch(discovery, /for \(const proc of processes\)/);
});

test("Windows CDP listener parsing accepts scalar and array ports", () => {
  assert.deepEqual(cdpTest.windowsListeningPortsFromJSON("54416"), ["54416"]);
  assert.deepEqual(cdpTest.windowsListeningPortsFromJSON("[54416,54417,54416]"), ["54416", "54417"]);
  assert.deepEqual(cdpTest.windowsListeningPortsFromJSON("[0,65536,\"bad\",54418]"), ["54418"]);
  assert.deepEqual(cdpTest.windowsListeningPortsFromJSON(""), []);
});

test("approval discovery supports Codex's inline approval surface", () => {
  const source = require("node:fs").readFileSync(require.resolve("../codex_cdp.js"), "utf8");
  const helpers = source.slice(source.indexOf("function approvalDOMHelpersSource"), source.indexOf("function queueDOMHelpersSource"));

  assert.match(helpers, /data-codex-approval-surface/);
  assert.match(helpers, /findApprovalActionSurface/);
  assert.match(helpers, /formProps\.onSubmit/);
  assert.match(helpers, /approvalSurfaceSelector \+ ', \[role="dialog"\]/);
  assert.match(helpers, /approvalActionHandler/);
  assert.match(helpers, /prism\.codex\.approval-interactions\.v1/);
  assert.match(helpers, /approvalActionMatches/);
  assert.doesNotMatch(helpers, /批准|拒绝|允许|approve|reject|deny|learn more|了解更多/i);
});

test("workspace readiness supports bound conversations and anonymous drafts", async () => {
  const controller = Object.create(CodexDesktopController.prototype);
  controller.options = {};
  let readinessScript = "";
  controller.waitFor = async (source) => {
    readinessScript = source;
  };

  await controller.waitForReady();

  const vm = require("node:vm");
  const hidden = { getBoundingClientRect: () => ({ width: 0, height: 0 }) };
  const visible = { getBoundingClientRect: () => ({ width: 500, height: 100 }) };
  for (const composer of [visible, hidden]) {
    const ready = vm.runInNewContext(readinessScript, {
      document: { querySelectorAll: () => [hidden, composer] },
    });
    assert.equal(ready, composer === visible);
  }
  assert.doesNotMatch(readinessScript, /data-app-action-sidebar-thread-row/);
  assert.match(readinessScript, /data-codex-composer/);
});

test("anonymous draft runtime exposes only Codex's opaque client thread fingerprint", async () => {
  const controller = Object.create(CodexDesktopController.prototype);
  controller.ensureReady = async () => {};
  let runtimeScript = "";
  controller.evaluate = async (source) => {
    runtimeScript = source;
    return { current_thread_id: "", client_thread_id: "client-new-thread:test" };
  };

  assert.deepEqual(await controller.currentThreadRuntimeState(), {
    current_thread_id: "",
    client_thread_id: "client-new-thread:test",
  });
  assert.match(runtimeScript, /clientThreadId/);
  assert.match(runtimeScript, /client_thread_id/);
});

test("anonymous draft fingerprint is never derived from a bound conversation", () => {
  assert.equal(__test.anonymousDraftFingerprint({ current_thread_id: THREAD_ID, client_thread_id: "client-new-thread:test" }), "");
  assert.equal(__test.anonymousDraftFingerprint({ current_thread_id: "", client_thread_id: "client-new-thread:test" }), "client-new-thread:test");
  assert.equal(__test.anonymousDraftFingerprint({ current_thread_id: "" }), "");
});

test("anonymous draft watcher stales only a different fingerprint", () => {
  const current = { current_thread_id: "", client_thread_id: "client-new-thread:current" };
  assert.equal(__test.isCurrentAnonymousMobileDraft({ client_thread_id: "client-new-thread:current" }, current), true);
  assert.equal(__test.isCurrentAnonymousMobileDraft({ client_thread_id: "client-new-thread:other" }, current), false);
  assert.equal(__test.isCurrentAnonymousMobileDraft({ client_thread_id: "client-new-thread:current" }, { current_thread_id: THREAD_ID }), false);
});

test("project creation resolves Codex's opaque project id from the exact cwd", async () => {
  const controller = Object.create(CodexDesktopController.prototype);
  let script = "";
  controller.evaluate = async (source) => {
    script = source;
    return "local-project-42";
  };

  assert.equal(
    await controller.projectIdForCwd("/Users/xin.he/go/rokid-prism-hub"),
    "local-project-42",
  );
  assert.match(script, /descriptors\.path\?\.value === requestedCwd/);
  assert.match(script, /descriptors\.projectId/);
  assert.doesNotMatch(script, /project-label|data-app-action-sidebar-project-label/);
});

test("project creation fails explicitly when Codex has no exact cwd mapping", async () => {
  const controller = Object.create(CodexDesktopController.prototype);
  controller.evaluate = async () => "";

  await assert.rejects(
    controller.projectIdForCwd("/Users/xin.he/go/rokid-prism-hub"),
    /codex_project_not_visible_for_cwd/,
  );
});

test("project creation uses the unique project-bound new-thread owner", async () => {
  const controller = Object.create(CodexDesktopController.prototype);
  let clicked = "";
  controller.ensureReady = async () => {};
  controller.projectIdForCwd = async () => "local-project-42";
  controller.evaluate = async () => "";
  controller.waitFor = async () => true;
  controller.ensureProjectExpanded = async () => ({ expanded: true, alreadyExpanded: true });
  controller.clickDomElement = async (source) => {
    clicked = source;
  };

  await controller.startNewThreadInProject("/Users/xin.he/go/rokid-prism-hub");
  assert.match(clicked, /expectedProjectID/);
  assert.match(clicked, /requestedCwd/);
  assert.match(clicked, /canStartNewThread === true/);
  assert.match(clicked, /onStartNewThread === 'function'/);
  assert.match(clicked, /!element\.hasAttribute\('aria-haspopup'\)/);
  assert.match(clicked, /candidates\.length === 1/);
  assert.doesNotMatch(clicked, /querySelectorAll\('button'\)\.find/);
  assert.doesNotMatch(clicked, /New chat|新对话|keyPress/);
});

test("global draft creation selects the sidebar action and excludes its quick-chat tooltip action", async () => {
  const controller = Object.create(CodexDesktopController.prototype);
  let clicked = "";
  controller.ensureReady = async () => {};
  controller.waitFor = async () => true;
  controller.clickDomElement = async (source) => {
    clicked = source;
  };

  await controller.startNewProjectlessThread();

  assert.match(clicked, /homeComposerMode/);
  assert.match(clicked, /showQuickChatButton/);
  assert.match(clicked, /quickChatEnabled/);
  assert.match(clicked, /hooksHaveStartNewConversation/);
  assert.match(clicked, /!element\.closest\('\[aria-describedby\]'\)/);
  assert.match(clicked, /candidates\.length === 1/);
  assert.doesNotMatch(clicked, /keyPress|New chat|新对话|Ctrl\\\+N|⌘N/);
});

test("Codex 154 flat model radio rows become one opaque model group", () => {
  const rows = [
    { optionId: "flat:astra", label: "GPT-6 Astra", checked: false, disabled: false },
    { optionId: "flat:sol", label: "GPT-6 Sol", checked: true, disabled: false },
    { optionId: "flat:luna", label: "GPT-6 Luna", checked: false, disabled: false },
  ];
  const group = cdpTest.flatIntelligenceModelGroup(rows);
  assert.equal(group.control_id, cdpTest.FLAT_INTELLIGENCE_MODEL_CONTROL_ID);
  assert.deepEqual(group.rows, rows);
  assert.equal(cdpTest.flatIntelligenceModelGroup(rows.map((row) => ({ ...row, checked: false }))), null);
  assert.equal(cdpTest.flatIntelligenceModelGroup(rows.map((row) => ({ ...row, checked: true }))), null);
});

test("flat model session describe reads direct menuitemradio rows and closes the menu", async () => {
  const fixtureRows = [
    { optionId: "flat:astra", label: "GPT-6 Astra", checked: false, disabled: false },
    { optionId: "flat:sol", label: "GPT-6 Sol", checked: true, disabled: false },
  ];
  const controller = Object.create(CodexDesktopController.prototype);
  let opened = 0;
  let closed = 0;
  controller.openIntelligenceMenu = async () => { opened += 1; };
  controller.intelligenceRootControls = async () => [];
  controller.evaluate = async (source) => {
    assert.match(source, /\[role="menuitemradio"\]/);
    assert.match(source, /aria-labelledby/);
    return fixtureRows;
  };
  controller.closeVisibleMenus = async () => { closed += 1; };

  controller.reasoningEffortRows = async () => [];
  const groups = await controller.listIntelligenceMenuGroups();
  assert.equal(opened, 1);
  assert.equal(closed, 1);
  assert.deepEqual(groups, [{
    control_id: cdpTest.FLAT_INTELLIGENCE_MODEL_CONTROL_ID,
    label: "Model",
    rows: fixtureRows,
  }]);
});

test("flat model apply revalidates the menu and clicks only the requested opaque row", async () => {
  const fixtureRows = [
    { optionId: "flat:astra", label: "GPT-6 Astra", checked: false, disabled: false },
    { optionId: "flat:sol", label: "GPT-6 Sol", checked: true, disabled: false },
  ];
  const controller = Object.create(CodexDesktopController.prototype);
  let clicked = "";
  let closed = 0;
  controller.openIntelligenceMenu = async () => {};
  controller.evaluate = async (source) => {
    assert.match(source, /\[role="menuitemradio"\]/);
    return fixtureRows;
  };
  controller.clickDomElement = async (source) => { clicked = source; };
  controller.closeVisibleMenus = async () => { closed += 1; };
  controller.readInteractiveSurface = async () => null;

  await controller.applyInteractiveComposerMenuSession(
    cdpTest.FLAT_INTELLIGENCE_MODEL_CONTROL_ID,
    "flat:astra",
    fixtureRows,
  );
  assert.match(clicked, /flat:astra/);
  assert.match(clicked, /aria-labelledby/);
  assert.equal(closed, 1);
});

test("discovery does not use the conversation directory as an availability probe", () => {
  const source = require("node:fs").readFileSync(require.resolve("../index.js"), "utf8");
  const discoveryBody = source.slice(source.indexOf("async function discovery()"), source.indexOf("function toSession("));
  assert.doesNotMatch(discoveryBody, /readThreadsFromState/);
  assert.doesNotMatch(discoveryBody, /thread_count/);
});

test("new conversation creation never reuses the previously foreground thread", () => {
  assert.equal(__test.isNewDirectThreadID(THREAD_ID, THREAD_ID), false);
  assert.equal(
    __test.isNewDirectThreadID("22222222-2222-4222-8222-222222222222", THREAD_ID),
    true,
  );
  assert.equal(__test.isNewDirectThreadID("not-a-thread", THREAD_ID), false);
});

test("new conversation does not treat an anonymous draft as a created native thread", () => {
  assert.equal(__test.isNewDirectThreadID("", THREAD_ID), false);
  assert.equal(__test.isNewDirectThreadID("", ""), false);
});

test("start-session thread resolution accepts only the new desktop foreground id", async () => {
  const resolved = await __test.resolveStartedThreadIDAfterSend({
    previousThreadID: THREAD_ID,
    waitForDirect: async (previousThreadID) => {
      assert.equal(previousThreadID, THREAD_ID);
      return "22222222-2222-4222-8222-222222222222";
    },
  });

  assert.equal(resolved, "22222222-2222-4222-8222-222222222222");
});

test("new conversation waits for a native id only after its first message is sent", () => {
  const source = require("node:fs").readFileSync(require.resolve("../index.js"), "utf8");
  const startBody = source.slice(source.indexOf("async function startSessionWithMessage"), source.indexOf("async function send("));
  const sendIndex = startBody.indexOf("await controller.sendMessage");
  const resolveIndex = startBody.lastIndexOf("resolveStartedThreadIDAfterSend");
  assert.ok(sendIndex >= 0);
  assert.ok(resolveIndex > sendIndex);
});

test("desktop watcher detail carries the readable desktop title but never a native id", () => {
  const detail = __test.detailSnapshotFromDesktopWatch(THREAD_ID, {
    thread: { title: "修复详情标题" },
    runtime: {},
    composer: {},
  });
  assert.equal(detail.title, "修复详情标题");
  assert.equal(__test.desktopConversationTitle(THREAD_ID, { thread: { title: THREAD_ID } }), "");
});

test("desktop watcher exposes foreground model and reasoning as read-only values", () => {
  const detail = __test.detailSnapshotFromDesktopWatch(THREAD_ID, {
    runtime: {},
    composer: {
      model: { id: "gpt-5.6", displayName: "GPT-5.6", available: true },
      reasoning: { key: "high", displayName: "High", available: true },
    },
  });
  assert.equal(detail.current_model.id, "gpt-5.6");
  assert.equal(detail.current_reasoning.key, "high");
  assert.deepEqual(detail.model_options, []);
  assert.deepEqual(detail.reasoning_options, []);
});

test("desktop watcher uses per-thread model and reasoning metadata when no foreground composer value exists", () => {
  const detail = __test.detailSnapshotFromDesktopWatch(THREAD_ID, {
    thread: {
      title: "旧会话",
      metadata: { model: "gpt-5.5", reasoning_effort: "high" },
    },
    runtime: {},
  });

  assert.equal(detail.current_model.id, "gpt-5.5");
  assert.equal(detail.current_reasoning.key, "high");
});

test("desktop watcher reads historical model and reasoning from the thread rollout", () => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prism-codex-watch-metadata-"));
  const rollout = path.join(dir, `rollout-${THREAD_ID}.jsonl`);
  try {
    fs.writeFileSync(rollout, `${JSON.stringify({
      type: "turn_context",
      payload: {
        model: "gpt-5.6",
        collaboration_mode: { settings: { reasoning_effort: "high" } },
      },
    })}\n`);
    const detail = __test.detailSnapshotFromDesktopWatch(THREAD_ID, {
      thread: { id: THREAD_ID, rolloutPath: rollout },
      runtime: {},
    });

    assert.equal(detail.current_model.id, "gpt-5.6");
    assert.equal(detail.current_reasoning.key, "high");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("interrupt waits until the Composer confirms response generation stopped", async () => {
  const controller = Object.create(CodexDesktopController.prototype);
  let clickExpression = "";
  let waitExpression = "";
  let keyPresses = 0;
  controller.ensureReady = async () => {};
  controller.clickElement = async (source) => { clickExpression = source; };
  controller.waitFor = async (condition, timeout, interval) => {
    waitExpression = condition;
    assert.ok(timeout > 0);
    assert.equal(interval, 100);
  };
  controller.keyPress = async () => {
    keyPresses += 1;
  };

  await controller.interrupt();

  assert.match(clickExpression, /data-codex-composer/);
  assert.match(clickExpression, /submitButtonMode/);
  assert.match(clickExpression, /isResponseInProgress/);
  assert.match(clickExpression, /facts\.mode === 'stop'/);
  assert.doesNotMatch(clickExpression, /停止\|Stop|发送\|Send|排队\|队列\|Queue/);
  assert.doesNotMatch(clickExpression, /dispatchEvent|pointerdown/);
  assert.match(waitExpression, /response_in_progress !== true/);
  assert.match(waitExpression, /submitButtonMode/);
  assert.equal(keyPresses, 0);
});

test("interrupt fails explicitly when Codex has no visible Stop control", async () => {
  const controller = Object.create(CodexDesktopController.prototype);
  controller.ensureReady = async () => {};
  controller.clickElement = async () => { throw new Error("CDP target element not found"); };
  controller.waitFor = async () => {
    throw new Error("must not wait after a failed click");
  };

  await assert.rejects(() => controller.interrupt(), /interrupt_control_unavailable/);
});

test("desktop watcher emits the Plugin Bridge event envelope", () => {
  assert.equal(__test.pluginEventName, "plugin.event");
});

test("history keeps adjacent assistant messages with distinct IDs separate", () => {
  const messages = __test.historyMessagesForDisplay([
    { ID: "assistant-1", Role: "assistant", Content: "Earlier response" },
    { ID: "assistant-2", Role: "assistant", Content: "Final summary" },
  ]);

  assert.deepEqual(messages.map((item) => item.ID), ["assistant-1", "assistant-2"]);
  assert.deepEqual(messages.map((item) => item.Content), ["Earlier response", "Final summary"]);
});

test("history retains Codex commentary-phase progress messages", () => {
  assert.equal(__test.isDesktopVisibleAssistantMessage({ phase: "commentary" }), true);
  assert.equal(__test.isDesktopVisibleAssistantMessage({ phase: "final_answer" }), true);
  assert.equal(__test.isDesktopVisibleAssistantMessage({}), true);
});

test("foreground detection skips retained hidden conversation trees", async () => {
  const vm = require("node:vm");
  const controller = selectionController({
    evaluate: async (source) => vm.runInNewContext(source, {
      document: {
        querySelectorAll: () => [
          { parentElement: { getBoundingClientRect: () => ({ width: 0, height: 0 }) }, getAttribute: () => "22222222-2222-4222-8222-222222222222" },
          { parentElement: { getBoundingClientRect: () => ({ width: 800, height: 100 }) }, getAttribute: () => THREAD_ID },
        ],
      },
    }),
  });
  assert.equal(await controller.currentThreadId(), THREAD_ID);
  assert.equal(await CodexDesktopController.prototype.isThreadSelected.call(controller, THREAD_ID), true);
});

test("foreground detection returns empty when all conversation trees are hidden", async () => {
  const vm = require("node:vm");
  const controller = selectionController({
    evaluate: async (source) => vm.runInNewContext(source, {
      document: { querySelectorAll: () => [{ parentElement: { getBoundingClientRect: () => ({ width: 0, height: 0 }) }, getAttribute: () => THREAD_ID }] },
    }),
  });
  assert.equal(await controller.currentThreadId(), "");
});

test("Composer and menu controls skip retained hidden duplicates", () => {
  const vm = require("node:vm");
  const hidden = { getBoundingClientRect: () => ({ width: 0, height: 0 }) };
  const visible = { getBoundingClientRect: () => ({ width: 800, height: 100 }) };
  for (const selector of ['[data-thread-scroll-footer="true"]', '[data-composer-attachments-row="true"]', "[data-codex-composer-root]", '[data-codex-intelligence-trigger="true"]', '[data-composer-navigation-target="permissions"]']) {
    const context = { document: { querySelectorAll: (requested) => {
      assert.equal(requested, selector);
      return [hidden, visible];
    } } };
    assert.equal(vm.runInNewContext(cdpTest.visibleDesktopElementExpression(selector), context), visible);
  }
  assert.equal(vm.runInNewContext(cdpTest.composerContainerElementExpression(), {
    document: { querySelectorAll: () => [hidden, visible] },
  }), visible);
});

test("flat model menu includes the native reasoning slider group", async () => {
  const controller = Object.create(CodexDesktopController.prototype);
  const modelRows = [{ optionId: "model", checked: true, label: "Model" }];
  const effortRows = cdpTest.reasoningEffortRowsFromFacts({ total: 5, index: 1, label: "中" });
  let closed = false;
  controller.openIntelligenceMenu = async () => {};
  controller.intelligenceRootControls = async () => [];
  controller.reasoningEffortRows = async () => { assert.equal(closed, false); return effortRows; };
  controller.evaluate = async () => modelRows;
  controller.closeVisibleMenus = async () => { closed = true; };
  const groups = await controller.listIntelligenceMenuGroups();
  assert.equal(groups.length, 2);
  assert.deepEqual(groups[1], { control_id: cdpTest.EFFORT_CONTROL_ID, label: "推理强度", rows: effortRows });
  assert.equal(closed, true);
});

test("reasoning options use native efforts and lock state rather than ordinal placeholders", () => {
  const rows = cdpTest.reasoningEffortRowsFromFacts({ total: 3, index: 0, label: "轻度", selections: [
    { id: "model:low", model: "model", reasoningEffort: "low", disabled: false },
    { id: "model:high", model: "model", reasoningEffort: "high", disabled: false },
    { id: "model:ultra", model: "model", reasoningEffort: "ultra", disabled: true },
  ] });
  assert.deepEqual(rows.map(row => row.label), ["low", "high", "ultra"]);
  assert.deepEqual(rows.map(row => row.disabled), [false, false, true]);
});

test("interrupt clicks only the native Stop action when dictation shares the footer", async () => {
  const vm = require("node:vm");
  const element = (navigation = false) => ({
    getBoundingClientRect: () => ({ width: 20, height: 20 }),
    getAttribute: () => null,
    hasAttribute: (key) => navigation && key === "data-composer-navigation-target",
    matches: () => false,
    querySelectorAll: () => [],
  });
  const stop = element();
  stop.__reactFiber$fixture = { memoizedProps: {
    isLoading: false, disabled: false, ariaLabel: "Stop", Icon: {}, onClick: () => {},
    submitButtonMode: "stop", isResponseInProgress: true, isQueueingEnabled: true, submitDisabled: false,
  } };
  const dictation = element();
  const permission = element(true);
  const composer = element();
  const input = element();
  composer.querySelectorAll = (selector) => selector === "[data-composer-navigation-target]"
    ? [permission]
    : selector === 'button, [role="button"]' ? [dictation, permission, stop]
      : selector === 'textarea, input:not([type="hidden"]), [contenteditable="true"]' ? [input] : [];
  const controller = Object.create(CodexDesktopController.prototype);
  controller.ensureReady = async () => {};
  let clickedElement = null;
  controller.clickElement = async (source) => {
    clickedElement = vm.runInNewContext(source, {
    document: { querySelectorAll: (selector) => selector === ".composer-attachment-surface" ? [] : [composer] },
    });
    assert.equal(clickedElement, stop);
  };
  controller.waitFor = async () => true;
  await controller.interrupt();
  assert.equal(clickedElement, stop);
});

test("model reading and menu opening support reasoning navigation anchors and legacy triggers", async () => {
  const vm = require("node:vm");
  for (const anchor of ["legacy", "reasoning"]) {
    const node = (visible, label) => ({
      getBoundingClientRect: () => ({ width: visible ? 200 : 0, height: visible ? 30 : 0 }),
      hasAttribute: (name) => name === "data-selected-reasoning-effort",
      getAttribute: (name) => name === "data-selected-reasoning-effort" ? "high" : null,
      querySelector: () => null,
      cloneNode: () => ({ querySelectorAll: (selector) => selector === "span" ? [{ children: [], innerText: label }, { children: [], innerText: "High" }] : [] }),
    });
    const retained = node(false, "Old model");
    const active = node(true, "Current model");
    const context = { document: { querySelectorAll: (selector) => {
      if (selector === '[data-composer-navigation-target="permissions"]') return [];
      const matches = anchor === "legacy" ? selector.includes('[data-codex-intelligence-trigger="true"]') : selector.includes('[data-composer-navigation-target="reasoning"][data-selected-reasoning-effort]');
      return matches ? [retained, active] : [];
    } } };
    let clicked;
    const controller = selectionController({
      evaluate: async (script) => vm.runInNewContext(script, context),
      closeVisibleMenus: async () => {},
      clickElement: async (script) => { clicked = vm.runInNewContext(script, context); },
      waitFor: async () => true,
    });
    const controls = await controller.closedComposerControls();
    assert.equal(controls.intelligence.currentValue, "Current model High", anchor);
    await controller.openIntelligenceMenu();
    assert.equal(clicked, active, anchor);
  }
});

test("model discovery refuses two distinct visible owners", async () => {
  const vm = require("node:vm");
  const owner = () => ({ getBoundingClientRect: () => ({ width: 200, height: 30 }) });
  const controller = selectionController({ evaluate: async source => vm.runInNewContext(source, {
    document: { querySelectorAll: selector => selector.includes('data-codex-intelligence-trigger') ? [owner(), owner()] : [] },
  }) });
  const controls = await controller.closedComposerControls();
  assert.equal(controls.intelligence, null);
});

test("Codex CDP 诊断区分端口不可达和工作区页面缺失", async () => {
  const { diagnoseCodexMainPage } = require("../codex_cdp");
  const originalFetch = global.fetch;
  const options = { cdpUrl: "http://127.0.0.1:19999", attempts: 1 };
  try {
    global.fetch = async () => { throw new Error("连接被拒绝"); };
    assert.deepEqual(await diagnoseCodexMainPage(options), { page: false, reachable: false });
    global.fetch = async url => ({
      ok: true,
      json: async () => url.endsWith("/json/list") ? [{ unrelated: true }] : {},
    });
    assert.deepEqual(await diagnoseCodexMainPage(options), { page: false, reachable: false });
    global.fetch = async url => ({
      ok: true,
      json: async () => url.endsWith("/json/list") ? [] : {
        Browser: "Electron", "Protocol-Version": "1.3", webSocketDebuggerUrl: "ws://127.0.0.1/browser",
      },
    });
    assert.deepEqual(await diagnoseCodexMainPage(options), { page: false, reachable: true });
    global.fetch = async () => ({
      ok: true, json: async () => [{ type: "page", url: "app://-/index.html", webSocketDebuggerUrl: "ws://127.0.0.1/page" }],
    });
    assert.deepEqual(await diagnoseCodexMainPage(options), { page: true, reachable: true });
  } finally {
    global.fetch = originalFetch;
  }
});
