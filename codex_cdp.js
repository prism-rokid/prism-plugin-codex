"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { spawn, execFile, execFileSync } = require("child_process");
const { promisify } = require("util");
const { readSharedWindowLease, codexNavigation, navigationExpression, loopbackOrigin } = require("./shared/desktop-host.cjs");

const managed = require("./managed_host");

function sharedSource(options = {}) {
  // An injected host already owns its profile and executable. In particular,
  // don't synchronously query the Windows Store while a probe is in flight.
  if (options.sharedHost) return options.sharedHost;
  if (process.platform !== "darwin") return null;
  const profile = firstNonEmpty(process.env.PRISM_CODEX_USER_DATA_DIR) || defaultProfileDir();
  if (options.userDataDir && path.resolve(options.userDataDir) !== path.resolve(profile)) return null;
  return managed.sharedOptions(options, profile, codexAppPath());
}

function usesManagedSharedHost(options) {
  return Boolean(sharedSource(options));
}

function discoverHost(source, context, fresh = false) {
  return managed.discover(source, context, isCodexMainPageTarget, processUserDataDir, fresh);
}

function requireCdpRuntime() {
  return require("@rokid-prism/pluginbridge-plugin-sdk/cdp-runtime");
}

const {
  CdpPageClient,
  DEFAULT_ACTION_TIMEOUT_MS,
  firstNonEmpty,
  sleep,
  visibleElementScript,
} = requireCdpRuntime();

const execFileAsync = promisify(execFile);
const { QueueReceipts, newQueueItem, digest: queueTextDigest } = require("./queue_receipts");
const {PLAN_IMPLEMENT_OPTION, questionOwnerSource, validateQuestionAnswers} = require("./question_surface");

// Codex stores thread cwds with the Windows long-path prefix ("\\\\?\E:\...")
// while the desktop UI keeps plain project paths. Strip the prefix before any
// path comparison so a project opened from a remote client matches the sidebar
// row; casing is preserved so the value can still be displayed and stored.
function normalizeCwdForMatch(value) {
  let text = String(value || "").trim();
  if (process.platform === "win32") {
    if (text.startsWith("\\\\?\\UNC\\")) {
      text = "\\\\" + text.slice(8);
    } else if (text.startsWith("\\\\?\\")) {
      text = text.slice(4);
    }
    text = text.replace(/\//g, "\\").replace(/\\+$/, "");
  }
  return text;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 15000;
const DEFAULT_READY_TIMEOUT_MS = 15000;
const THREAD_SELECTION_TIMEOUT_MS = process.platform === "win32" ? 9000 : 4000;
const SHARED_SWITCH_FAILURES = new Set([
  "desktop_busy", "desktop_attachments", "desktop_draft", "sidebar_opening", "codex_thread_not_visible",
  "codex_thread_ambiguous", "codex_thread_disabled", "codex_previous_thread_unavailable",
]);

// A suggested follow-up is rendered inside the otherwise empty editor.
// Only ignore that exact, inert widget when it accounts for ALL text.
function emptySuggestionExpression(editor) {
  if (process.platform !== "darwin" && process.platform !== "win32") return "false";
  return `((editor) => {
    if (!editor?.matches?.('[data-codex-composer][contenteditable="true"]') || editor.children?.length !== 1) return false;
    const suggestion = editor.querySelector(':scope > p[data-empty-paragraph="true"] > span.ProseMirror-widget[data-cumberbatch][inert][aria-hidden="true"][contenteditable="false"]');
    if (!suggestion || !suggestion.textContent || editor.textContent !== suggestion.textContent) return false;
    return [...suggestion.parentElement.children].every(child =>
      child === suggestion || child.matches('img.ProseMirror-separator, br.ProseMirror-trailingBreak'));
  })(${editor})`;
}

// 新建后未发送的项目草稿没有正式会话 ID。只允许离开 Panel 打开且仍为空的同一份草稿。
function verifyProjectDraftSource(fingerprint) {
  return `
    if (selected.length) return 'desktop_busy';
    const composer = ${composerContainerElementExpression()};
    ${anonymousDraftFingerprintSource()}
    if (anonymousDraftFingerprint() !== ${JSON.stringify(fingerprint)}) return 'desktop_draft';
    ${composerDraftContentStateSource()}
    const draft = prismComposerDraftContentState();
    if (!draft.composer_available || draft.composer_text.trim()) return 'desktop_draft';
    if (draft.composer_has_attachments) return 'desktop_attachments';
  `;
}

const CLIENT_DRAFT_ID = /^client-new-thread:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

// Desktop 26.1218 keeps a local client alias on the row after submission.
// Only an explicit selection between two verified local Codex conversations
// may leave a running turn in the background. Keep all shared-host guards.
function localCodexSelection(threadID, from) {
  const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
  const draft = from?.draftFingerprint;
  const returning = from === "";
  if (process.platform !== "darwin" || !uuid.test(threadID) || from === threadID) return "null";
  if (draft ? !CLIENT_DRAFT_ID.test(draft) : !returning && !uuid.test(from)) return "null";
  // An empty foreground ID alone can also mean an unbound draft. Require
  // another active sidebar destination before returning from a shared agent.
  const verifySource = returning
    ? `if (currentThreadId || !nodes('[data-sidebar-destination][aria-current="page"]').length) return null;`
    : `if (currentThreadId !== ${JSON.stringify(draft ? "" : from)}) return 'desktop_busy';`;
  return navigationExpression(threadID, `
    const currentThreadId = ${foregroundThreadIdExpression()};
    ${verifySource}
    if (nodes('[role="dialog"], [role="menu"], [aria-modal="true"]').length) return 'desktop_busy';
    const rows = [...document.querySelectorAll('[data-app-action-sidebar-thread-row]')];
    const alias = el => el.getAttribute('data-app-action-sidebar-thread-id') || '';
    const native = el => el.getAttribute('data-sidebar-archive-thread-id');
    const local = el => el.getAttribute('data-app-action-sidebar-thread-host-id') === 'local'
      && el.getAttribute('data-app-action-sidebar-thread-kind') === 'local';
    const clientRow = el => local(el) && /^local:client-new-thread:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(alias(el));
    const nativeRow = el => local(el) && (alias(el) === native(el) || alias(el) === 'local:' + native(el));
    const isSelected = el => el.getAttribute('data-app-action-sidebar-thread-selected') === 'true';
    const selected = rows.filter(el => visible(el) && isSelected(el));
    ${draft ? verifyProjectDraftSource(draft) : returning ? "" :
      `if (!selected.length || !selected.every(el => native(el) === ${JSON.stringify(from)}
        && (clientRow(el) || (!localizedStop && nativeRow(el))))) return null;`}
    const matches = rows.filter(el => native(el) === identity);
    if (!matches.length) return null;
    ${returning ? "if (matches.every(el => alias(el) === identity || alias(el) === 'local:' + identity)) return null;" : ""}
    // Native UUID rows use the existing navigation path and its Stop guard.
    if (matches.every(nativeRow)) return null;
    if (!matches.every(clientRow) || new Set(matches.map(alias)).size !== 1) return 'codex_thread_ambiguous';
    // Recent can bind before a hidden project copy. Never use an unbound row
    // as a target or disregard conflicting IDs, even on hidden copies.
    const others = rows.filter(el => alias(el) === alias(matches[0]) && native(el) !== identity);
    if (others.length) {
      if (${Boolean(draft || returning)} || others.some(el => native(el) || visible(el) || isSelected(el) || !clientRow(el)))
        return 'codex_thread_ambiguous';
      if (localizedStop) return 'desktop_busy';
    }
    const visibleMatches = matches.filter(visible);
    if (!visibleMatches.length) return null;
    const target = visibleMatches.find(el => !el.disabled && el.getAttribute('aria-disabled') !== 'true');
    if (!target) return 'codex_thread_disabled';
    target.click();
    return identity;
  `);
}

// Run the draft check and the sidebar navigation in the same renderer turn.
function managedNavigation(threadID, from = "") {
  const checkStopFirst = !from || Boolean(from.draftFingerprint);
  const macSafety = process.platform !== "darwin" ? "" : `
    // File inputs are intentionally hidden even in the current composer. The
    // native attachment preview can mount after files have already been picked.
    const composers = [...document.querySelectorAll('[data-codex-composer-root], [data-thread-scroll-footer], .messaging-root [data-role="composer"]')].filter(visible);
    if (composers.some(composer => [...composer.querySelectorAll('input[type="file"]')].some(input => input.files?.length))) return 'desktop_attachments';
    // Keep old rows without a native identity compatible. A conflicting real
    // UUID on a fallback candidate, however, is evidence that it is not ours.
    const requested = ${JSON.stringify(threadID)};
    const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
    if (uuid.test(requested)) {
      const rows = [...document.querySelectorAll('[data-app-action-sidebar-thread-row]')].filter(visible);
      const alias = row => row.getAttribute('data-app-action-sidebar-thread-id') || '';
      const exact = rows.filter(row => alias(row) === requested);
      const candidates = exact.length ? exact : rows.filter(row => alias(row).endsWith(':' + requested));
      if (candidates.some(row => {
        const native = row.getAttribute('data-sidebar-archive-thread-id') || '';
        return uuid.test(native) && native.toLowerCase() !== requested.toLowerCase();
      })) return 'codex_thread_ambiguous';
    }
  `;
  return `(() => {
    const visible = el => el.getClientRects().length && !el.closest('[inert],[hidden],[aria-hidden="true"]');
    const editors = document.querySelectorAll('[contenteditable="true"], [contenteditable="plaintext-only"], textarea');
    if ([...editors].some(el => visible(el) && (el.value ?? el.innerText ?? el.textContent ?? '').trim()
      && !${emptySuggestionExpression("el")})) return 'desktop_draft';
    ${macSafety}
    // Some desktop versions expose only a localized Stop button.
    const buttons = document.querySelectorAll('[data-codex-composer-root] button, [data-thread-scroll-footer] button');
    const localizedStop = [...buttons].some(el => visible(el) && /^(stop( generating| response| streaming| running| codex)?|停止(生成|运行|响应|回复)?|中断)($|\\s|[（(])/i
        .test((el.getAttribute('aria-label') || el.getAttribute('title') || '').trim()));
    if (${checkStopFirst} && localizedStop) return 'desktop_busy';
    const selection = ${localCodexSelection(threadID, from)};
    if (selection) return selection;
    if (localizedStop) return 'desktop_busy';
    return ${codexNavigation(threadID)};
  })()`;
}

// These vector prefixes are version-scoped Codex Desktop capabilities. They
// are deliberately preferred over localized labels so a Chinese/English UI
// switch cannot turn a remote command into a different native action.
const GOAL_ICON_PREFIX = "M9.96861 1.91681";
const GOAL_ICON_PREFIXES = [GOAL_ICON_PREFIX, "M8 0.8125", "M10 1c0.35938"];
const PLAN_ICON_PREFIX = "M8 3.52051C9.07134";
const GOAL_EDIT_ICON_PREFIX = "M4.33496 11";
const GOAL_PAUSE_ICON_PREFIX = "M10.625 7.91667";
const GOAL_RESUME_ICON_PREFIX = "M7.96582 7.81836";
const GOAL_CLEAR_ICON_PREFIX = "M10.6299 1.33496";

// 在桌面页面内执行。分组折叠时项目行仍在 DOM 中，但滚动不能解除祖先的隐藏状态。
// 只使用目标行所属分组的专用开关，不能按本地化标题或通用的 aria-expanded 猜测。
function toggleProjectSection(projectId, restoreHeading) {
  const rows = document.querySelectorAll('[data-app-action-sidebar-project-id=' + JSON.stringify(projectId) + ']');
  if (rows.length !== 1) return "";
  const section = rows[0].closest?.('[data-app-action-sidebar-section]');
  const heading = section?.getAttribute('data-app-action-sidebar-section-heading');
  if (heading !== "Pinned" && heading !== "Projects") return "";
  if (restoreHeading && heading !== restoreHeading) return "";
  const expanding = !restoreHeading;
  if (section.getAttribute('data-app-action-sidebar-section-collapsed') !== String(expanding)) return "";
  const toggles = section.querySelectorAll('button[data-app-action-sidebar-section-toggle]');
  if (toggles.length !== 1) return "";
  const toggle = toggles[0];
  if (toggle.closest('[data-app-action-sidebar-section]') !== section
    || toggle.disabled || toggle.getAttribute('aria-disabled') === 'true' || toggle.hasAttribute('aria-haspopup')
    || toggle.getAttribute('aria-expanded') !== String(!expanding)) return "";
  const rect = toggle.getBoundingClientRect();
  if (!rect.width || !rect.height) return "";
  toggle.click();
  return heading;
}

// Project action menus also expose aria-expanded. Only the unique disclosure
// button in the expected state may be used for a temporary selection.
function projectSelectionToggle(projectId, expand) {
  const rows = document.querySelectorAll('[data-app-action-sidebar-project-id=' + JSON.stringify(projectId) + ']');
  if (rows.length !== 1 || rows[0].getAttribute('data-app-action-sidebar-project-collapsed') !== String(expand)) return null;
  const buttons = rows[0].querySelectorAll('button[aria-expanded="' + String(!expand) + '"]:not([aria-haspopup])');
  return buttons.length === 1 ? buttons[0] : null;
}

// A closed shell can retain hidden project rows. Opening a draft remounts
// the toolbar button on macOS, but the shell and controlled panel persist.
function toggleCreationSidebar(key, restore = false) {
  const valid = (shell, toggle, expanded, controls) => {
    if (!shell || !toggle || shell.getAttribute('data-app-shell-sidebar-open') !== String(expanded)
      || shell.getAttribute('data-app-shell-responsive-sidebar') !== 'false'
      || shell.getAttribute('data-app-shell-page-sidebar') !== String(expanded)
      || toggle.getAttribute('aria-controls') !== controls || controls !== 'app-shell-sidebar'
      || toggle.getAttribute('data-app-shell-sidebar-toggle') !== 'true'
      || toggle.getAttribute('data-app-shell-sidebar-trigger') !== 'true'
      || toggle.disabled || toggle.getAttribute('aria-disabled') === 'true' || toggle.hasAttribute('aria-haspopup')
      || toggle.getAttribute('aria-expanded') !== String(expanded)) return false;
    const rect = toggle.getBoundingClientRect();
    return Boolean(rect.width && rect.height);
  };
  if (restore) {
    const saved = globalThis[key];
    delete globalThis[key];
    if (!saved || !saved.shell.isConnected || !saved.panel.isConnected
      || document.getElementById(saved.controls) !== saved.panel
      || !saved.panel.querySelectorAll('[data-app-action-sidebar-project-row]').length) return false;
    const shells = document.querySelectorAll('[data-app-shell-sidebar-open]');
    const toggles = document.querySelectorAll('button[data-app-shell-sidebar-toggle]');
    if (shells.length !== 1 || shells[0] !== saved.shell || toggles.length !== 1) return false;
    const toggle = toggles[0];
    if (!toggle.isConnected || !saved.shell.contains(saved.panel) || !saved.shell.contains(toggle)
      || (toggle !== saved.toggle && saved.toggle.isConnected)
      || !valid(saved.shell, toggle, true, saved.controls)) return false;
    toggle.click();
    return true;
  }
  const shells = document.querySelectorAll('[data-app-shell-sidebar-open]');
  const toggles = document.querySelectorAll('button[data-app-shell-sidebar-toggle]');
  if (shells.length !== 1 || toggles.length !== 1) return false;
  const shell = shells[0], controls = toggles[0].getAttribute('aria-controls');
  if (!valid(shell, toggles[0], false, controls)) return false;
  const panel = document.getElementById(controls);
  const rect = panel?.getBoundingClientRect();
  if (!panel || !rect || rect.width !== 0 || rect.height !== 0
    || !shell.contains(panel) || !shell.contains(toggles[0])) return false;
  globalThis[key] = { shell, toggle: toggles[0], controls, panel };
  toggles[0].click();
  return true;
}

// React props can retain DOM nodes, Window proxies and cyclic Fiber owners.
// Inspect only own data properties of bounded plain-data containers: never run
// accessors or walk a host object while resolving an exact project identity.
function projectDataSearchSource() {
  const windows = process.platform === "win32";
  return `
    const prismNormalizeProjectPath = (value) => {
      let text = String(value || '').trim();
      if (${windows ? "true" : "false"}) {
        const bs = String.fromCharCode(92);
        const longPathPrefix = bs + bs + '?' + bs;
        const longUncPrefix = longPathPrefix + 'UNC' + bs;
        if (text.startsWith(longUncPrefix)) {
          text = bs + bs + text.slice(longUncPrefix.length);
        } else if (text.startsWith(longPathPrefix)) {
          text = text.slice(longPathPrefix.length);
        }
        text = text.split('/').join(bs);
        while (text.length > 1 && text.endsWith(bs)) text = text.slice(0, -1);
        text = text.toLowerCase();
      }
      return text;
    };
    const findOwnData = (root, match) => {
      const seen = new WeakSet();
      let remaining = 256;
      const visit = (value, depth = 0) => {
        if (!value || typeof value !== 'object' || depth > 10 || seen.has(value) || remaining-- <= 0) return '';
        seen.add(value);
        let descriptors;
        try {
          const prototype = Object.getPrototypeOf(value);
          if (!Array.isArray(value) && prototype !== null && Object.getPrototypeOf(prototype) !== null) return '';
          descriptors = Object.getOwnPropertyDescriptors(value);
        } catch { return ''; }
        const matched = match(descriptors);
        if (matched) return matched;
        for (const [key, descriptor] of Object.entries(descriptors)) {
          if (['_owner', '_store', 'ref', 'stateNode', 'return'].includes(key) || !Object.hasOwn(descriptor, 'value')) continue;
          const found = visit(descriptor.value, depth + 1);
          if (found) return found;
          if (remaining <= 0) break;
        }
        return '';
      };
      return visit(root);
    };
    const findExactProject = (root, requestedCwd, expectedProjectID = '') => {
      const exact = findOwnData(root, (descriptors) => {
        const projectID = descriptors.projectId?.value;
        return descriptors.path?.value === requestedCwd && typeof projectID === 'string' && projectID.trim()
          && (!expectedProjectID || projectID === expectedProjectID) ? projectID.trim() : '';
      });
      if (exact) return exact;
      // Fall back to a normalized comparison so Windows long-path cwds from the
      // thread store still resolve the plain project path used by the desktop.
      const requestedNormalized = prismNormalizeProjectPath(requestedCwd);
      if (!requestedNormalized) return '';
      return findOwnData(root, (descriptors) => {
        const projectID = descriptors.projectId?.value;
        return descriptors.path?.value !== undefined
          && prismNormalizeProjectPath(descriptors.path?.value) === requestedNormalized
          && typeof projectID === 'string' && projectID.trim()
          && (!expectedProjectID || projectID === expectedProjectID) ? projectID.trim() : '';
      });
    };
  `;
}

// Windows /plan is a native inline skill mention, not a persistent toggle.
// Resolve only the editor's committed controller and an exact leading mention.
function windowsPlanMentionSource(platform = process.platform) {
  if (platform !== "win32") return "const prismWindowsPlanMention = () => null;";
  return `
    const prismWindowsPlanMention = (editor) => {
      if (!editor) return null;
      ${committedFiberSource()}
      const controllers = new Set();
      for (let element = editor; element; element = element.parentElement) {
        for (let fiber = committedFiber(element), depth = 0; fiber && depth < 64; fiber = currentFiber(fiber.return), depth++) {
          const controller = composerOwn(composerOwn(fiber, 'memoizedProps'), 'composerController');
          if (controller?.view?.dom === editor) controllers.add(controller);
        }
      }
      if (controllers.size !== 1) return null;
      const controller = [...controllers][0], view = controller.view, doc = view?.state?.doc;
      if (view.isDestroyed || !doc || doc.type?.name !== 'doc' || doc.childCount !== 1) return null;
      const paragraph = doc.child(0);
      if (paragraph.type?.name !== 'paragraph' || paragraph.childCount < 1) return null;
      const mention = paragraph.child(0), attrs = mention.attrs;
      if (mention.type?.name !== 'skillMention' || mention.nodeSize !== 1 || attrs?.name !== 'plan:plan'
        || attrs.displayName !== 'Plan' || typeof attrs.path !== 'string' || !attrs.path.trim()) return null;
      let suffix = '';
      for (let index = 1; index < paragraph.childCount; index++) {
        const node = paragraph.child(index);
        if (node.type?.name !== 'text' || typeof node.text !== 'string') return null;
        suffix += node.text;
      }
      const mentions = [...editor.querySelectorAll('span[skill-mention-name]')];
      if (mentions.length !== 1) return null;
      const domMention = mentions[0];
      if (domMention.getAttribute('skill-mention-name') !== 'plan:plan'
        || domMention.getAttribute('skill-mention-display-name') !== 'Plan'
        || domMention.getAttribute('skill-mention-path') !== attrs.path
        || domMention.getAttribute('data-appearance') !== 'inline-mention'
        || domMention.getAttribute('data-prompt-link-label') !== '$plan:plan'
        || !domMention.querySelector('[contenteditable="false"]')) return null;
      return { editor, controller, view, doc, mention, domMention, from: 1, to: 2, suffix };
    };
  `;
}

// Plain mode would convert the native skill mention to a text link. Insert
// only into its empty placeholder and pin the resulting document until submit.
function beginWindowsPlanSubmission(editor, key, text, path, resolve) {
  const state = resolve(editor);
  if (!state || state.mention.attrs.path !== path || state.suffix.trim()) return false;
  const { view, to, suffix } = state;
  const body = text ? " " + text : suffix;
  if (text) view.dispatch(view.state.tr.insertText(body, to, to + suffix.length));
  const after = resolve(editor);
  if (!after || after.view !== view || after.mention.attrs.path !== path || after.suffix !== body) return false;
  const current = () => editor.isConnected && !view.isDestroyed && view.state.doc === after.doc &&
    after.controller.view === view && resolve(editor)?.doc === after.doc;
  const restore = () => { clearTimeout(timer); delete window[key]; };
  const timer = setTimeout(restore, 15000);
  window[key] = {
    matches: (candidate, value) => candidate === editor && text === value && current(),
    ready: current,
    restore,
  };
  return true;
}

function goalPlanDOMHelpersSource() {
  return `
    const prismVisible = (element) => {
      const rect = element && element.getBoundingClientRect();
      return Boolean(rect && rect.width > 0 && rect.height > 0);
    };
    const prismFirstPath = (element) => String(element?.querySelector('svg path')?.getAttribute('d') || '');
    const prismGoalIcon = (value) => ${JSON.stringify(GOAL_ICON_PREFIXES)}.some((prefix) => String(value || '').startsWith(prefix));
    const prismHasIcon = (element, prefix) => prefix === ${JSON.stringify(GOAL_ICON_PREFIX)}
      ? prismGoalIcon(prismFirstPath(element)) : prismFirstPath(element).startsWith(prefix);
    // Goal's own rendered component receives the durable native goal object.
    // Read only explicit data properties on its owner chain; never invoke
    // getters, traverse a global store, or inspect another conversation tree.
    const prismNativeGoal = (element) => {
      const candidates = new Set();
      const starts = [element, ...[...(element?.querySelectorAll('button') || [])].filter(prismVisible)];
      const own = (object, key) => object && typeof object === 'object'
        ? Object.getOwnPropertyDescriptor(object, key)?.value : undefined;
      for (const start of starts) {
        const key = Object.keys(start || {}).find((name) => name.startsWith('__reactFiber$'));
        for (let fiber = key ? start[key] : null, depth = 0; fiber && depth < 16; fiber = fiber.return, depth += 1) {
          const goal = own(own(fiber, 'memoizedProps'), 'goal');
          const status = own(goal, 'status');
          const objective = own(goal, 'objective');
          if (typeof objective === 'string' && ['active', 'paused', 'blocked', 'usageLimited', 'budgetLimited', 'complete'].includes(status)) candidates.add(goal);
        }
      }
      return candidates.size === 1 ? [...candidates][0] : null;
    };
    const prismGoalCard = () => {
      const goalIcons = [...document.querySelectorAll('svg')]
        .filter(prismVisible)
        .filter((svg) => prismGoalIcon(svg.querySelector('path')?.getAttribute('d')));
      const cards = [];
      for (const icon of goalIcons) {
        for (let node = icon.parentElement, depth = 0; node && depth < 7; node = node.parentElement, depth += 1) {
          const buttons = [...node.querySelectorAll('button')].filter(prismVisible);
          const hasEdit = buttons.some((button) => prismHasIcon(button, ${JSON.stringify(GOAL_EDIT_ICON_PREFIX)}));
          const hasClear = buttons.some((button) => prismHasIcon(button, ${JSON.stringify(GOAL_CLEAR_ICON_PREFIX)}));
          const hasPause = buttons.some((button) => prismHasIcon(button, ${JSON.stringify(GOAL_PAUSE_ICON_PREFIX)}));
          const hasResume = buttons.some((button) => prismHasIcon(button, ${JSON.stringify(GOAL_RESUME_ICON_PREFIX)}));
          // The compact Goal card omits Edit until its expanded view is open.
          // Clear plus any lifecycle control remains a unique durable Goal
          // signature, while slash-command rows contain none of these controls.
          if (hasClear && (hasEdit || hasPause || hasResume || prismNativeGoal(node))) {
            cards.push(node);
            break;
          }
        }
      }
      const unique = cards.filter((card, index) => cards.indexOf(card) === index);
      return unique.length === 1 ? unique[0] : null;
    };
    const prismGoalControl = (kind) => {
      const card = prismGoalCard();
      if (!card) return null;
      const prefix = {
        edit: ${JSON.stringify(GOAL_EDIT_ICON_PREFIX)},
        pause: ${JSON.stringify(GOAL_PAUSE_ICON_PREFIX)},
        resume: ${JSON.stringify(GOAL_RESUME_ICON_PREFIX)},
        clear: ${JSON.stringify(GOAL_CLEAR_ICON_PREFIX)},
      }[kind];
      if (!prefix) return null;
      const candidates = [...card.querySelectorAll('button')]
        .filter(prismVisible)
        .filter((button) => prismHasIcon(button, prefix));
      return candidates.length === 1 ? candidates[0] : null;
    };
    const prismGoalState = () => {
      const card = prismGoalCard();
      const composerRoot = ${visibleDesktopElementExpression('[data-codex-composer-root]')};
      if (!card) return { status: 'none', objective: '', available: Boolean(prismVisible(composerRoot)) };
      const nativeGoal = prismNativeGoal(card);
      const nativeStatus = nativeGoal ? Object.getOwnPropertyDescriptor(nativeGoal, 'status')?.value : '';
      const hasPause = Boolean(prismGoalControl('pause'));
      const hasResume = Boolean(prismGoalControl('resume'));
      // The remote contract has only none/running/paused. Retain an existing
      // inactive or completed goal as paused, with only its actual actions.
      const status = nativeStatus ? (nativeStatus === 'active' ? 'running' : 'paused')
        : hasPause && !hasResume ? 'running' : 'paused';
      // Newer Goal cards wrap status/objective/timer in a div next to the
      // icon; older cards put those three spans directly inside the button.
      const summaryGroups = [...card.querySelectorAll('button')].filter(prismVisible).map((button) => {
        const directSpans = [...button.children].filter((child) => child.tagName === 'SPAN');
        if (directSpans.length === 3) return directSpans;
        if (directSpans.length === 4 && prismHasIcon(button, ${JSON.stringify(GOAL_ICON_PREFIX)})) return directSpans.slice(-3);
        if (!prismHasIcon(button, ${JSON.stringify(GOAL_ICON_PREFIX)})) return null;
        const wrappers = [...button.children].filter((child) => child.tagName === 'DIV');
        const groups = wrappers.map((wrapper) => [...wrapper.children].filter((child) => child.tagName === 'SPAN'))
          .filter((spans) => spans.length === 3);
        return groups.length === 1 ? groups[0] : null;
      }).filter(Boolean);
      const spans = summaryGroups.length === 1 ? summaryGroups[0] : [];
      // The goal row is structurally status / objective / elapsed-time. Read
      // the middle value so neither translated status nor the timer leaks into
      // the objective projected to Prism clients.
      const objectiveSpan = spans.length >= 3 ? spans[spans.length - 2] : null;
      const directObjective = objectiveSpan
        ? [...(objectiveSpan.childNodes || [])]
          .filter((node) => node && node.nodeType === 3)
          .map((node) => String(node.nodeValue || ''))
          .join('')
          .trim()
        : '';
      const objective = directObjective || String(objectiveSpan?.innerText || objectiveSpan?.textContent || '').trim();
      return {
        status,
        ...(nativeStatus ? { native_status: nativeStatus } : {}),
        objective,
        available: true,
        actions: {
          edit: Boolean(prismGoalControl('edit')),
          pause: Boolean(prismGoalControl('pause')),
          resume: Boolean(prismGoalControl('resume')),
          clear: Boolean(prismGoalControl('clear')),
        },
      };
    };
    const prismPlanIndicator = () => {
      const composerRoot = ${visibleDesktopElementExpression('[data-codex-composer-root]')};
      if (!prismVisible(composerRoot)) return null;
      const candidates = [...composerRoot.querySelectorAll('button')]
        .filter(prismVisible)
        .filter((button) => !button.closest('[data-list-navigation-item="true"], [role="menu"], [role="listbox"]'))
        .filter((button) => prismHasIcon(button, ${JSON.stringify(PLAN_ICON_PREFIX)}) || prismHasIcon(button, 'M8 3.80762'));
      return candidates.length === 1 ? candidates[0] : null;
    };
    ${windowsPlanMentionSource()}
    const prismGoalPlanState = () => ({
      plan_mode: { enabled: Boolean(prismPlanIndicator() || prismWindowsPlanMention(${composerEditableElementExpression()})), available: Boolean(prismVisible(${visibleDesktopElementExpression('[data-codex-composer-root]')})) },
      goal: prismGoalState(),
    });
  `;
}

// A voice button and the Goal submit button can share the same Component.
// Resolve the current editor's native Goal mode separately, then require the
// same live send action used for messages. Never infer mode from button text.
function goalEditorSource() {
  return `
    const prismGoalEditor = () => {
      const editor = ${composerEditableElementExpression()};
      if (!editor) return null;
      ${committedFiberSource()}
      let controller, mode, clear;
      for (let el = editor; el && !controller; el = el.parentElement) {
        for (let f = committedFiber(el), depth = 0; f && depth < 64; f = currentFiber(f.return), depth++) {
          const props = f.memoizedProps;
          if (!props) continue;
          if (props.composerController?.view?.dom === editor) controller = props.composerController;
          if (typeof props.isGoalMode === 'boolean') mode ??= props.isGoalMode;
          if (props.hasGoal === true && typeof props.onClearGoal === 'function') clear ??= props.onClearGoal;
        }
      }
      if (!controller || controller.view.isDestroyed || typeof controller.getText !== 'function') return null;
      const draft = controller.getText();
      if (typeof draft !== 'string') return null;
      return { editor, controller, draft, active: mode === true, clear };
    };
  `;
}

function goalComposerSubmitElementExpression(objective, plainKey = "") {
  return `(() => {
    ${goalEditorSource()}
    const goal = prismGoalEditor();
    if (!goal?.active || goal.draft.trim() !== ${JSON.stringify(objective)}) return null;
    ${plainKey ? `if (!window[${JSON.stringify(plainKey)}]?.matches(goal.editor, ${JSON.stringify(objective)})) return null;` : ""}
    ${composerPrimaryActionFactsSource()}
    const facts = prismComposerPrimaryActionFacts();
    if (facts.response_in_progress || (${composerSubmissionKind.toString()})(facts) !== 'send') return null;
    return facts.element;
  })()`;
}

// Retained inactive conversation trees contain the same Composer selectors.
// Resolve controls by their rendered box before reading or activating them.
function visibleDesktopElementExpression(selector) {
  return `(() => [...document.querySelectorAll(${JSON.stringify(selector)})].find((element) => {
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }) || null)()`;
}

// Both selectors describe the same combined model/reasoning owner across
// Desktop versions. Refuse ambiguous visible owners rather than picking one.
function intelligenceTriggerElementExpression() {
  const selector = '[data-codex-intelligence-trigger="true"], [data-composer-navigation-target="reasoning"][data-selected-reasoning-effort]';
  return `(() => {
    const candidates = [...document.querySelectorAll(${JSON.stringify(selector)})].filter((element) => {
      const rect = element.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    });
    return candidates.length === 1 ? candidates[0] : null;
  })()`;
}

// A new thread has no conversation marker yet. Recheck its native owner on
// both snapshots, including when the target is the editor or submit button.
function hiddenComposerClickExpression(kind, key, validate = false, draft = "", script = "") {
  const selector = kind === "permission"
    ? '[data-composer-navigation-target="permissions"]'
    : '[data-codex-intelligence-trigger="true"], [data-composer-navigation-target="reasoning"][data-selected-reasoning-effort]';
  const targets = kind === "draft" ? `[(${script})]` : `[...document.querySelectorAll(${JSON.stringify(selector)})]`;
  const owner = draft ? `
    const currentThreadId = ${foregroundThreadIdExpression()};
    const composer = ${composerContainerElementExpression()};
    ${anonymousDraftFingerprintSource()}
    if (threadID || currentThreadId || !composer || !root.contains(composer)
      || anonymousDraftFingerprint() !== ${JSON.stringify(draft)}) return null;
  ` : `if (!threadID) return previous ? null : { useOrdinaryClick: true };`;
  return `(() => {
    const key = ${JSON.stringify(key)};
    const previous = window[key];
    delete window[key];
    const visible = (el) => {
      const rect = el && el.getBoundingClientRect();
      return Boolean(rect && rect.width > 0 && rect.height > 0
        && !el.closest('[inert],[hidden],[aria-hidden="true"]'));
    };
    if (document.hidden !== true || document.visibilityState !== 'hidden') return null;
    const roots = [...document.querySelectorAll('[data-codex-composer-root]')].filter(visible);
    const targets = ${targets}.filter(visible);
    if (roots.length !== 1 || targets.length !== 1) return null;
    const root = roots[0], target = targets[0];
    if (!root.contains(target) || !target.isConnected || target.disabled
      || target.getAttribute('aria-disabled') === 'true'
      || target.closest('[disabled],[aria-disabled="true"]')
      || target.closest('[role="menu"],[role="listbox"]')) return null;
    const markers = [...document.querySelectorAll('[data-above-composer-conversation-id]')]
      .filter(marker => visible(marker.parentElement));
    if (markers.length > 1) return null;
    const marker = markers[0] || null;
    const threadID = marker ? marker.getAttribute('data-above-composer-conversation-id') : '';
    ${owner}
    const rect = target.getBoundingClientRect();
    const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
    if (![rect.left, rect.top, rect.width, rect.height, x, y].every(Number.isFinite)
      || x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight
      || !target.contains(document.elementFromPoint(x, y))) return null;
    const state = { target, root, marker, threadID, ${draft ? "composer," : ""} href: location.href,
      left: rect.left, top: rect.top, width: rect.width, height: rect.height,
      viewportWidth: window.innerWidth, viewportHeight: window.innerHeight };
    if (${validate ? "true" : "false"}) {
      if (!previous || Date.now() - previous.createdAt > 2000
        || !Object.keys(state).every(name => state[name] === previous[name])) return null;
    } else {
      window[key] = { ...state, createdAt: Date.now() };
    }
    return { x, y };
  })()`;
}

// The rich editor can persist literal text as Markdown (hw.model -> hw\.model).
// Use the native controller's plain format for just this empty composer. Keep the
// restore handle in the renderer so a lost CDP connection cannot strand the mode.
function beginPlainSubmission(editor, key) {
  if (!editor) return false;
  let controller;
  for (let el = editor; el && !controller; el = el.parentElement) {
    const fiber = Object.keys(el).find(name => name.startsWith("__reactFiber$"));
    for (let node = el[fiber], depth = 0; node && depth < 24; node = node.return, depth++) {
      const candidate = node.memoizedProps?.composerController;
      if (candidate?.view?.dom === editor) {
        controller = candidate;
        break;
      }
    }
  }
  if (!controller || controller.plainTextMode !== false || controller.persistedTextFormat !== "markdown" ||
      typeof controller.setPlainTextMode !== "function" || typeof controller.getPersistedText !== "function") return false;
  const { view } = controller;
  if (view.isDestroyed || controller.getPersistedText(view.state.doc) !== "") return "draft_stale";
  const restore = () => {
    clearTimeout(timer);
    delete window[key];
    if (!view.isDestroyed && controller.view === view && controller.plainTextMode) controller.setPlainTextMode(false);
  };
  let timer = setTimeout(restore, 15000);
  let verifiedDoc;
  const active = () => !view.isDestroyed && controller.view === view && controller.persistedTextFormat === "plain";
  window[key] = {
    restore,
    matches(current, text) {
      if (current !== editor || !active()) return false;
      const doc = view.state.doc;
      if (controller.getPersistedText(doc, { submitted: true }).replace(/\r\n/g, "\n").trim() !== text) return false;
      verifiedDoc = doc;
      return true;
    },
    ready() {
      // ProseMirror documents are immutable. Check again when resolving the
      // button and renew the disconnect timer for the mouse event sequence.
      if (!active() || !verifiedDoc || verifiedDoc !== view.state.doc || !editor.isConnected) return false;
      clearTimeout(timer);
      timer = setTimeout(restore, 15000);
      return true;
    },
  };
  try {
    controller.setPlainTextMode(true);
    return true;
  } catch (error) {
    restore();
    throw error;
  }
}

function composerEditableElementExpression() {
  return `(() => {
    const visible = (element) => {
      const rect = element && element.getBoundingClientRect();
      return Boolean(rect && rect.width > 0 && rect.height > 0);
    };
    const root = ${visibleDesktopElementExpression('[data-codex-composer-root]')};
    if (!visible(root)) return null;
    const editableCandidates = [
      ...root.querySelectorAll('textarea, input:not([type="hidden"]), [contenteditable="true"]'),
    ]
      .filter(visible)
      .filter((element) => element.getAttribute('aria-disabled') !== 'true' && !element.disabled)
      .filter((element) => !element.closest('[role="menu"], [role="listbox"]'));
    // Goal mode mounts a real contenteditable inside the legacy Composer
    // wrapper. Prefer that editor so the wrapper and child do not make an
    // otherwise unambiguous input look ambiguous.
    if (editableCandidates.length === 1) return editableCandidates[0];
    if (editableCandidates.length > 1) return null;
    const legacyCandidates = [...root.querySelectorAll('[data-codex-composer]')]
      .filter(visible)
      .filter((element) => element.getAttribute('aria-disabled') !== 'true' && !element.disabled)
      .filter((element) => !element.closest('[role="menu"], [role="listbox"]'));
    return legacyCandidates.length === 1 ? legacyCandidates[0] : null;
  })()`;
}

// In current Codex Desktop the normal Composer marker and the newer root can
// be siblings. Prefer the real Composer marker for normal message operations;
// using the root first makes its child query miss that sibling and falsely
// report that no editable input exists. Goal-specific UI can still fall back
// to the root when the regular marker is intentionally replaced.
function composerContainerElementExpression() {
  return `(() => {
    const visible = (element) => {
      const rect = element && element.getBoundingClientRect();
      return Boolean(rect && rect.width > 0 && rect.height > 0);
    };
    const legacy = ${visibleDesktopElementExpression('[data-codex-composer="true"], [data-codex-composer]')};
    if (visible(legacy)) return legacy;
    const root = ${visibleDesktopElementExpression('[data-codex-composer-root]')};
    return visible(root) ? root : null;
  })()`;
}

// Draft emptiness must describe the actual editor, not its surrounding controls.
// Goal and model controls can render text inside the Composer container.
function composerDraftContentStateSource() {
  return `
    const prismComposerDraftContentState = () => {
      const container = ${composerContainerElementExpression()};
      const selector = 'textarea, input:not([type="hidden"]), [contenteditable="true"]';
      const candidates = container ? [
        ...(container.matches(selector) ? [container] : []),
        ...container.querySelectorAll(selector),
      ].filter((element) => {
        const rect = element.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && !element.disabled
          && element.getAttribute('aria-disabled') !== 'true'
          && !element.closest('[role="menu"], [role="listbox"]');
      }) : [];
      const editor = candidates.length === 1 ? candidates[0] : null;
      ${composerAttachmentStateSource()}
      const attachments = prismComposerAttachmentState();
      const text = !editor ? null
        : typeof editor.value === 'string' ? editor.value
        : ${emptySuggestionExpression("editor")} ? ''
        : typeof editor.innerText === 'string' ? editor.innerText
        : typeof editor.textContent === 'string' ? editor.textContent : null;
      return {
        composer_text: text,
        composer_available: Boolean(editor) && text !== null,
        composer_has_attachments: attachments.present === true,
      };
    };
  `;
}

function composerPrimaryActionElementExpression(expectedSubmissionKind) {
  return `(() => {
    ${composerPrimaryActionFactsSource()}
    const facts = prismComposerPrimaryActionFacts();
    const submissionKind = (${composerSubmissionKind.toString()})(facts);
    return submissionKind === ${JSON.stringify(expectedSubmissionKind)} ? facts.element : null;
  })()`;
}

// Codex attachment cards have changed DOM shape across Desktop builds.  The
// file name is the native, locale-independent payload identity; inspect it
// only inside the composer surface, never in the transcript or sidebar.
function composerAttachmentStateSource() {
  return `
    const prismComposerAttachmentState = (expected = []) => {
      const composer = ${composerContainerElementExpression()};
      if (!composer) return { present: false, matched: false, count: 0 };
      const visible = el => {
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && !el.closest?.('[hidden],[inert],[aria-hidden="true"]');
      };
      // Queued image previews share the surface class. Count each top-level
      // card once, including cards with a nested hover overlay.
      const area = composer.closest?.('[data-thread-scroll-footer="true"]') || document;
      const cards = [...area.querySelectorAll('.composer-attachment-surface')].filter(el =>
        visible(el) && !el.closest?.('[data-history-message-id],[data-turn-transcript]')
          && !el.parentElement?.closest?.('.composer-attachment-surface')
          && (!el.matches?.('img') || el.closest('[data-composer-attachments-row]')));
      const result = { present: cards.length > 0, count: cards.length, matched: false };
      if (!expected.length || cards.length !== expected.length) return result;
      const normalize = value => String(value || '').normalize('NFC').replace(/\\s+/g, ' ').trim();
      const names = cards.map(card => {
        const fields = new Set();
        const labels = [];
        for (const el of [card, ...card.querySelectorAll('*')]) {
          const fileName = el.getAttribute('data-attachment-name') || el.getAttribute('data-file-name');
          if (fileName) return { fields: new Set([normalize(fileName)]), labels: [] };
          for (const key of ['aria-label','title','alt']) {
            fields.add(normalize(el.getAttribute(key)));
          }
          if (el !== card && el.matches?.('button')) labels.push(normalize(el.getAttribute('aria-label')));
          if (!el.childElementCount) fields.add(normalize(el.textContent));
        }
        for (const line of (card.innerText || '').split('\\n')) fields.add(normalize(line));
        return { fields, labels };
      });
      // Native remove buttons sometimes contain a localized verb and a name.
      // Consume one card per file, so an existing card cannot satisfy a retry.
      result.matched = expected.every(file => {
        const candidates = file.map(normalize).filter(Boolean);
        const i = names.findIndex(({ fields, labels }) => candidates.some(name =>
          fields.has(name) || labels.some(label => label.endsWith(' ' + name))));
        if (i < 0) return false;
        names.splice(i, 1);
        return true;
      });
      return result;
    };
  `;
}

function committedFiberSource() {
  return `
      // DOM 可以指向任一 alternate；bailout 复用 child 时，return 链并不代表已提交分支。
      // 复用问答控件的共享子树判定，每一级祖先也必须解析当前 Fiber。
      const composerOwn = (value, key) => {
        try { return Object.getOwnPropertyDescriptor(value, key)?.value; } catch { return undefined; }
      };
    const resolveComposerFiber = fiber => {
      if (!fiber) return null;
      const alternate = composerOwn(fiber, 'alternate');
      if (!alternate) return fiber;
      let a = fiber, b = alternate;
      for (let depth = 0; depth < 2048; depth++) {
        const parentA = composerOwn(a, 'return');
        if (!parentA) {
          const current = composerOwn(composerOwn(a, 'stateNode'), 'current');
          return current === a ? fiber : current === b ? alternate : null;
        }
        const parentB = composerOwn(parentA, 'alternate');
        if (!parentB) {
          const next = composerOwn(parentA, 'return');
          if (!next) return null;
          a = b = next;
          continue;
        }
        const childA = composerOwn(parentA, 'child'), childB = composerOwn(parentB, 'child');
        if (childA === childB) {
          let child = childA;
          for (let n = 0; child && n < 50000; n++, child = composerOwn(child, 'sibling')) {
            if (child === a) return fiber;
            if (child === b) return alternate;
          }
          return null;
        }
        if (composerOwn(a, 'return') !== composerOwn(b, 'return')) {
          a = parentA; b = parentB;
        } else {
          let found = false;
          for (const parent of [parentA, parentB]) {
            let child = composerOwn(parent, 'child');
            for (let n = 0; child && n < 50000; n++, child = composerOwn(child, 'sibling')) {
              if (child === a) { a = parent; b = parent === parentA ? parentB : parentA; found = true; break; }
              if (child === b) { b = parent; a = parent === parentA ? parentB : parentA; found = true; break; }
            }
            if (found) break;
          }
          if (!found) return null;
        }
        if (composerOwn(a, 'alternate') !== b) return null;
      }
      return null;
    };
      const composerFiberCache = new Map();
      const currentFiber = (fiber) => {
        if (!fiber) return null;
        if (!composerFiberCache.has(fiber)) composerFiberCache.set(fiber, resolveComposerFiber(fiber));
        return composerFiberCache.get(fiber);
      };
      const committedFiber = (element) => {
        const keys = Object.getOwnPropertyNames(element);
        const key = keys.find((name) => name.startsWith('__reactFiber$'));
        const fiber = key && composerOwn(element, key);
        const propsKey = key && '__reactProps$' + key.slice('__reactFiber$'.length);
        const props = propsKey && composerOwn(element, propsKey);
        const alternate = fiber && composerOwn(fiber, 'alternate');
        // React stores the committed host props on the rendered button.
        if (props && alternate && (fiber.memoizedProps === props) !== (alternate.memoizedProps === props)) {
          return fiber.memoizedProps === props ? fiber : alternate;
        }
        return currentFiber(fiber);
      };
  `;
}

// 两代 Codex 都通过原生主按钮提交。由同一个解析器确认按钮及其状态，
// 候选不唯一或结构未知时停下，避免把听写、语音或停止按钮当成发送。
function composerPrimaryActionFactsSource() {
  return `
    const prismComposerPrimaryActionFacts = () => {
      const visible = (element) => {
        const rect = element && element.getBoundingClientRect();
        return Boolean(rect && rect.width > 0 && rect.height > 0);
      };
      const enabled = (element) => Boolean(
        element && !element.disabled && element.getAttribute('aria-disabled') !== 'true'
      );
      ${committedFiberSource()}
      const isPrimaryButton = (props) => props && typeof props.ariaLabel === 'string' &&
        typeof props.onClick === 'function' && (
          (typeof props.isLoading === 'boolean' && typeof props.disabled === 'boolean' && props.Icon) ||
          (props.supportsMorphing === true && Object.prototype.hasOwnProperty.call(props, 'blockedReasonOpenNonce') &&
            Object.prototype.hasOwnProperty.call(props, 'onPreviewClick'))
        );
      const modernAction = (button, view, owner, element) => {
        const turn = owner?.turn;
        if (!view || !turn || typeof turn.serverInProgress !== 'boolean'
          || typeof turn.hasMessageContent !== 'boolean'
          || typeof owner.submitDisabled !== 'boolean'
          || (turn.serverInProgress && (typeof turn.isAeon !== 'boolean' ||
              (owner.followUpAction !== 'queue' && owner.followUpAction !== 'steer')))) return null;
        // 新版的发送、排队和引导共用按钮组件。停止沿用原生回调身份；
        // 恢复、语音和听写也用相似按钮，但没有文本提交专用的属性。
        const stop = button.onClick === owner.onStop;
        // macOS Desktop 26.1218 removed blockedReasonOpenNonce. Only
        // accept the observed idle text-send control, never queue or steer.
        const idleSubmit = ${process.platform === "darwin"} && !stop && !turn.serverInProgress
          && turn.hasMessageContent && turn.transitionBlocksSubmit === false
          && owner.isStopping !== true && owner.isResumePending !== true
          && button.supportsMorphing === true && button.followUp == null && button.onPreviewClick === undefined
          && ['followUp', 'blockedReason', 'onPreviewClick', 'fullBleedIcon'].every(k => Object.hasOwn(button, k))
          && button.ariaLabel.trim() && element.getAttribute('aria-label') === button.ariaLabel
          && element.querySelector?.('svg path')?.getAttribute('d')?.startsWith('M9.33467 16.6663V4.93978L4.6374 9.63704');
        const submit = Object.prototype.hasOwnProperty.call(button, 'blockedReasonOpenNonce') || idleSubmit;
        if (stop && submit) return null;
        return {
          mode: stop ? 'stop' : submit ? 'submit' : 'other',
          response_in_progress: stop || turn.serverInProgress,
          queueing_enabled: !turn.isAeon && owner.followUpAction === 'queue',
          submit_disabled: Boolean(owner.submitDisabled || button.disabled || button.isLoading || button.blockedReason),
          stopping: owner.isStopping === true,
          resume_pending: owner.isResumePending === true,
          interaction_blocked: view.isInteractionBlocked === true || owner.interactionsEnabled !== true,
          has_message_content: turn.hasMessageContent,
          submission_kind: !submit ? '' : turn.serverInProgress && !turn.isAeon
            ? (owner.followUpAction === 'queue' ? 'queue' : 'guide') : 'send',
        };
      };
      const actionState = (element) => {
        let button;
        let view;
        let owner;
        const legacyOwners = [];
        const turnOwners = [];
        let queueingEnabled = false;
        let interactionBlocked = false;
        let stopping = false;
        let resumePending = false;
        const leaf = committedFiber(element);
        for (let current = leaf, depth = 0; current && depth < 64; current = currentFiber(composerOwn(current, 'return')), depth += 1) {
          const props = current.memoizedProps;
          if (!props || typeof props !== 'object') continue;
          if (props.turn && typeof props.turn.serverInProgress === 'boolean'
            && typeof props.turn.hasMessageContent === 'boolean'
            && typeof props.turn.transitionBlocksSubmit === 'boolean'
            && typeof props.submitDisabled === 'boolean') turnOwners.push(props);
          if (props.queuedFollowUpSubmission && typeof props.queuedFollowUpSubmission === 'object') queueingEnabled = true;
          if (props.isInteractionBlocked === true) interactionBlocked = true;
          if (props.isStopping === true) stopping = true;
          if (props.isResumePending === true) resumePending = true;
          if (!button && isPrimaryButton(props)) button = props;
          if (button && props.primaryAction?.props === button) view = props;
          if (view && !owner && typeof props.handleSubmit === 'function') owner = props;
          if (typeof props.submitButtonMode === 'string'
            && typeof props.isResponseInProgress === 'boolean'
            && typeof props.isQueueingEnabled === 'boolean'
            && typeof props.submitDisabled === 'boolean') legacyOwners.push(props);
        }
        if (!button || Object.hasOwn(button, 'voiceStart')) return null;
        if (view) {
          if (owner) return modernAction(button, view, owner, element);
          // 部分桌面 Composer 直接渲染 key=send、type=submit 的原生主按钮，
          // 该路径没有旧版 handleSubmit owner。发送、停止和听写仍按各自的标记区分。
          if (view.primaryAction?.key !== 'send' || button.type !== 'submit'
            || element.getAttribute('type') !== 'submit' || typeof view.inputInert !== 'boolean') return null;
          return {
            mode: 'submit',
            submission_kind: 'send',
            submit_disabled: button.disabled || button.isLoading,
            interaction_blocked: view.inputInert || view.isInteractionBlocked === true,
          };
        }
        if (legacyOwners.length === 0 && turnOwners.length === 1) {
          const owner = turnOwners[0];
          return {
            mode: owner.turn.serverInProgress ? 'stop' : 'submit',
            response_in_progress: owner.turn.serverInProgress,
            queueing_enabled: queueingEnabled,
            submit_disabled: owner.submitDisabled || owner.turn.transitionBlocksSubmit,
            stopping, resume_pending: resumePending, interaction_blocked: interactionBlocked,
            has_message_content: owner.turn.hasMessageContent,
          };
        }
        if (legacyOwners.length !== 1 || turnOwners.length !== 0) return null;
        const legacy = legacyOwners[0];
        return {
          mode: legacy.submitButtonMode.trim().toLowerCase(),
          response_in_progress: legacy.isResponseInProgress,
          queueing_enabled: legacy.isQueueingEnabled,
          submit_disabled: legacy.submitDisabled,
          stopping: legacy.isStopping === true,
          resume_pending: legacy.isResumePending === true,
          interaction_blocked: legacy.isInteractionBlocked === true,
          has_message_content: legacy.hasMessageContent === true,
        };
      };
      const composer = ${composerContainerElementExpression()};
      if (!composer) return { usable: false, reason: 'composer_unavailable' };
      const editableSurfaces = [
        ...(composer.matches('textarea, input:not([type="hidden"]), [contenteditable="true"]') ? [composer] : []),
        ...composer.querySelectorAll('textarea, input:not([type="hidden"]), [contenteditable="true"]'),
      ].filter(visible).filter((element) => enabled(element) && !element.readOnly);
      if (editableSurfaces.length === 0) return { usable: false, reason: 'composer_input_unavailable' };
      ${composerAttachmentStateSource()}
      const hasNativePayload = editableSurfaces.some((element) => Boolean(
        String(element.value ?? element.innerText ?? element.textContent ?? '').trim()
      )) || prismComposerAttachmentState().present === true;
      let footer = composer.closest?.('[data-thread-scroll-footer="true"]') || null;
      for (let node = composer; !footer && node; node = node.parentElement) {
        if ([...node.querySelectorAll('[data-composer-navigation-target]')].some(visible)) {
          footer = node;
          break;
        }
      }
      if (!footer) return { usable: false, reason: 'composer_footer_unavailable' };
      const candidates = [...footer.querySelectorAll('button, [role="button"]')]
        .filter(visible)
        .filter((element) => !element.hasAttribute('data-composer-navigation-target'))
        .filter((element) => String(element.getAttribute('aria-haspopup') || '').toLowerCase() !== 'menu');
      const actionCandidates = [];
      let otherAction;
      for (const element of candidates) {
        const state = actionState(element);
        if (state?.mode === 'other') otherAction = { ...state, element };
        else if (state) actionCandidates.push({ element, state });
      }
      if (!actionCandidates.length && otherAction) return { ...otherAction, usable: true, enabled: enabled(otherAction.element) };
      if (actionCandidates.length !== 1) return {
        usable: false,
        reason: 'composer_action_owner_ambiguous',
        action_candidate_count: actionCandidates.length,
      };
      const { element, state } = actionCandidates[0];
      return {
        ...state,
        element,
        usable: Boolean(state.mode),
        enabled: enabled(element),
        has_message_content: state.has_message_content || hasNativePayload,
      };
    };
  `;
}

function composerSubmissionKind(facts) {
  if (facts?.usable !== true || facts.enabled !== true || facts.submit_disabled === true
    || facts.interaction_blocked === true || facts.has_message_content !== true) return "";
  if (facts.mode === "submit") return facts.submission_kind || "send";
  // 旧版在排队或引导时仍暴露 Stop 模式。新版的 Stop 是实际停止按钮。
  if (facts.submission_kind === undefined && facts.mode === "stop"
    && facts.response_in_progress === true && typeof facts.queueing_enabled === "boolean") {
    return facts.queueing_enabled ? "queue" : "guide";
  }
  return "";
}

function composerPrimaryActionRuntimeExpression() {
  return `(() => {
    ${composerPrimaryActionFactsSource()}
    const { element, ...facts } = prismComposerPrimaryActionFacts();
    return facts;
  })()`;
}

function composerStopElementExpression() {
  return `(() => {
    ${composerPrimaryActionFactsSource()}
    const facts = prismComposerPrimaryActionFacts();
    return facts.usable && facts.enabled && facts.response_in_progress && facts.mode === 'stop'
      ? facts.element : null;
  })()`;
}

function approvalDOMHelpersSource() {
  return `
    // Approval discovery deliberately uses Codex's version-scoped structural
    // contract and React callback identity. Visible labels are presentation
    // data only: a locale or copy change must never change a remote decision.
    const approvalSurfaceSelector = [
      '[data-codex-approval-surface="true"]',
      '[data-testid*="approval" i]',
      '[data-testid*="permission" i]',
      '[data-prism-approval-surface="true"]',
    ].join(', ');
    const approvalFiberFor = (element) => {
      const key = element && Object.keys(element).find((name) => name.startsWith('__reactFiber$'));
      return key ? element[key] : null;
    };
    const approvalPropsFor = (element) => {
      const directKey = element && Object.keys(element).find((name) => name.startsWith('__reactProps$'));
      if (directKey && element[directKey] && typeof element[directKey] === 'object') return element[directKey];
      const fiber = approvalFiberFor(element);
      return fiber && fiber.memoizedProps && typeof fiber.memoizedProps === 'object' ? fiber.memoizedProps : null;
    };
    const approvalActionHandler = (element) => {
      const props = approvalPropsFor(element);
      if (props && typeof props.onClick === 'function') return props.onClick;
      const form = element && element.closest('form');
      const type = (element && (element.getAttribute('type') || 'submit')).toLowerCase();
      const formProps = form && approvalPropsFor(form);
      return type === 'submit' && formProps && typeof formProps.onSubmit === 'function' ? formProps.onSubmit : null;
    };
    const approvalRegistry = (() => {
      const key = Symbol.for('prism.codex.approval-interactions.v1');
      const current = window[key];
      if (current && current.actions instanceof WeakMap && typeof current.next === 'number') return current;
      const created = { actions: new WeakMap(), next: 1 };
      window[key] = created;
      return created;
    })();
    const approvalActionToken = (handler) => {
      if (typeof handler !== 'function') return '';
      let token = approvalRegistry.actions.get(handler);
      if (!token) {
        token = String(approvalRegistry.next++);
        approvalRegistry.actions.set(handler, token);
      }
      return token;
    };
    const visibleApprovalButtons = (scope) => [...scope.querySelectorAll('button, [role="button"]')]
      .filter((el) => visible(el) && !el.disabled && el.getAttribute('aria-disabled') !== 'true')
      .filter((el) => !el.hasAttribute('aria-haspopup'))
      .filter((el) => Boolean(approvalActionHandler(el)));
    const approvalActionGroup = (surface) => {
      const candidates = [surface, ...surface.querySelectorAll('[role="group"], form, [data-codex-approval-actions="true"]')];
      const groups = candidates.map((candidate) => visibleApprovalButtons(candidate))
        .filter((actions) => actions.length >= 2 && actions.length <= 4)
        .map((actions) => ({
          actions,
          signature: actions.map((action) => approvalActionToken(approvalActionHandler(action))).join('|'),
        }));
      const signatures = [...new Set(groups.map((group) => group.signature).filter(Boolean))];
      return signatures.length === 1 ? groups.find((group) => group.signature === signatures[0])?.actions || null : null;
    };
    const findApprovalActionSurface = () => {
      const candidates = [...document.querySelectorAll(approvalSurfaceSelector + ', [role="dialog"], [role="alertdialog"]')].filter(visible);
      const matched = candidates.filter((surface) => Boolean(approvalActionGroup(surface)));
      const signatures = new Set(matched.map((surface) => approvalActionGroup(surface).map(approvalActionHandler).map(approvalActionToken).join('|')));
      return signatures.size === 1 && matched.length ? matched.sort((a, b) => textOf(a).length - textOf(b).length)[0] : null;
    };
    const findApprovalDialog = () => findApprovalActionSurface();
    const approvalActionElements = (dialog) => dialog ? (approvalActionGroup(dialog) || []) : [];
    const approvalInputElement = (dialog) => dialog
      ? [...dialog.querySelectorAll('textarea, input:not([type="hidden"]), [contenteditable="true"]')]
        .find((el) => visible(el) && !el.disabled && el.getAttribute('aria-disabled') !== 'true') || null
      : null;
    const approvalActionId = (el) => {
      const token = approvalActionToken(approvalActionHandler(el));
      return token ? 'desktop:react:' + token : '';
    };
    const approvalActionMatches = (requestedID, el) => approvalActionId(el) === requestedID;
    const approvalActionRequiresInput = (el, input) => {
      if (!input) return false;
      if ((el.getAttribute('data-requires-input') || '').toLowerCase() === 'true') return true;
      const controls = (el.getAttribute('aria-controls') || '').trim();
      if (controls && input.id && controls.split(/\\s+/).includes(input.id)) return true;
      const form = input.closest('form');
      if (!form) return false;
      const buttonForm = el.closest('form');
      const explicitForm = (el.getAttribute('form') || '').trim();
      const submitsForm = !el.hasAttribute('type') || (el.getAttribute('type') || '').toLowerCase() === 'submit';
      return submitsForm && (buttonForm === form || (explicitForm && form.id === explicitForm));
    };
    const approvalInputDescriptor = (input) => {
      if (!input) return null;
      const label = input.id ? document.querySelector('label[for="' + CSS.escape(input.id) + '"]') : null;
      return {
        enabled: true,
        kind: input.tagName === 'TEXTAREA' || input.getAttribute('contenteditable') === 'true' ? 'text' : (input.getAttribute('type') || 'text'),
        label: textOf(label) || (input.getAttribute('aria-label') || '').trim(),
        placeholder: (input.getAttribute('placeholder') || '').trim(),
        multiline: input.tagName === 'TEXTAREA' || input.getAttribute('contenteditable') === 'true',
      };
    };
    const collectApproval = (threadId = '') => {
      const dialog = findApprovalDialog();
      if (!dialog) return null;
      const titleEl = dialog.querySelector('h1, h2, h3, [data-testid="dialog-title"], strong');
      const codeEl = dialog.querySelector('code, pre, kbd');
      const input = approvalInputElement(dialog);
      const text = textOf(dialog);
      const title = textOf(titleEl) || '等待审批';
      const approvalId = threadId ? ('live:' + threadId) : 'live:current';
      const actions = approvalActionElements(dialog).map((el, index) => {
        const label = textOf(el) || (el.getAttribute('aria-label') || '').trim() || ('Action ' + (index + 1));
        const variant = [el.getAttribute('data-variant'), el.className].join(' ').toLowerCase();
        const style = /danger|destructive/.test(variant)
          ? 'danger'
          : (/primary|default/.test(variant) || index === 0 ? 'primary' : 'secondary');
        return {
          id: approvalActionId(el),
          label,
          style,
          requires_input: approvalActionRequiresInput(el, input),
          available: true,
        };
      });
      return {
        id: approvalId,
        approval_request_id: approvalId,
        title,
        summary: title,
        description: text,
        command: textOf(codeEl),
        method: 'desktop.live.dialog',
        status: 'waiting_approval',
        source: 'desktop_live',
        actions,
        input: approvalInputDescriptor(input),
      };
    };
  `;
}

function queueDOMHelpersSource() {
  return `
    const queueVisible = (el) => {
      if (!el) return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };
    const queueText = (el) => (el ? (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim() : '');
    ${committedFiberSource()}
    const queueFiber = committedFiber;
    const queueMetaCache = new WeakMap();
    const queueMessageMeta = (el) => {
      if (queueMetaCache.has(el)) return queueMetaCache.get(el);
      // 新版的队列项和通用预览组件分层渲染。只接受队列专用 owner，
      // 避免把普通消息、草稿或工具栏上同名的 message 属性当成排队消息。
      let meta = null;
      let preview = '';
      for (let fiber = queueFiber(el), depth = 0; fiber && depth < 64; fiber = currentFiber(fiber.return), depth++) {
        const props = fiber.memoizedProps;
        if (!props || typeof props !== 'object') continue;
        if (typeof props.onDelete === 'function') {
          preview = (typeof props.fullText === 'string' && props.fullText.trim())
            || (typeof props.text === 'string' && props.text.trim()) || preview;
        }
        if (typeof props.isQueueingEnabled !== 'boolean') continue;
        const nested = props.message && typeof props.message === 'object'
          && (typeof props.onSendNowMessage === 'function' || typeof props.onDeleteMessage === 'function');
        const id = String(nested ? props.message.id || '' : props.messageId || props.message_id || '').trim();
        if (!id || (!nested && !props.isQueueingEnabled)) continue;
        const text = nested ? props.message.text : props.messageText || props.message_text;
        meta = { id, content: (typeof text === 'string' && text.trim()) || preview, owner: fiber };
        break;
      }
      queueMetaCache.set(el, meta);
      return meta;
    };
    const queueFooter = () => {
      const visible = [...document.querySelectorAll('[data-thread-scroll-footer="true"]')].filter(queueVisible);
      return visible.length === 1 ? visible[0] : null;
    };
    const queueItemCarriers = () => {
      const footer = queueFooter();
      if (!footer) return [];
      // 普通文本、Markdown 和纯附件没有固定的段落节点。按相同 owner
      // 聚合同一行的预览、按钮和菜单，再找它们的最小公共容器。
      const rows = new Map();
      for (const el of footer.querySelectorAll('p, [role="group"], button, [role="button"]')) {
        if (!queueVisible(el)) continue;
        const meta = queueMessageMeta(el);
        if (!meta) continue;
        const row = rows.get(meta.id);
        if (!row) rows.set(meta.id, { meta, elements: [el] });
        else if (row.meta.owner !== meta.owner) row.ambiguous = true;
        else {
          row.elements.push(el);
          if (!row.meta.content && meta.content) row.meta = meta;
        }
      }
      return [...rows.values()].filter(row => !row.ambiguous);
    };
    const queueItemIDForElement = (el) => queueMessageMeta(el)?.id || '';
    const queueMenuTriggers = (root, itemID) => [...root.querySelectorAll('button, [role="button"]')]
      .filter(queueVisible)
      .filter((el) => (el.getAttribute('aria-haspopup') || '').toLowerCase() === 'menu')
      .filter((el) => queueItemIDForElement(el) === itemID);
    const queueNamedDirectActions = (root, itemID) => [...root.querySelectorAll('button, [role="button"]')]
      .filter(queueVisible)
      .filter((el) => (el.getAttribute('aria-haspopup') || '').toLowerCase() !== 'menu')
      .filter((el) => queueItemIDForElement(el) === itemID)
      // 排序手柄有可访问名称，但既不是引导也不是删除。
      .filter((el) => !el.getAttribute('aria-roledescription') && el.getAttribute('aria-pressed') == null)
      .filter((el) => Boolean(queueRemoteActionDescriptor(el, 'item.direct')?.label));
    const queueItemRootForCarrier = (elements, itemID) => {
      for (let root = elements[0].parentElement, depth = 0; root && depth < 16; root = root.parentElement, depth++) {
        if (!elements.every(el => root.contains(el))) continue;
        const triggers = queueMenuTriggers(root, itemID);
        return { root, trigger: triggers.length === 1 ? triggers[0] : null };
      }
      return null;
    };
    const queueActionFingerprint = (el, scope = '', position = -1) => {
      if (!el) return '';
      const attrs = {};
      for (const name of ['data-action', 'data-value', 'data-testid', 'name', 'type', 'role']) {
        const value = String(el.getAttribute(name) || '').trim();
        if (value) attrs[name] = value;
      }
      const handlers = queueActionHandlerSource(el)
        .split('\\n')
        .filter(Boolean)
        .map((source) => {
          let hash = 0xcbf29ce484222325n;
          for (const char of source) {
            hash = BigInt.asUintN(64, (hash ^ BigInt(char.codePointAt(0))) * 0x100000001b3n);
          }
          return hash.toString(16).padStart(16, '0');
        });
      if (Object.keys(attrs).length === 0 && handlers.length === 0) return '';
      // The relative position is scoped to one exact queue item/menu. It is
      // verified again before click and never inferred from the visible label.
      const source = JSON.stringify({ scope, position, attrs, handlers });
      let hash = 0xcbf29ce484222325n;
      for (const char of source) {
        hash = BigInt.asUintN(64, (hash ^ BigInt(char.codePointAt(0))) * 0x100000001b3n);
      }
      return hash.toString(16).padStart(16, '0');
    };
    const queueActionDescriptor = (el, scope, position = -1) => {
      const label = queueText(el) || String(el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
      const fingerprint = queueActionFingerprint(el, scope, position);
      if (!fingerprint) return null;
      return {
        id: 'queue.' + scope + '.' + fingerprint,
        label,
        available: !(el.disabled || el.getAttribute('aria-disabled') === 'true'),
      };
    };
    const queueActionHandlerSource = (el) => {
      const sources = [];
      // Portal menus can put the action owner well above the row's immediate
      // Fiber parent. The owner is still scoped by the exact queue trigger and
      // revalidated immediately before execution.
      for (let fiber = queueFiber(el), depth = 0; fiber && depth < 64; fiber = currentFiber(fiber.return), depth += 1) {
        const props = fiber.memoizedProps;
        if (!props || typeof props !== 'object') continue;
        for (const key of ['onClick', 'onSelect', 'onPress', 'onAction']) {
          if (typeof props[key] === 'function') sources.push(String(props[key]));
        }
      }
      return sources.join('\\n');
    };
    const queueDesktopOnlyAction = (source) => /(?:openSideChat|open_in_browser_bridge|openExternal|window\\.open|location\\.(?:assign|replace|href)|clipboard|showOpenDialog|showSaveDialog|dispatchHostMessage|startNewConversation|navigate|router\\.|history\\.(?:push|replace))/i.test(source);
    const queueMenuIconIdentity = (el) => {
      const paths = [...(el ? el.querySelectorAll('svg path') : [])]
        .map((path) => String(path.getAttribute('d') || '').trim())
        .filter(Boolean);
      if (paths.length !== 1 && paths.length !== 2) return '';
      // Codex does not expose an action ID or semantic handler for these rows.
      // Treat the concrete vector identity as a version-scoped capability. An
      // unknown icon is deliberately not exposed to Mobile.
      if (paths.length === 1 && paths[0].startsWith('M9.41506 2.54535C10.5566 1.516 12.2884 1.57105 13.3399 2.64105')) return 'edit_message';
      if (paths.length === 1 && paths[0].startsWith('M11.7313 4.20472C13.1489')) return 'edit_message';
      if (paths.length === 2 && paths[0].startsWith('M3.165 10c0-3.51') && paths[1].startsWith('M10 6.335A')) return 'desktop_side_chat';
      if (paths.length === 1 && paths[0].startsWith('M2.66797 11V3.33301')) return 'close_queue';
      return '';
    };
    const queueMobileMenuAction = (el) => {
      const identity = queueMenuIconIdentity(el);
      return identity === 'edit_message' || identity === 'close_queue';
    };
    const queueRemoteActionDescriptor = (el, scope, position = -1) => {
      const action = queueActionDescriptor(el, scope, position);
      const source = queueActionHandlerSource(el);
      if (!action || !source || queueDesktopOnlyAction(source)) return null;
      // Menu rows have no stable DOM/Fiber action ID. Restrict them to the
      // two vector identities proven to be remote-safe. Direct actions retain
      // their normal handler-based proof.
      if (scope === 'item.menu' && !queueMobileMenuAction(el)) return null;
      return action;
    };
    const queueDirectActionElements = (itemID) => {
      const entry = queueItemEntries().find((item) => item.id === itemID);
      if (!entry) return [];
      // The opaque action id includes its item-local position. Reuse the
      // exact candidate sequence used by queueItemEntries(); a broader DOM
      // walk can insert unrelated direct buttons and make the same action
      // appear stale between snapshot and click.
      return queueNamedDirectActions(entry.root, itemID);
    };
    const queueItemEntries = () => {
      const byID = new Map();
      const carriers = queueItemCarriers();
      for (const { elements, meta } of carriers) {
        if (!meta || !meta.id || byID.has(meta.id)) continue;
        const location = queueItemRootForCarrier(elements, meta.id);
        if (!location) continue;
        const direct = queueNamedDirectActions(location.root, meta.id)
          .map((el, index) => queueRemoteActionDescriptor(el, 'item.direct', index))
          .filter((action) => action && action.label);
        byID.set(meta.id, {
          id: meta.id,
          content: meta.content,
          actions: direct,
          has_more_actions: Boolean(location.trigger),
          root: location.root,
          trigger: location.trigger,
        });
      }
      return [...byID.values()];
    };
    const queueItemDescriptors = () => queueItemEntries()
      .map(({ id, content, actions, has_more_actions }) => ({ id, content, actions, has_more_actions }));
    const queueMenuTrigger = (itemID) => (queueItemEntries().find((item) => item.id === itemID) || {}).trigger || null;
    const queueMenuForItem = (itemID) => {
      const trigger = queueMenuTrigger(itemID);
      if (!trigger) return null;
      const menuID = String(trigger.getAttribute('aria-controls') || '').trim();
      const menus = [
        menuID ? document.getElementById(menuID) : null,
        ...[...document.querySelectorAll('[role="menu"], [role="listbox"]')]
          .filter((menu) => String(menu.getAttribute('aria-labelledby') || '').trim() === String(trigger.id || '').trim()),
      ].filter((menu, index, all) => menu && queueVisible(menu) && all.indexOf(menu) === index);
      return menus.length === 1 ? menus[0] : null;
    };
    const queueMenuActionElements = (itemID) => {
      const menu = queueMenuForItem(itemID);
      if (!menu) return [];
      const candidates = [...menu.querySelectorAll('[role="menuitem"], [role="option"], button')]
        .filter(queueVisible)
        .filter((el) => el.closest('[role="menu"], [role="listbox"]') === menu);
      // Some Codex builds use an actionable menuitem around an actionable
      // button. Keep the deepest action owner so one native row cannot become
      // two unstable opaque options.
      return candidates.filter((element) => !candidates.some((candidate) =>
        candidate !== element
        && element.contains(candidate)
        && queueActionHandlerSource(candidate)
      ));
    };
    const queueVisibleMenuRows = (itemID) => {
      const menu = queueMenuForItem(itemID);
      if (!menu) return [];
      const elements = queueMenuActionElements(itemID);
      if (!elements.length) return [];
      return elements
        .map((el, index) => {
          const action = queueRemoteActionDescriptor(el, 'item.menu', index);
          return action ? {
            optionId: action.id,
            label: action.label,
            disabled: action.available === false,
          } : null;
        })
        .filter(Boolean);
    };
    const queueMenuDiagnostics = (itemID) => {
      const menu = queueMenuForItem(itemID);
      if (!menu) return { menu_found: false, candidates: [] };
      const candidates = [...menu.querySelectorAll('[role="menuitem"], [role="option"], button')]
        .filter(queueVisible)
        .filter((el) => el.closest('[role="menu"], [role="listbox"]') === menu);
      return {
        menu_found: true,
        candidates: candidates.map((el, index) => {
          const source = queueActionHandlerSource(el);
          const action = queueRemoteActionDescriptor(el, 'item.menu', index);
          return {
            index,
            role: String(el.getAttribute('role') || '').trim(),
            tag: String(el.tagName || '').toLowerCase(),
            has_handler: Boolean(source),
            desktop_only: Boolean(source && queueDesktopOnlyAction(source)),
            nested_remote_handler: Boolean([...el.querySelectorAll('*')].some((child) => queueActionHandlerSource(child))),
            published: Boolean(action),
            disabled: Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true'),
            icon_paths: [...el.querySelectorAll('svg path')]
              .map((path) => String(path.getAttribute('d') || '').trim().slice(0, 96))
              .filter(Boolean),
          };
        }),
      };
    };
    const queueLevelActionElements = () => {
      const items = queueItemEntries();
      if (!items.length) return [];
      const footer = queueFooter();
      if (!footer) return [];
      return [...footer.querySelectorAll('button, [role="button"]')]
        .filter(queueVisible)
        .filter((el) => !queueItemIDForElement(el) && !items.some((item) => item.root.contains(el)))
        .filter((el) => {
          const text = queueText(el);
          for (let node = el.parentElement, depth = 0; node && depth < 8; node = node.parentElement, depth += 1) {
            const fiber = queueFiber(node);
            for (let current = fiber, fiberDepth = 0; current && fiberDepth < 32; current = current.return, fiberDepth += 1) {
              const props = current.memoizedProps;
              if (props && typeof props === 'object' && props.isQueueingEnabled === true && Array.isArray(props.messages) && text) return true;
            }
          }
          return false;
        });
    };
    const queueLevelActions = () => queueLevelActionElements()
      .map((el, index) => queueRemoteActionDescriptor(el, 'queue', index))
      .filter((action) => action && action.label);
  `;
}

function foregroundThreadIdExpression() {
  return `(() => {
    const normalizeThreadId = (value) => {
      const text = String(value || '').trim();
      if (!text) return '';
      if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(text)) {
        return text;
      }
      const match = text.match(/(^|:)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i);
      return match && match[2] ? match[2] : text;
    };
    // Codex retains inactive conversation trees. The marker itself is always
    // display:none, so visibility must be checked on its layout parent.
    const candidates = [...document.querySelectorAll('[data-above-composer-conversation-id]')];
    const foreground = candidates.filter((marker) => {
      const parent = marker.parentElement;
      const rect = parent && parent.getBoundingClientRect();
      return Boolean(rect && rect.width > 0 && rect.height > 0);
    });
    const threadIds = [...new Set(foreground.map((marker) =>
      normalizeThreadId(marker.getAttribute('data-above-composer-conversation-id'))).filter(Boolean))];
    return threadIds.length === 1 ? threadIds[0] : '';
  })()`;
}

// 运行状态和切回会话共用同一份草稿身份读取逻辑，避免校验标准不一致。
function anonymousDraftFingerprintSource() {
  return `
      const anonymousDraftFingerprint = () => {
        if (currentThreadId || !composer) return '';
        let fiber = null;
        for (let node = composer; node && !fiber; node = node.parentElement) {
          const fiberKey = Object.keys(node).find((key) => key.startsWith('__reactFiber$'));
          fiber = fiberKey ? node[fiberKey] : null;
        }
        if (!fiber) return '';
        ${projectDataSearchSource()}
        // macOS Desktop 26.1218 exposes the anonymous draft through the
        // new-thread owner. Its ID survives typing, unlike a DOM node.
        if (${process.platform === "darwin"}) {
          const ids = new Set();
          for (let node = fiber, i = 0; node && i < 96; node = node.return, i++) {
            const props = node.memoizedProps;
            if (!props || typeof props !== 'object') continue;
            try {
              const field = key => Object.getOwnPropertyDescriptor(props, key)?.value;
              if (typeof field('onPendingThreadCreated') !== 'function'
                || typeof field('onLocalConversationCreated') !== 'function') continue;
              const id = field('browserConversationId');
              if (typeof id !== 'string' || !/^client-new-thread:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) return '';
              ids.add(id);
            } catch { return ''; }
          }
          if (ids.size) return ids.size === 1 ? [...ids][0] : '';
        }
        const findClientThreadID = (value) => findOwnData(value, (descriptors) => {
          const id = descriptors.clientThreadId?.value;
          return typeof id === 'string' ? id.trim() : '';
        });
        for (let index = 0; fiber && index < 64; index += 1, fiber = fiber.return) {
          const found = findClientThreadID(fiber.memoizedProps) || findClientThreadID(fiber.memoizedState);
          if (found) return found;
        }
        return '';
      };
  `;
}

function foregroundScopedExpression(expression, threadID) {
  if (!threadID) return expression;
  return `(${foregroundThreadIdExpression()} === ${JSON.stringify(threadID)} ? ${expression} : null)`;
}

function visiblePermissionMenuRowsExpression() {
  return `(() => {
    const visible = (el) => {
      if (!el) return false;
      const rect = el.getBoundingClientRect();
      return Boolean(rect && rect.width > 0 && rect.height > 0);
    };
    const normalize = (value) => String(value || '')
      .normalize('NFKC')
      .replace(/\\s+/g, ' ')
      .trim()
      .toLocaleLowerCase();
    const fingerprint = (value) => {
      let hash = 0xcbf29ce484222325n;
      for (const char of normalize(value)) {
        hash = BigInt.asUintN(64, (hash ^ BigInt(char.codePointAt(0))) * 0x100000001b3n);
      }
      return hash.toString(16).padStart(16, '0');
    };
    const trigger = ${visibleDesktopElementExpression('[data-composer-navigation-target="permissions"]')};
    if (!trigger) return [];
    const isMenuRow = (el) => ['menuitem', 'menuitemradio', 'menuitemcheckbox', 'option']
      .includes(String(el && el.getAttribute('role') || '').toLowerCase());
    const isCurrent = (el) => {
      const selected = (node) => node && (
        node.getAttribute('aria-checked') === 'true' ||
        node.getAttribute('aria-selected') === 'true' ||
        node.getAttribute('aria-current') === 'true' ||
        node.getAttribute('data-state') === 'checked' ||
        node.getAttribute('data-state') === 'selected' ||
        node.getAttribute('data-checked') === 'true' ||
        node.getAttribute('data-selected') === 'true'
      );
      return selected(el) || Boolean(el && el.querySelector(
        '[aria-checked="true"], [aria-selected="true"], [aria-current="true"], ' +
        '[data-state="checked"], [data-state="selected"], [data-checked="true"], [data-selected="true"]'
      ));
    };
    const menuID = String(trigger.getAttribute('aria-controls') || '').trim();
    const menus = [
      menuID ? document.getElementById(menuID) : null,
      ...[...document.querySelectorAll('[role="menu"]')].filter((menu) =>
        String(menu.getAttribute('aria-labelledby') || '').trim() === String(trigger.id || '').trim()
      ),
    ].filter((menu, index, all) => menu && visible(menu) && all.indexOf(menu) === index);
    if (menus.length !== 1) return [];
    const rows = [];
    for (const menu of menus) {
      for (const el of [...menu.querySelectorAll('[role]')]
        .filter((el) => isMenuRow(el) && el.closest('[role="menu"]') === menu)
        .filter(visible)) {
        const text = String(el.innerText || el.textContent || el.getAttribute('aria-label') || '')
          .replace(/\\s+/g, ' ')
          .trim();
        if (!text) continue;
        const lines = String(el.innerText || el.textContent || '')
          .split(/\\r?\\n/)
          .map((line) => line.trim())
          .filter(Boolean);
        // Keep secondary native text in the public label. Codex can expose
        // two rows with the same title but a different usage qualifier; using
        // only lines[0] makes their current-value relationship ambiguous.
        const label = lines.join(' · ') || text;
        const accessibleName = String(el.getAttribute('aria-label') || text).replace(/\\s+/g, ' ').trim();
        rows.push({
          index: rows.length,
          optionId: 'codex.permission:' + fingerprint(accessibleName),
          label,
          // The closed trigger exposes the selected row's primary text while
          // the menu may add a secondary explanation. This is used only to
          // reconcile the native selected state within this one menu read.
          selectionKey: normalize(lines[0] || text),
          checked: isCurrent(el),
          disabled: el.getAttribute('aria-disabled') === 'true' || el.hasAttribute('disabled'),
        });
      }
    }
    // Codex can render the selected permission with a presentational SVG only.
    // The trigger itself has a structural label/value pair, so derive the raw
    // current value from that value slot instead of matching the full trigger
    // text (which also contains the localized control label).
    if (rows.filter((row) => row.checked).length !== 1) {
      const root = trigger.querySelector(':scope > div') || trigger;
      const valueNodes = [...root.children]
        .filter((child) => child.tagName === 'SPAN')
        .map((child) => String(child.innerText || child.textContent || '').replace(/\\s+/g, ' ').trim())
        .filter(Boolean);
      const currentValue = normalize(valueNodes[valueNodes.length - 1] || '');
      const matches = currentValue ? rows.filter((row) => row.selectionKey === currentValue) : [];
      if (matches.length === 1) matches[0].checked = true;
    }
    rows.forEach((row) => { delete row.selectionKey; });
    return rows;
  })()`;
}

// The intelligence root has no stable business IDs for model/reasoning. Its
// ARIA ownership is stable within one rendered composer, so derive opaque IDs
// from the complete root row text and always re-check them before control.
function intelligenceRootControlsExpression() {
  return `(() => {
    const normalize = (value) => String(value || '').normalize('NFKC').replace(/\\s+/g, ' ').trim().toLocaleLowerCase();
    const fingerprint = (value) => {
      let hash = 0xcbf29ce484222325n;
      for (const char of normalize(value)) {
        hash = BigInt.asUintN(64, (hash ^ BigInt(char.codePointAt(0))) * 0x100000001b3n);
      }
      return hash.toString(16).padStart(16, '0');
    };
    const visible = (el) => {
      const rect = el && el.getBoundingClientRect();
      return Boolean(rect && rect.width > 0 && rect.height > 0);
    };
    const trigger = ${intelligenceTriggerElementExpression()};
    if (!trigger) return [];
    const rootRows = (menu) => [...menu.querySelectorAll('[role]')]
      .filter((el) => el.closest('[role="menu"]') === menu)
      .filter((el) => ['menuitem', 'menuitemradio', 'menuitemcheckbox'].includes(String(el.getAttribute('role') || '').toLowerCase()))
      .filter((el) => el.getAttribute('aria-haspopup') === 'menu' && el.hasAttribute('aria-controls'));
    const menus = [...document.querySelectorAll('[role="menu"]')].filter((menu) =>
      visible(menu) && rootRows(menu).length > 0
    );
    if (menus.length !== 1) return [];
    return rootRows(menus[0])
      .filter(visible)
      .map((el) => {
        const text = String(el.getAttribute('aria-label') || el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
        const submenuID = String(el.getAttribute('aria-controls') || '').trim();
        const triggerID = String(el.id || '').trim();
        return text && submenuID && triggerID ? {
          controlId: 'codex.intelligence:' + fingerprint(text),
          text,
          submenuId: submenuID,
          triggerId: triggerID,
        } : null;
      })
      .filter(Boolean);
  })()`;
}

const FLAT_INTELLIGENCE_MODEL_CONTROL_ID = "codex.intelligence.flat-model";

// Codex 154 renders model choices as direct radio rows in the trigger-owned
// menu, instead of exposing model/reasoning submenu roots with aria-controls.
function flatIntelligenceMenuRowsExpression() {
  return `(() => {
    const trigger = ${intelligenceTriggerElementExpression()};
    if (!trigger) return [];
    const visible = (el) => {
      const rect = el && el.getBoundingClientRect();
      return Boolean(rect && rect.width > 0 && rect.height > 0);
    };
    const triggerID = String(trigger.id || '').trim();
    const controlledMenuID = String(trigger.getAttribute('aria-controls') || '').trim();
    const menus = [...document.querySelectorAll('[role="menu"]')].filter((menu) =>
      visible(menu) && ((triggerID && String(menu.getAttribute('aria-labelledby') || '').trim() === triggerID) ||
        (controlledMenuID && String(menu.id || '').trim() === controlledMenuID))
    );
    if (menus.length !== 1) return [];
    const menu = menus[0];
    const rows = [...menu.querySelectorAll('[role="menuitemradio"]')]
      .filter((el) => el.closest('[role="menu"]') === menu && visible(el));
    return rows.map((el, index) => {
      const text = String(el.innerText || el.textContent || el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
      const accessibleName = String(el.getAttribute('aria-label') || text).replace(/\\s+/g, ' ').trim();
      if (!accessibleName) return null;
      const fingerprint = (value) => {
        let hash = 0xcbf29ce484222325n;
        for (const char of String(value || '').normalize('NFKC').replace(/\\s+/g, ' ').trim().toLocaleLowerCase()) {
          hash = BigInt.asUintN(64, (hash ^ BigInt(char.codePointAt(0))) * 0x100000001b3n);
        }
        return hash.toString(16).padStart(16, '0');
      };
      const checked = el.getAttribute('aria-checked') === 'true' || el.getAttribute('aria-selected') === 'true' ||
        el.getAttribute('data-state') === 'checked' || el.getAttribute('data-checked') === 'true';
      return {
        index,
        optionId: ${JSON.stringify(FLAT_INTELLIGENCE_MODEL_CONTROL_ID)} + ':' + fingerprint(accessibleName),
        label: text,
        checked,
        disabled: el.getAttribute('aria-disabled') === 'true' || el.hasAttribute('disabled'),
      };
    }).filter(Boolean);
  })()`;
}

function flatIntelligenceModelGroup(rows) {
  if (!Array.isArray(rows) || rows.length === 0 || rows.filter((row) => row && row.checked).length !== 1) return null;
  return {
    control_id: FLAT_INTELLIGENCE_MODEL_CONTROL_ID,
    label: "Model",
    rows,
  };
}

// The desktop intelligence menu renders effort selection as a slider row
// (role=menuitem with data-reasoning-slider). Its thumb input mounts lazily,
// but the row itself owns the ArrowLeft/ArrowRight keyboard control, and a
// live region announces "<model> <level name>，第 N 项，共 M 项。" — the only
// authoritative source for the current level, the level count, and the
// localized name of the current level. Focusing the row is a prerequisite for
// the trusted arrow-key presses dispatched by applyReasoningEffortIndex.
function reasoningSliderFactsExpression() {
  return `(() => {
    const row = ${visibleDesktopElementExpression('[data-reasoning-slider="true"]')};
    if (!row) return null;
    const rect = row.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return null;
    row.focus && row.focus();
    const announcement = [...document.querySelectorAll('[role="status"]')]
      .map((el) => String(el.textContent || '').replace(/\\s+/g, ' ').trim())
      .filter(Boolean)
      .find((text) => /第\\s*\\d+\\s*项/.test(text)) || '';
    const match = announcement.match(/^(.*?)[，,]\\s*第\\s*(\\d+)\\s*项[，,]\\s*共\\s*(\\d+)\\s*项/) || null;
    const prefixParts = match ? match[1].trim().split(/\\s+/).filter(Boolean) : [];
    const trigger = ${intelligenceTriggerElementExpression()};
    let selections = [];
    let selectedIndex = -1;
    let hasNativeSelection = false;
    let fiber = row[Object.keys(row).find((key) => key.startsWith('__reactFiber$'))];
    for (let depth = 0; fiber && depth < 24; depth += 1, fiber = fiber.return) {
      const props = fiber.memoizedProps;
      if (!Array.isArray(props && props.powerSelections)) continue;
      // The native selection identity works across locales and does not
      // depend on asynchronous accessibility announcements.
      const selectedID = props.selectedPowerSelection && props.selectedPowerSelection.id;
      hasNativeSelection = selectedID != null;
      selectedIndex = selectedID == null ? -1 : props.powerSelections.findIndex((selection) => selection.id === selectedID);
      selections = props.powerSelections.map((selection) => ({
        id: String(selection.id || ''),
        model: String(selection.model || ''),
        modelLabel: String(selection.modelLabel || ''),
        reasoningEffort: String(selection.reasoningEffort || ''),
        disabled: selection.isLocked === true || props.disabled === true,
      }));
      break;
    }
    return {
      selections,
      index: hasNativeSelection ? selectedIndex : match ? Math.max(0, Number(match[2]) - 1) : -1,
      total: selections.length || (match ? Math.max(0, Number(match[3])) : 0),
      label: prefixParts.length > 1 ? prefixParts[prefixParts.length - 1] : '',
      announcement,
      effortValue: trigger ? String(trigger.getAttribute('data-selected-reasoning-effort') || '').trim() : '',
    };
  })()`;
}

const EFFORT_CONTROL_ID = "codex.intelligence.effort";

// Prefer native power selections, with live-region facts for older Desktop builds.
function reasoningEffortRowsFromFacts(facts) {
  if (!facts || typeof facts !== "object") return [];
  const total = Number(facts.total) || 0;
  const index = Number(facts.index);
  if (!total || !Number.isInteger(index) || index < 0 || index >= total) return [];
  const currentLabel = String(facts.label || "").trim();
  const selections = Array.isArray(facts.selections) && facts.selections.length === total
    && facts.selections.every((selection) => selection && selection.id && selection.reasoningEffort)
    ? facts.selections : null;
  const mixedModels = selections && new Set(selections.map((selection) => selection.model)).size > 1;
  const rows = [];
  for (let level = 0; level < total; level += 1) {
    rows.push({
      index: level,
      optionId: `${EFFORT_CONTROL_ID}:${level}`,
      label: selections
        ? (mixedModels ? `${selections[level].modelLabel || selections[level].model} · ${selections[level].reasoningEffort}` : selections[level].reasoningEffort)
        : level === index && currentLabel ? currentLabel : `档位 ${level + 1}`,
      checked: level === index,
      disabled: selections ? selections[level].disabled === true : false,
    });
  }
  return rows;
}

function intelligenceSubmenuRowsExpression(controlID) {
  return `(() => {
    const controlID = ${JSON.stringify(String(controlID || ''))};
    const normalize = (value) => String(value || '').normalize('NFKC').replace(/\\s+/g, ' ').trim().toLocaleLowerCase();
    const fingerprint = (value) => {
      let hash = 0xcbf29ce484222325n;
      for (const char of normalize(value)) {
        hash = BigInt.asUintN(64, (hash ^ BigInt(char.codePointAt(0))) * 0x100000001b3n);
      }
      return hash.toString(16).padStart(16, '0');
    };
    const visible = (el) => {
      const rect = el && el.getBoundingClientRect();
      return Boolean(rect && rect.width > 0 && rect.height > 0);
    };
    const isMenuRow = (el) => ['menuitem', 'menuitemradio', 'menuitemcheckbox', 'option']
      .includes(String(el && el.getAttribute('role') || '').toLowerCase());
    const isCurrent = (el) => {
      const selected = (node) => node && (
        node.getAttribute('aria-checked') === 'true' ||
        node.getAttribute('aria-selected') === 'true' ||
        node.getAttribute('aria-current') === 'true' ||
        node.getAttribute('data-state') === 'checked' ||
        node.getAttribute('data-state') === 'selected' ||
        node.getAttribute('data-checked') === 'true' ||
        node.getAttribute('data-selected') === 'true'
      );
      return selected(el) || Boolean(el && el.querySelector(
        '[aria-checked="true"], [aria-selected="true"], [aria-current="true"], ' +
        '[data-state="checked"], [data-state="selected"], [data-checked="true"], [data-selected="true"]'
      ));
    };
    const trigger = ${intelligenceTriggerElementExpression()};
    if (!trigger) return [];
    const rootRows = (menu) => [...menu.querySelectorAll('[role]')]
      .filter((el) => el.closest('[role="menu"]') === menu)
      .filter((el) => ['menuitem', 'menuitemradio', 'menuitemcheckbox'].includes(String(el.getAttribute('role') || '').toLowerCase()))
      .filter((el) => el.getAttribute('aria-haspopup') === 'menu' && el.hasAttribute('aria-controls'));
    const roots = [...document.querySelectorAll('[role="menu"]')].filter((menu) =>
      visible(menu) && rootRows(menu).length > 0
    );
    if (roots.length !== 1) return [];
    const controls = rootRows(roots[0])
      .filter(visible)
      .map((el) => ({
        el,
        controlId: 'codex.intelligence:' + fingerprint(String(el.getAttribute('aria-label') || el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim()),
      }))
      .filter((item) => item.controlId === controlID);
    if (controls.length !== 1) return [];
    const control = controls[0].el;
    // The advanced menu root has a structural label/value pair. The value is
    // raw Desktop text (not a localized Prism mapping) and identifies the
    // selected submenu row when Codex renders only a decorative SVG check.
    const rootContent = control.querySelector(':scope > div');
    const rootSpans = rootContent ? [...rootContent.children]
      .filter((child) => child.tagName === 'SPAN') : [];
    const currentValue = rootSpans.length >= 2
      ? String(rootSpans[rootSpans.length - 1].innerText || rootSpans[rootSpans.length - 1].textContent || '').replace(/\\s+/g, ' ').trim()
      : '';
    const submenuID = String(control.getAttribute('aria-controls') || '').trim();
    const menus = [
      submenuID ? document.getElementById(submenuID) : null,
      ...[...document.querySelectorAll('[role="menu"]')].filter((menu) =>
        String(menu.getAttribute('aria-labelledby') || '').trim() === String(control.id || '').trim()
      ),
    ].filter((menu, index, all) => menu && visible(menu) && all.indexOf(menu) === index);
    if (menus.length !== 1) return [];
    const rows = [...menus[0].querySelectorAll('[role]')]
      .filter((el) => isMenuRow(el) && el.closest('[role="menu"]') === menus[0])
      .filter(visible)
      .map((el, index) => {
        const text = String(el.innerText || el.textContent || el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
        if (!text) return null;
        const lines = String(el.innerText || el.textContent || '').split(/\\r?\\n/).map((line) => line.trim()).filter(Boolean);
        // Codex can render same-titled reasoning entries with a second-line
        // usage note. Keep the native full text so current selection remains
        // unambiguous without a locale-specific mapping.
        const label = lines.join(' · ') || text;
        const accessibleName = String(el.getAttribute('aria-label') || text).replace(/\\s+/g, ' ').trim();
        return {
          index,
          optionId: controlID + ':' + fingerprint(accessibleName),
          label,
          checked: isCurrent(el),
          disabled: el.getAttribute('aria-disabled') === 'true' || el.hasAttribute('disabled'),
        };
      })
      .filter(Boolean);
    if (rows.filter((row) => row.checked).length !== 1) {
      const normalizedCurrent = normalize(currentValue);
      const matches = normalizedCurrent ? rows.filter((row) => normalize(row.label) === normalizedCurrent) : [];
      if (matches.length === 1) matches[0].checked = true;
    }
    return rows;
  })()`;
}

// The closed composer is the only surface a watcher may read. Codex renders a
// stable intelligence trigger with one combined value, but no independently
// addressable model/reasoning roots. Publish it as one control and require an
// explicit menu session to discover the real nested groups. Permission exposes
// its stable navigation target as the raw display label because Codex renders
// only the current value in the button.
function closedComposerControlsExpression() {
  return `(() => {
    const visible = (el) => {
      const rect = el && el.getBoundingClientRect();
      return Boolean(rect && rect.width > 0 && rect.height > 0);
    };
    const textOf = (el) => String(el && (el.innerText || el.textContent) || '').replace(/\\s+/g, ' ').trim();
    // The desktop ModelPicker stacks every reasoning-effort layer inside the
    // closed trigger (aria-hidden spans cross-faded via opacity), so innerText
    // concatenates all options. The accessible value is what survives without
    // the aria-hidden nodes: the model name leaf plus the sr-only current
    // effort label, e.g. "GPT-6 Sol 中".
    const stackedPickerPartsOf = (el) => {
      if (!el || (!el.querySelector('[data-reasoning-effort]') && !el.hasAttribute('data-selected-reasoning-effort'))) return [];
      const clone = el.cloneNode(true);
      clone.querySelectorAll('[aria-hidden="true"]').forEach((node) => node.remove());
      return [...clone.querySelectorAll('span')]
        .filter((node) => node.children.length === 0)
        .map((node) => textOf(node))
        .filter(Boolean);
    };
    const valueOf = (el) => {
      if (!el) return '';
      const stacked = stackedPickerPartsOf(el);
      if (stacked.length) return stacked.join(' ');
      const root = el.querySelector(':scope > div') || el;
      const values = [...root.children]
        .filter((child) => child.tagName === 'SPAN')
        .map((child) => textOf(child))
        .filter(Boolean);
      return values[values.length - 1] || textOf(el);
    };
    // The last stacked leaf is the sr-only current effort name (e.g. "中"),
    // which is also the value published by the dedicated effort control.
    const effortNameOf = (el) => {
      const parts = stackedPickerPartsOf(el);
      return parts.length > 1 ? parts[parts.length - 1] : '';
    };
    const permission = ${visibleDesktopElementExpression('[data-composer-navigation-target="permissions"]')};
    const intelligence = ${intelligenceTriggerElementExpression()};
    return {
      permission: permission && visible(permission) ? {
        controlId: 'codex.permission', currentValue: valueOf(permission),
        displayLabel: String(permission.getAttribute('data-composer-navigation-target') || '').trim(),
      } : null,
      intelligence: intelligence && visible(intelligence) ? {
        controlId: 'codex.intelligence', currentValue: valueOf(intelligence),
        effort: effortNameOf(intelligence),
        effortValue: String(intelligence.getAttribute('data-selected-reasoning-effort') || '').trim(),
      } : null,
    };
  })()`;
}

function sameComposerMenuRows(actual, expected) {
  if (!Array.isArray(expected) || expected.length === 0) return true;
  if (!Array.isArray(actual) || actual.length !== expected.length) return false;
  return actual.every((row, index) => {
    const saved = expected[index] || {};
    return String(row && row.optionId || '') === String(saved.optionId || saved.option_id || '') &&
      String(row && row.label || '') === String(saved.label || '') &&
      Boolean(row && row.disabled) === Boolean(saved.disabled);
  });
}

function sameConversationHeaderMenuRows(actual, expected) {
  if (!Array.isArray(expected) || expected.length === 0) return true;
  if (!Array.isArray(actual) || actual.length !== expected.length) return false;
  return actual.every((row, index) => {
    const saved = expected[index] || {};
    return String(row && row.optionId || '') === String(saved.optionId || saved.option_id || '') &&
      Boolean(row && row.disabled) === Boolean(saved.disabled);
  });
}

function conversationHeaderEntryOptionID(handlerSource, stableTarget = {}) {
  const payload = JSON.stringify([String(handlerSource || ''), stableTarget && typeof stableTarget === 'object' ? stableTarget : {}]);
  let hash = 0xcbf29ce484222325n;
  for (const char of payload) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(char.codePointAt(0))) * 0x100000001b3n);
  }
  return `conversation.header:${hash.toString(16).padStart(16, '0')}`;
}

function sameQueueMenuRows(actual, expected) {
  if (!Array.isArray(expected) || expected.length === 0) return true;
  if (!Array.isArray(actual) || actual.length !== expected.length) return false;
  return actual.every((row, index) => {
    const saved = expected[index] || {};
    return String(row && (row.optionId || row.option_id) || '') === String(saved.optionId || saved.option_id || '') &&
      String(row && row.label || '') === String(saved.label || '') &&
      Boolean(row && row.disabled) === Boolean(saved.disabled);
  });
}

// Header menus have no product IDs. The watcher only proves that the current
// Header has candidate triggers; an explicit user describe opens candidates
// one at a time and retains the only one with remote-safe rows. This avoids a
// repeated background menu probe and never derives the owner from its text.
function conversationHeaderMenuHelpersSource() {
  return `
    const prismHeaderVisible = (el) => {
      const rect = el && el.getBoundingClientRect();
      return Boolean(rect && rect.width > 0 && rect.height > 0);
    };
    const prismHeaderText = (el) => String(el && (el.innerText || el.textContent || el.getAttribute('aria-label')) || '').replace(/\\s+/g, ' ').trim();
    const prismHeaderFiber = (el) => {
      const key = Object.keys(el || {}).find((name) => name.startsWith('__reactFiber$'));
      return key ? el[key] : null;
    };
    const prismHeaderStableTarget = (el) => {
      let reactKey = '';
      for (let fiber = prismHeaderFiber(el), depth = 0; fiber && depth < 32; fiber = fiber.return, depth += 1) {
        if (fiber.key !== null && fiber.key !== undefined && String(fiber.key).trim()) {
          reactKey = String(fiber.key).trim();
          break;
        }
      }
      return {
        id: String(el.id || ''),
        testID: String(el.getAttribute('data-testid') || ''),
        action: String(el.getAttribute('data-action') || ''),
        href: String(el.getAttribute('href') || ''),
        ariaKeyshortcuts: String(el.getAttribute('aria-keyshortcuts') || ''),
        reactKey,
      };
    };
    const prismHeaderRemoteSafe = (target) => new Set([
      'rename-thread', 'pin-thread', 'unpin-thread', 'archive-thread', 'unarchive-thread', 'delete-thread',
    ]).has(String(target && target.reactKey || ''));
    const prismHeaderHandlerSource = (el) => {
      const sources = [];
      for (let fiber = prismHeaderFiber(el), depth = 0; fiber && depth < 24; fiber = fiber.return, depth += 1) {
        const props = fiber.memoizedProps || {};
        for (const handler of [props.onSelect]) {
          if (typeof handler === 'function') sources.push(String(handler).replace(/\\s+/g, ' '));
        }
      }
      const unique = [...new Set(sources.filter(Boolean))];
      return unique.length === 1 ? unique[0] : '';
    };
    const prismHeaderFingerprint = (value) => {
      let hash = 0xcbf29ce484222325n;
      for (const char of String(value || '')) hash = BigInt.asUintN(64, (hash ^ BigInt(char.codePointAt(0))) * 0x100000001b3n);
      return hash.toString(16).padStart(16, '0');
    };
    const prismHeaderEntryOptionID = ${conversationHeaderEntryOptionID.toString()};
    const prismHeaderDesktopOnly = (source) => /(?:openSideChat|open-in-new-window|thread-overflow|clipboard|open_in_browser_bridge|openExternal|window\\.open|location\\.(?:assign|replace|href)|showOpenDialog|showSaveDialog|dispatchHostMessage|startNewConversation|navigate|router\\.|history\\.(?:push|replace)|appPath|openMode:\\s*['\\x60]workspace)/i.test(source || '');
    const prismHeaderSurface = () => {
      const surfaces = [...document.querySelectorAll('[data-testid="app-shell-header-context-menu-surface"]')].filter(prismHeaderVisible);
      return surfaces.length === 1 ? surfaces[0] : null;
    };
    const prismHeaderTriggers = () => {
      const surface = prismHeaderSurface();
      if (!surface) return [];
      return [...surface.querySelectorAll('button[aria-haspopup="menu"]')]
        .filter(prismHeaderVisible)
        .filter((trigger) => Boolean(String(trigger.id || '').trim()))
        .filter((trigger) => !trigger.disabled && trigger.getAttribute('aria-disabled') !== 'true');
    };
    const prismHeaderTrigger = (triggerID) => {
      const targetID = String(triggerID || '').trim();
      const matches = prismHeaderTriggers().filter((trigger) => String(trigger.id || '') === targetID);
      return matches.length === 1 ? matches[0] : null;
    };
    const prismHeaderMenu = (triggerID) => {
      const trigger = prismHeaderTrigger(triggerID);
      if (!trigger || !trigger.id) return null;
      const menus = [...document.querySelectorAll('[role="menu"]')]
        .filter(prismHeaderVisible)
        .filter((menu) => String(menu.getAttribute('aria-labelledby') || '') === String(trigger.id));
      return menus.length === 1 ? menus[0] : null;
    };
    const prismHeaderRows = (triggerID) => {
      const menu = prismHeaderMenu(triggerID);
      if (!menu) return [];
      return [...menu.querySelectorAll('[role="menuitem"]')]
        .filter(prismHeaderVisible)
        .filter((el) => !el.hasAttribute('aria-haspopup'))
        .map((el) => {
          const source = prismHeaderHandlerSource(el);
          const label = prismHeaderText(el);
          const stableTarget = prismHeaderStableTarget(el);
          if (!source || !label || prismHeaderDesktopOnly(source) || !prismHeaderRemoteSafe(stableTarget)) return null;
          return {
            optionId: prismHeaderEntryOptionID(source, stableTarget),
            label,
            disabled: el.getAttribute('aria-disabled') === 'true' || el.hasAttribute('disabled'),
          };
        })
        .filter(Boolean);
    };
  `;
}

function conversationHeaderMenuRowsExpression(triggerID = '') {
  return `(() => {
    ${conversationHeaderMenuHelpersSource()}
    return prismHeaderRows(${JSON.stringify(String(triggerID || ''))});
  })()`;
}

function conversationHeaderMenuCandidateIDsExpression() {
  return `(() => {
    ${conversationHeaderMenuHelpersSource()}
    return prismHeaderTriggers().map((trigger) => String(trigger.id || '')).filter(Boolean);
  })()`;
}

function conversationHeaderMenuVisibleExpression(triggerID = '') {
  return `(() => {
    ${conversationHeaderMenuHelpersSource()}
    return Boolean(prismHeaderMenu(${JSON.stringify(String(triggerID || ''))}));
  })()`;
}

function conversationHeaderMenuAvailableExpression() {
  return `(() => {
    ${conversationHeaderMenuHelpersSource()}
    return prismHeaderTriggers().length > 0;
  })()`;
}

function macProfileDir() {
  return path.join(os.homedir(), "Library", "Application Support", "Codex");
}

function windowsProfileDir(env = process.env, exists = fs.existsSync, appPath = "") {
  const appData = firstNonEmpty(env.APPDATA, env.LOCALAPPDATA);
  const root = appData ? path.join(appData, "Codex") : path.join(os.homedir(), "AppData", "Roaming", "Codex");
  // 优先绑定明确选中的安装，不因旧目录改选，也避免重复查询 Store 包。
  let selected = appPath || env.PRISM_CODEX_APP_PATH;
  if (!selected && process.platform === "win32") {
    const detected = defaultAppPath();
    if (detected && exists(detected)) selected = detected;
  }
  if (selected) return /[\\/]WindowsApps[\\/]/i.test(selected) ? path.join(root, "web", "Codex") : root;
  const storeProfile = path.join(root, "web", "Codex");
  return exists(storeProfile) ? storeProfile : root;
}

function linuxProfileDir() {
  const xdg = firstNonEmpty(process.env.XDG_CONFIG_HOME);
  return xdg ? path.join(xdg, "Codex") : path.join(os.homedir(), ".config", "Codex");
}

function defaultProfileDir() {
  if (process.platform === "darwin") return macProfileDir();
  if (process.platform === "win32") return windowsProfileDir();
  return linuxProfileDir();
}

function windowsCodexAppPath(env = process.env, exists = fs.existsSync, execute = execFileSync) {
  const candidates = [
    env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, "Programs", "Codex", "Codex.exe") : "",
    env.ProgramFiles ? path.join(env.ProgramFiles, "Codex", "Codex.exe") : "",
  ].filter(Boolean);
  const classic = candidates.find((candidate) => exists(candidate)) || "";
  if (classic) return classic;
  try {
    const storeApp = String(execute("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "$pkg=Get-AppxPackage -Name OpenAI.Codex -ErrorAction SilentlyContinue; if($pkg){Join-Path $pkg.InstallLocation 'app\\ChatGPT.exe'}"], { encoding: "utf8", timeout: 5000, windowsHide: true }) || "").trim();
    if (storeApp) return storeApp;
  } catch {}
  return candidates[0] || "";
}

function defaultAppPath() {
  if (process.platform === "darwin") {
    const standalone = "/Applications/Codex.app/Contents/MacOS/Codex";
    const chatgpt = "/Applications/ChatGPT.app/Contents/MacOS/ChatGPT";
    return fs.existsSync(standalone) ? standalone : chatgpt;
  }
  if (process.platform === "win32") {
    return windowsCodexAppPath();
  }
  return "codex";
}

function codexAppPath() {
  return String(process.env.PRISM_CODEX_APP_PATH || "").trim() || defaultAppPath();
}

function macAppBundlePath(appPath = "") {
  const normalized = firstNonEmpty(appPath);
  if (!normalized) return "";
  if (normalized.endsWith(".app")) {
    return normalized;
  }
  const marker = ".app/";
  const index = normalized.indexOf(marker);
  if (index >= 0) {
    return normalized.slice(0, index + marker.length - 1);
  }
  return "";
}

function defaultDevtoolsFile() {
  return path.join(defaultProfileDir(), "DevToolsActivePort");
}

function isCodexMainPageTarget(target) {
  if (!target || target.type !== "page" || !target.webSocketDebuggerUrl) return false;
  // Codex exposes auxiliary pages such as avatar-overlay under index.html with
  // initialRoute query parameters. Only the exact workspace owns sidebar,
  // composer, and foreground-thread state.
  return String(target.url || "").trim() === "app://-/index.html";
}

// Read-only binding for the host companion. Its native workspace contains many threads.
async function bindCodexWindow(target, options = {}) {
  const origin = loopbackOrigin(target?.cdp_origin);
  if (!origin || !target.shared_window || !/^[a-z0-9_-]{1,128}$/iu.test(target.target_id)) throw new Error("Invalid shared workspace");
  const deadline = performance.now() + 2500;
  const page = new CdpPageClient({ commandTimeoutMs: 2500 });
  try {
    return await managed.bounded({deadline}, async signal => {
      const source = sharedSource(options);
      let socket;
      if (source) {
        const current = await discoverHost(source, {deadline, signal}, true);
        if (target.host_pid !== current.pid || target.host_start !== current.start ||
            origin !== current.origin || target.target_id !== current.target.id) throw managed.failure("host_changed");
        socket = current.target.webSocketDebuggerUrl;
      } else {
        const response = await fetch(origin + "/json/list", { redirect: "error", signal });
        const matches = response.ok && (await response.json()).filter(item => isCodexMainPageTarget(item) &&
          item.id === target.target_id && item.webSocketDebuggerUrl === origin.replace("http:", "ws:") + "/devtools/page/" + target.target_id);
        if (matches?.length !== 1) throw new Error("Shared Codex workspace unavailable");
        socket = matches[0].webSocketDebuggerUrl;
      }
      signal.throwIfAborted();
      await page.connectToPage(socket, []);
      signal.throwIfAborted();
      if (!await page.evaluate(foregroundThreadIdExpression(), { awaitPromise: false })) throw new Error("Select a native Codex thread before binding");
      return { ok: true, action: "desktop.bind", thread_id: "codex-workspace" };
    });
  } finally {
    await page.close();
  }
}

// A pinned endpoint or an explicit separate profile owns target selection.
// Stale shared records must neither redirect it nor enable an OS deep link.
function legacyLease(targetID = "") {
  return managed.sharedDirectory() ? {shared_window: true, target_id: targetID} : readSharedWindowLease();
}

function selectCodexMainPageTarget(targets, { hostLease = null, preferredID = "" } = {}) {
  const candidates = (Array.isArray(targets) ? targets : []).filter((target) =>
    isCodexMainPageTarget(target) && (!hostLease || hostLease.shared_window || target.id !== hostLease.target_id),
  );
  const sharedID = hostLease?.shared_window ? hostLease.target_id : "";
  return (sharedID && candidates.find((target) => target.id === sharedID)) ||
    (preferredID && candidates.find((target) => target.id === preferredID)) ||
    (candidates.length === 1 ? candidates[0] : null);
}

async function withinDeadline(operation, deadline, label, onTimeout = () => {}) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error(`${label}超时。`);
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(operation),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          onTimeout();
          reject(new Error(`${label}超时。`));
        }, remaining);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function fetchCdpJSON(url, deadline) {
  const abort = new AbortController();
  return withinDeadline(async () => {
    const response = await fetch(url, { cache: "no-store", signal: abort.signal });
    if (!response.ok) {
      await response.body?.cancel?.();
      throw new Error(`CDP 服务返回 HTTP ${response.status}。`);
    }
    return response.json();
  }, deadline, "CDP 请求或正文读取", () => abort.abort());
}

function devtoolsListURLsFromFile(file) {
  const port = fs.readFileSync(file, "utf8").trim().split(/\r?\n/)[0];
  const ipv4 = loopbackListURL("127.0.0.1", port);
  if (!ipv4) throw new Error("CDP 端口文件格式无效，端口必须为 1–65535 的整数。");
  return [ipv4, loopbackListURL("::1", port)];
}

// Capability probing must not launch Codex, wait for a composer, or contend
// with the long-lived watcher connection. It only proves the native CDP main
// page is reachable; foreground watcher reads prove workspace readiness.
// Electron can expose DevToolsActivePort before its workspace target is listed,
// so a single miss during Hub startup must not downgrade the registered remote
// capability for the entire Hub lifetime.
async function probeCodexMainPage(options = {}) {
  return (await diagnoseCodexMainPage(options)).page;
}

async function diagnoseCodexMainPage(options = {}) {
  const source = sharedSource(options);
  if (source) {
    try {
      await discoverHost(source, options);
      return { page: true, reachable: true };
    } catch (error) {
      const reason = /^(?:host|workspace)_/.test(error.code) ? error.code : "host_unverified";
      return { page: false, reachable: reason === "workspace_ambiguous", reason };
    }
  }
  const controller = new CodexDesktopController(options);
  const overrideUrl = firstNonEmpty(process.env.PRISM_CODEX_CDP_URL, options.cdpUrl);
  const overridePort = firstNonEmpty(process.env.PRISM_CODEX_CDP_PORT, options.cdpPort ? String(options.cdpPort) : "");
  let listURLs = [];
  if (overrideUrl) {
    listURLs = [overrideUrl.endsWith("/json/list") ? overrideUrl : `${overrideUrl.replace(/\/$/, "")}/json/list`];
  } else if (overridePort) {
    listURLs = [loopbackListURL("127.0.0.1", overridePort), loopbackListURL("::1", overridePort)].filter(Boolean);
    if (!listURLs.length) options.onDiagnostic?.("PRISM_CODEX_CDP_PORT 必须为 1–65535 的整数。");
  } else {
    const userDataDir = firstNonEmpty(options.userDataDir, process.env.PRISM_CODEX_USER_DATA_DIR) || defaultProfileDir();
    const devtoolsFile = firstNonEmpty(
      process.env.PRISM_CODEX_DEVTOOLS_FILE,
      options.devtoolsFile,
      path.join(userDataDir, "DevToolsActivePort"),
    );
    if (devtoolsFile && fs.existsSync(devtoolsFile)) {
      try {
        listURLs.push(...devtoolsListURLsFromFile(devtoolsFile));
      } catch {
        // Newer Codex builds can omit the port file. Fall through to the
        // managed main process's loopback listener.
      }
    }
    try {
      const discovered = await controller.discoverCdpURLs(userDataDir);
      // Windows 必须把端口与目标 PID 绑定，旧文件不能指向其他实例。
      if (process.platform === "win32") listURLs = listURLs.filter((url) => discovered.includes(url));
      listURLs.push(...discovered);
    } catch (error) {
      options.onDiagnostic?.(`Codex 连接发现失败：${error.message}`);
      if (process.platform === "win32") return { page: false, reachable: false };
    }
  }
  listURLs = [...new Set(listURLs)];
  let reachable = false;
  if (!listURLs.length) return { page: false, reachable };
  const attempts = Math.max(1, Math.min(3, Number(options.attempts) || 3));
  const retryDelayMs = Math.max(0, Math.min(1_000, Number(options.retryDelayMs) || 300));
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    for (const listURL of listURLs) {
      try {
        const deadline = Date.now() + 2000;
        const targets = await fetchCdpJSON(listURL, deadline);
        if (selectCodexMainPageTarget(targets, { hostLease: legacyLease() })) return { page: true, reachable: true };
        if (reachable || !Array.isArray(targets)) continue;
        // 空列表也可能来自普通 HTTP 服务，检查 CDP 版本响应再确认可达。
        const protocol = await fetchCdpJSON(new URL("version", listURL).href, deadline);
        reachable = typeof protocol?.Browser === "string" &&
          /^\d+\.\d+$/.test(protocol["Protocol-Version"] || "") &&
          /^wss?:\/\//i.test(protocol.webSocketDebuggerUrl || "");
      } catch {
        // The next bounded attempt handles the normal DevToolsActivePort → page
        // target publication race. A final failure remains fail-closed.
      }
    }
    if (attempt + 1 < attempts && retryDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
  }
  return { page: false, reachable };
}

function singletonArtifacts(userDataDir = "") {
  const root = firstNonEmpty(userDataDir);
  if (!root) return [];
  return [
    "DevToolsActivePort",
    "SingletonCookie",
    "SingletonLock",
    "SingletonSocket",
    "RunningChromeVersion",
  ].map((name) => path.join(root, name));
}

async function commandOutput(command, args = [], opts = {}) {
  try {
    const result = await execFileAsync(command, args, {
      timeout: opts.timeout || 4000,
      maxBuffer: opts.maxBuffer || 1024 * 1024,
      windowsHide: true,
    });
    return firstNonEmpty(result.stdout);
  } catch (error) {
    if (opts.strict) {
      throw new Error(`系统查询失败：${command}（${error.code || (error.killed ? "超时" : "执行失败")}）。请检查进程访问权限和系统命令可用性。`);
    }
    return "";
  }
}

async function listCodexProcesses(options = {}) {
  const platform = options.platform || process.platform;
  const execute = options.execute || commandOutput;
  if (platform === "darwin" || platform === "linux") {
    // 直接读取快照，避免把包含 Codex 字样的查询 shell 自身识别成应用。
    const output = await execute("/bin/ps", ["ax", "-o", "pid=,command="], {
      timeout: options.timeoutMs || 5000,
      maxBuffer: 2 * 1024 * 1024,
      strict: true,
    });
    return String(output || "")
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const match = line.match(/^(\d+)\s+(.*)$/);
        return match ? { pid: Number(match[1]), command: match[2] } : null;
      })
      .filter((proc) => {
        if (!proc || /(?:^|\s)--type(?:=|\s)/.test(proc.command)) return false;
        if (proc.command.includes("ps ax -o pid=,command=") || /^rg\s/i.test(proc.command)) return false;
        return /(?:^|\/)Contents\/MacOS\/(?:Codex|ChatGPT)(?:$|\s+--)/i.test(proc.command) ||
          /^(?:\S*\/)?(?:Codex|ChatGPT)(?:$|\s+--)/i.test(proc.command);
      });
  }
  if (platform === "win32") {
    // Microsoft Store 版本的 Codex 主进程名称通常是 ChatGPT.exe，不能只查 Codex.exe。
    const processFilter = "Name='Codex.exe' OR Name='ChatGPT.exe'";
    const errors = [];
    // 不依赖 Win11 可选的 WMIC；CIM 不可用时使用 Windows PowerShell 的 WMI。
    for (const query of ["Get-CimInstance", "Get-WmiObject"]) {
      try {
        const script = `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new(); $ErrorActionPreference='Stop'; $rows=@(${query} Win32_Process -Filter \"${processFilter}\" -ErrorAction Stop | Select-Object ProcessId,Name,CommandLine,ExecutablePath); ConvertTo-Json -InputObject $rows -Compress`;
        const output = await execute("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
          timeout: options.timeoutMs || 5000, maxBuffer: 2 * 1024 * 1024, strict: true,
        });
        const parsed = JSON.parse(String(output).trim().replace(/^\uFEFF/, ""));
        if (parsed === null || typeof parsed !== "object") throw new Error("Windows 进程快照无效");
        const rows = (Array.isArray(parsed) ? parsed : [parsed]).map((row) => ({
          pid: Number(row.ProcessId), name: firstNonEmpty(row.Name),
          command: firstNonEmpty(row.CommandLine), executable: firstNonEmpty(row.ExecutablePath),
        })).filter((row) => Number.isInteger(row.pid) && row.pid > 0);
        if (rows.some((row) => !row.command)) throw new Error("Windows 进程命令行不可读，请让 Hub 与 Codex 使用同一用户和权限级别运行");
        return rows;
      } catch (error) {
        errors.push(error.message);
      }
    }
    throw new Error(`无法确认 Windows Codex 进程，不能按“未运行”处理：${errors.join("；")}`);
  }
  return [];
}

// Chromium 只在显式启动参数中记录 --user-data-dir，并且同时支持
// --flag=value 与 --flag value。路径可能包含空格，所以值一直取到下一个
// -- 开关或行尾，不能按第一个空格截断。
function processUserDataDir(command = "") {
  const text = String(command || "");
  const quotedFlag = text.match(/(?:^|\s)"--user-data-dir=([^"]*)"(?=\s|$)/);
  if (quotedFlag) return quotedFlag[1];
  const match = text.match(/(?:^|\s)--user-data-dir(?:=|\s+)(?:"([^"]*)"|'([^']*)'|(.+?))(?=\s+--|\s*$)/);
  return firstNonEmpty(match && match[1], match && match[2], match && match[3]);
}

function normalizedProfilePath(value, platform = process.platform) {
  let text = String(value || "").trim();
  if (platform !== "win32") return path.resolve(text);
  text = text.replace(/\//g, "\\");
  if (/^\\\\\?\\UNC\\/i.test(text)) text = "\\\\" + text.slice(8);
  else if (text.startsWith("\\\\?\\")) text = text.slice(4);
  return path.win32.resolve(text).replace(/\\+$/, "").toLowerCase();
}

function windowsProcessExecutable(proc) {
  if (proc?.executable) return proc.executable;
  const match = String(proc?.command || "").match(/^\s*(?:"([^"]+\.exe)"|(.+?\.exe))(?=\s|$)/i);
  return firstNonEmpty(match?.[1], match?.[2]);
}

function windowsCodexProcess(proc, env = process.env) {
  const executable = windowsProcessExecutable(proc);
  if (!executable) return false;
  if (path.win32.basename(executable).toLowerCase() === "codex.exe") return true;
  if (path.win32.basename(executable).toLowerCase() !== "chatgpt.exe") return false;
  // Store Codex 与普通 ChatGPT 共用进程名，必须验证包身份或明确的应用配置。
  return /[\\/]WindowsApps[\\/]OpenAI\.Codex(?:_|[\\/])/i.test(executable) ||
    Boolean(env.PRISM_CODEX_APP_PATH && normalizedProfilePath(executable, "win32") === normalizedProfilePath(env.PRISM_CODEX_APP_PATH, "win32"));
}

function processMatchesUserDataDir(proc, userDataDir = "", defaultDir = defaultProfileDir(), options = {}) {
  const platform = options.platform || process.platform;
  const env = options.env || process.env;
  if (platform === "win32" && !windowsCodexProcess(proc, env)) return false;
  const normalized = firstNonEmpty(userDataDir);
  if (!normalized) {
    return true;
  }
  const explicit = processUserDataDir(proc && proc.command);
  if (explicit) {
    return normalizedProfilePath(explicit, platform) === normalizedProfilePath(normalized, platform);
  }
  if (platform === "win32") {
    const ownDefault = windowsProfileDir(env, () => false, windowsProcessExecutable(proc));
    return normalizedProfilePath(normalized, platform) === normalizedProfilePath(ownDefault, platform);
  }
  // 没有 --user-data-dir 的 Codex/ChatGPT 主进程使用平台默认 profile；
  // 普通启动（不经过 Prism 托管）就属于这种情况。
  return path.resolve(normalized) === path.resolve(firstNonEmpty(defaultDir));
}

function loopbackListeningPorts(lsofOutput = "") {
  const ports = new Set();
  for (const line of String(lsofOutput || "").split("\n")) {
    const match = line.match(/\bTCP\s+(?:127\.0\.0\.1|\[::1\]|localhost):(\d+)\s+\(LISTEN\)/i);
    if (match && match[1]) ports.add(match[1]);
  }
  return [...ports];
}

function windowsListeningPortsFromJSON(output = "") {
  const text = String(output || "").trim();
  if (!text || text === "null") return [];
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  const values = Array.isArray(parsed) ? parsed : [parsed];
  return [...new Set(values
    .map((value) => Number(value))
    .filter((value) => Number.isInteger(value) && value >= 1 && value <= 65535)
    .map((value) => String(value)))];
}

function loopbackListURL(address, port) {
  const value = String(port ?? "");
  if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 65535) return "";
  const host = address === "::1" ? "[::1]" : ["127.0.0.1", "::ffff:127.0.0.1"].includes(address) ? "127.0.0.1" : "";
  return host ? `http://${host}:${Number(value)}/json/list` : "";
}

function windowsListeningURLsFromJSON(output = "") {
  const parsed = JSON.parse(String(output || "[]").trim().replace(/^\uFEFF/, ""));
  const rows = Array.isArray(parsed) ? parsed : parsed ? [parsed] : [];
  return [...new Set(rows.map((row) => loopbackListURL(row.LocalAddress, row.LocalPort)).filter(Boolean))];
}

function netstatListeningURLs(output, pid) {
  const urls = [];
  for (const line of String(output || "").split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length !== 5 || parts[0].toUpperCase() !== "TCP" || Number(parts[4]) !== Number(pid) || !/:0$/.test(parts[2])) continue;
    const match = parts[1].match(/^(?:\[([^\]]+)\]|([^:]+)):(\d+)$/);
    if (match) urls.push(loopbackListURL(match[1] || match[2], match[3]));
  }
  return [...new Set(urls.filter(Boolean))];
}

function managedCdpProcessCandidates(processes, userDataDir = "", defaultDir = defaultProfileDir(), options = {}) {
  return (Array.isArray(processes) ? processes : []).filter((proc) => {
    const command = String(proc && proc.command || "");
    // Chromium 的 renderer/GPU/utility 子进程会继承 --user-data-dir 和
    // --remote-debugging-port；只有不带 --type= 的浏览器主进程拥有 CDP。
    if (/(?:^|\s)--type(?:=|\s)/.test(command)) return false;
    return processMatchesUserDataDir(proc, userDataDir, defaultDir, options) &&
      /--remote-debugging-port(?:=|\s)/.test(command);
  });
}

function uniqueManagedCdpProcess(processes, userDataDir = "", defaultDir = defaultProfileDir(), options = {}) {
  const candidates = managedCdpProcessCandidates(processes, userDataDir, defaultDir, options);
  // 只有唯一确认 profile 归属的主进程才可作为发现来源；多个候选说明无法
  // 判断哪个实例拥有目标 profile，不能猜测端口。
  return candidates.length === 1 ? candidates[0] : null;
}

async function managedCdpListURLs(userDataDir = "", options = {}) {
  const processes = await (options.listProcesses || listCodexProcesses)(options);
  if ((options.platform || process.platform) === "win32" && processes.some((proc) => !proc.command && (windowsCodexProcess(proc, options.env || process.env) || /^(codex|chatgpt)\.exe$/i.test(proc.name || "")))) {
    throw new Error("Windows 未提供 Codex/ChatGPT 的进程命令行，无法确认调试参数和数据目录。请让 Hub 与 Codex 使用同一用户、同一权限级别运行。");
  }
  const candidates = managedCdpProcessCandidates(processes, userDataDir, options.defaultDir || ((options.platform || process.platform) === "win32" ? "" : defaultProfileDir()), options);
  if (candidates.length > 1) throw new Error(`目标数据目录对应 ${candidates.length} 个 CDP 主进程，请关闭多余实例后重试。`);
  const proc = candidates[0];
  if (!proc) return [];
  const execute = options.execute || commandOutput;
  if ((options.platform || process.platform) === "win32") {
    // Windows 下 Chromium 可能不生成 DevToolsActivePort，改从进程的
    // loopback 监听端口发现 CDP，和 Hub 的健康检查保持一致。
    const command = `$ErrorActionPreference='Stop'; $rows=@(Get-NetTCPConnection -State Listen -OwningProcess ${Number(proc.pid)} -ErrorAction SilentlyContinue); $queryError=$Error[0]; if($queryError -and $queryError.CategoryInfo.Category -ne 'ObjectNotFound'){throw $queryError}; ConvertTo-Json -InputObject @($rows | Select-Object LocalAddress,LocalPort) -Compress`;
    try {
      return windowsListeningURLsFromJSON(await execute("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], { timeout: options.timeoutMs || 4000, strict: true }));
    } catch (error) {
      // NetTCPIP 模块不可用时仍可按 PID 从系统 netstat 发现，不扫描任意端口。
      options.onDiagnostic?.(`Windows 端口查询切换至 netstat：${error.message}`);
      return netstatListeningURLs(await execute("netstat.exe", ["-ano"], { timeout: options.timeoutMs || 4000, strict: true }), proc.pid);
    }
  } else if (process.platform === "darwin" || process.platform === "linux") {
    const output = await commandOutput("lsof", ["-nP", "-a", "-p", String(proc.pid), "-iTCP", "-sTCP:LISTEN"], {
      timeout: 4000,
      maxBuffer: 1024 * 1024,
    });
    const urls = [];
    for (const line of String(output).split("\n")) {
      const match = line.match(/\bTCP\s+(?:\[([^\]]+)\]|(127\.0\.0\.1|localhost)):(\d+)\s+\(LISTEN\)/i);
      if (match) urls.push(loopbackListURL(match[1] || (match[2] === "localhost" ? "127.0.0.1" : match[2]), match[3]));
    }
    return [...new Set(urls.filter(Boolean))];
  }
  return [];
}

async function isCodexRunning(userDataDir = "") {
  const processes = await listCodexProcesses();
  const defaultDir = process.platform === "win32" ? "" : defaultProfileDir();
  return processes.some((proc) => processMatchesUserDataDir(proc, userDataDir, defaultDir));
}

function cleanupStaleProfileArtifacts(userDataDir = "") {
  const root = firstNonEmpty(userDataDir);
  if (!root || !fs.existsSync(root)) return;
  for (const file of singletonArtifacts(root)) {
    try {
      fs.rmSync(file, { force: true, recursive: true });
    } catch {}
  }
}

async function stopExistingCodexProcess(userDataDir = "") {
  const targetDir = firstNonEmpty(userDataDir);
  if (process.platform === "darwin") {
    const defaultDir = defaultProfileDir();
    if (!targetDir || targetDir === defaultDir) {
      try {
        await execFileAsync("/usr/bin/osascript", ["-e", 'tell application "Codex" to quit'], {
          timeout: 10000,
          maxBuffer: 1024 * 1024,
        });
      } catch {}
      try {
        await execFileAsync("/usr/bin/osascript", ["-e", 'tell application "ChatGPT" to quit'], {
          timeout: 10000,
          maxBuffer: 1024 * 1024,
        });
      } catch {}
    }
    const gracefulDeadline = Date.now() + 12000;
    while (Date.now() < gracefulDeadline) {
      if (!(await isCodexRunning(targetDir))) {
        cleanupStaleProfileArtifacts(targetDir || defaultDir);
        return;
      }
      await sleep(300);
    }
    const processes = await listCodexProcesses();
    for (const proc of processes) {
      if (!processMatchesUserDataDir(proc, targetDir)) continue;
      await commandOutput("/bin/sh", ["-lc", `kill ${proc.pid} || true`], { timeout: 3000 });
    }
    const forceDeadline = Date.now() + 5000;
    while (Date.now() < forceDeadline) {
      if (!(await isCodexRunning(targetDir))) {
        cleanupStaleProfileArtifacts(targetDir || defaultDir);
        return;
      }
      await sleep(250);
    }
    const leftovers = await listCodexProcesses();
    for (const proc of leftovers) {
      if (!processMatchesUserDataDir(proc, targetDir)) continue;
      await commandOutput("/bin/sh", ["-lc", `kill -9 ${proc.pid} || true`], { timeout: 3000 });
    }
    cleanupStaleProfileArtifacts(targetDir || defaultDir);
    return;
  }
  if (process.platform === "win32") {
    if (targetDir) {
      const processes = await listCodexProcesses();
      for (const proc of processes) {
        if (!processMatchesUserDataDir(proc, targetDir)) continue;
        await commandOutput("cmd.exe", ["/c", `taskkill /PID ${proc.pid} /F`], { timeout: 8000, maxBuffer: 1024 * 1024 });
      }
    } else {
      await commandOutput("cmd.exe", ["/c", "taskkill /IM Codex.exe /F"], { timeout: 8000, maxBuffer: 1024 * 1024 });
    }
    return;
  }
  if (process.platform === "linux") {
    const processes = await listCodexProcesses();
    for (const proc of processes) {
      if (!processMatchesUserDataDir(proc, targetDir)) continue;
      await commandOutput("/bin/sh", ["-lc", `kill ${proc.pid} || true`], { timeout: 3000, maxBuffer: 1024 * 1024 });
    }
  }
}

async function waitForCodexStopped(timeoutMs = 15000, userDataDir = "") {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await isCodexRunning(userDataDir))) {
      return true;
    }
    await sleep(300);
  }
  return false;
}

function quoteWindowsArgument(value) {
  const text = String(value);
  if (text && !/[\s"]/.test(text)) return text;
  return '"' + text.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1') + '"';
}

function windowsStoreLaunchScript(appPath, args) {
  const normalized = String(appPath).replace(/\//g, "\\");
  const match = normalized.match(/[\\]WindowsApps[\\]([^\\_]+)(?:_|\\)/i);
  if (!match) throw new Error("无法从应用路径识别 Windows Store 包身份。");
  const quote = (value) => "'" + String(value).replace(/'/g, "''") + "'";
  return [
    "$ErrorActionPreference='Stop'",
    "$pkg=Get-AppxPackage -Name " + quote(match[1]) + " -ErrorAction Stop",
    "if(-not $pkg){throw '未找到 Windows Store 应用包'}",
    "$apps=@(($pkg | Get-AppxPackageManifest).Package.Applications.Application)",
    "$appId=($apps | Where-Object {$_.Id -eq 'App'} | Select-Object -First 1).Id",
    "if(-not $appId){$appId=($apps | Select-Object -First 1).Id}",
    "if(-not $appId){throw '未找到 Windows Store 应用标识'}",
    "Invoke-CommandInDesktopPackage -PackageFamilyName $pkg.PackageFamilyName -AppId $appId -Command " + quote(normalized) + " -Args " + quote(args.map(quoteWindowsArgument).join(" ")) + " | Out-Null",
  ].join("; ");
}

function spawnManagedCodex(appPath, args, userDataDir = "") {
  const env = { ...process.env, HOME: os.homedir() };
  const cwd = path.parse(os.homedir()).root || "/";
  if (process.platform === "win32" && /[\\/]WindowsApps[\\/]/i.test(appPath)) {
    return {
      child: spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", windowsStoreLaunchScript(appPath, args)], {
        stdio: "ignore", windowsHide: true, cwd, env,
      }),
      launcherExitsAfterStart: true,
    };
  }
  if (process.platform === "darwin") {
    const bundlePath = macAppBundlePath(appPath);
    if (bundlePath) {
      return {
        child: spawn("/usr/bin/open", ["-n", "-a", bundlePath, "--args", ...args], {
          detached: false,
          stdio: ["ignore", "ignore", "ignore"],
          windowsHide: true,
          cwd,
          env,
        }),
        launcherExitsAfterStart: true,
      };
    }
  }
  return {
    child: spawn(appPath, args, {
      detached: false,
      stdio: ["ignore", "ignore", "ignore"],
      windowsHide: true,
      cwd,
      env,
    }),
    launcherExitsAfterStart: false,
  };
}

class CodexDesktopController extends CdpPageClient {
  constructor(options = {}) {
    super(options);
    this.pageTarget = null;
    this.managedProcess = null;
    this.managedUserDataDir = "";
    this.managedDevtoolsFile = "";
    this.managedAppPath = "";
    this.managedLauncherExitsAfterStart = false;
    this.connectionDiagnostics = [];
    this.queueReceipts = new QueueReceipts();
  }

  recordConnectionDiagnostic(message) {
    if (!this.connectionDiagnostics.includes(message)) {
      this.connectionDiagnostics = [...this.connectionDiagnostics.slice(-7), message];
      if (this.options.onDiagnostic) this.options.onDiagnostic(message);
      else console.error(`[codex] 连接诊断：${message}`);
    }
  }

  async discoverCdpURLs(userDataDir, deadline = Date.now() + DEFAULT_CONNECT_TIMEOUT_MS) {
    return withinDeadline(() => managedCdpListURLs(userDataDir, {
      timeoutMs: Math.max(1, Math.min(4000, deadline - Date.now())),
      onDiagnostic: (message) => this.recordConnectionDiagnostic(message),
    }), deadline, "Codex 进程与端口发现");
  }

  async prepareHost(ctx = {}) {
    const source = sharedSource(this.options);
    return source ? discoverHost(source, ctx) : null;
  }

  async close() {
    const host = this.hostConnection;
    this.hostConnection = null;
    if (host) await host.client.close();
    await super.close();
  }

  async send(method, params) {
    const ctx = this.options?.getDesktopContext?.();
    managed.check(ctx);
    const host = this.hostConnection;
    if (ctx?.connection && host !== ctx.connection) throw managed.failure("host_changed");
    if (!host) return super.send(method, params);
    const {client} = host;
    if (host.submission && method === "Input.dispatchMouseEvent" && params?.type === "mousePressed") {
      host.submission.dispatched = true;
    }
    const result = await managed.bounded({
      deadline: ctx?.deadline ?? performance.now() + 8000, signal: ctx?.signal,
    }, () => client.send(method, params), () => void client.close());
    if (this.hostConnection !== host) throw managed.failure("host_changed");
    return result;
  }

  async attachSharedHost(source, ctx) {
    managed.check(ctx);
    if (ctx.connection) {
      if (this.hostConnection !== ctx.connection || ctx.connection.client.ws?.readyState !== 1) throw managed.failure("host_changed");
      return ctx.connection.current;
    }
    const previous = this.hostConnection;
    const current = await discoverHost(source, ctx, Boolean(ctx.prepared));
    managed.check(ctx);
    if (ctx.prepared && current.key !== ctx.prepared.key) throw managed.failure("host_changed");
    let host = this.hostConnection;
    if (previous !== host && host?.current.key !== current.key) throw managed.failure("host_changed");
    if (host?.current.key !== current.key || (!host.connecting && host.client.ws?.readyState !== 1)) {
      // A dedicated SDK client per connection confines any late errors or
      // open timeouts to their original socket and pending request map.
      if (host) void host.client.close();
      if (this.ws) void super.close();
      // Bound the handshake separately. Preserve the SDK's longer command
      // timeout for hidden windows, file injection and other user actions.
      const client = new CdpPageClient({ commandTimeoutMs: 2000 });
      this.hostConnection = host = { current, client, waiters: 0 };
    }
    if (!host.client.connected) {
      host.waiters++;
      try {
        await managed.bounded({deadline: Math.min(ctx.deadline ?? Infinity, performance.now() + 2000), signal: ctx.signal},
          () => host.connecting ??= host.client.connectToPage(current.target.webSocketDebuggerUrl));
        host.client.options.commandTimeoutMs = this.options.commandTimeoutMs;
        host.connecting = null;
      } finally {
        // Only the last waiter may tear down a shared handshake.
        if (--host.waiters === 0 && !host.client.connected) {
          if (this.hostConnection === host) this.hostConnection = null;
          await host.client.close();
        }
      }
    }
    if (this.hostConnection !== host || host.client.ws?.readyState !== 1) throw managed.failure("host_changed");
    ctx.connection = host;
    this.pageTarget = current.target;
    return current;
  }

  async ensureReady() {
    const ctx = this.options.getDesktopContext?.() || {};
    managed.check(ctx);
    const source = sharedSource(this.options);
    let hostLease;
    if (source) {
      const current = await this.attachSharedHost(source, ctx);
      hostLease = {shared_window: true, target_id: current.target.id};
    } else {
      if (ctx.prepared || ctx.connection) throw managed.failure("host_changed");
      if (this.hostConnection) await this.close();
      await this.ensureStandaloneConnection();
      hostLease = legacyLease(this.pageTarget?.id);
    }
    return this.ensureWorkspace(hostLease, ctx);
  }

  async ensureStandaloneConnection() {
    // Check both the connected flag AND the actual ws readyState. The onclose handler
    // clears `connected`, but there is a window where the socket drops without onclose
    // firing yet, leaving connected=true while ws.readyState is CLOSING/CLOSED.
    const wsOpen = this.ws && this.ws.readyState === 1;
    if (!this.connected || !wsOpen) {
      this.connected = false;
      const target = await this.resolvePageTarget();
      this.pageTarget = target;
      await this.connectToPage(target.webSocketDebuggerUrl);
    }
  }

  async ensureWorkspace(hostLease, ctx) {
    const otherForeground = hostLease?.shared_window && this.pageTarget?.id === hostLease.target_id &&
      await this.evaluate(`(() => {
        if (${foregroundThreadIdExpression()}) return false;
        return [...document.querySelectorAll('[data-sidebar-destination][aria-current="page"]')]
          .some((node) => node.getClientRects().length && !node.closest('[hidden],[inert],[aria-hidden="true"]'));
      })()`);
    if (otherForeground || (hostLease && !hostLease.shared_window && this.pageTarget?.id === hostLease.target_id)) {
      const sharedTarget = hostLease?.shared_window && this.pageTarget?.id === hostLease.target_id;
      const canSwitch = sharedTarget && otherForeground && this.options.canSwitchSharedWindow?.();
      const previous = canSwitch && await this.restoreSharedWindowCodexThread();
      const switchFailure = SHARED_SWITCH_FAILURES.has(previous) ? previous : "";
      if (!previous || switchFailure) {
        if (!sharedTarget) await this.close();
        if (previous === "desktop_draft") throw managed.failure("desktop_draft");
        if (previous === "desktop_attachments") throw new Error("The shared ChatGPT window has a pending attachment");
        if (previous === "desktop_busy") throw new Error("The shared ChatGPT window is handling a desktop action");
        const error = new Error(`Codex desktop surface is unavailable while another agent is in the foreground${switchFailure ? ` (${switchFailure})` : ""}`);
        if (sharedTarget && otherForeground && !canSwitch) {
          error.code = "desktop_agent_foreground";
        }
        throw error;
      }
      let restored = false;
      for (let attempt = 0; attempt < 30; attempt++) {
        const currentThread = await this.evaluate(foregroundThreadIdExpression());
        if (currentThread && (currentThread === previous ||
            (!currentThread.includes(":") && previous.endsWith(`:${currentThread}`)) ||
            (!previous.includes(":") && currentThread.endsWith(`:${previous}`)))) {
          restored = true;
          break;
        }
        await sleep(100);
      }
      if (!restored) throw new Error("Could not verify the restored Codex conversation");
    }
    if (ctx.observing) {
      if (!await this.evaluate(`Boolean(${composerContainerElementExpression()})`)) throw managed.failure("workspace_pending");
    } else {
      await this.waitForReady();
    }
    await this.installInteractiveSurfaceCapabilityTracker();
    return this;
  }

  async navigateSharedThread(threadID, from = "") {
    const expression = this.hostConnection ? managedNavigation(threadID, from) : codexNavigation(threadID);
    const result = await this.evaluate(expression);
    if (result !== "sidebar_opening") return result;
    await sleep(200);
    return this.evaluate(expression);
  }

  async restoreSharedWindowCodexThread() {
    const requested = this.options.sharedWindowThreadID?.() || "";
    if (!requested && this.hostConnection) return "codex_previous_thread_unavailable";
    const cwd = this.options.sharedWindowThreadCwd?.() || "";
    let result = await this.navigateSharedThread(requested);
    if (result === "codex_thread_not_visible" && requested && cwd) {
      const expandedResult = await this.withExpandedThreadProject(cwd, () => this.navigateSharedThread(requested));
      if (expandedResult) result = expandedResult;
    }
    if (result !== "codex_thread_not_visible" || !requested || this.hostConnection) return result;
    // Older rows sometimes only mount after returning to the Codex surface.
    // Callers still select and verify the requested thread before using it.
    const previous = await this.navigateSharedThread("");
    if (previous === "desktop_busy" || previous === "desktop_attachments" || previous === "desktop_draft") return previous;
    return previous && !SHARED_SWITCH_FAILURES.has(previous) ? previous : result;
  }

  async withExpandedThreadProject(cwd, select) {
    const projectID = await this.projectIdForCwd(normalizeCwdForMatch(cwd)).catch(() => "");
    if (!projectID) return null;
    const host = this.hostConnection, socket = this.ws, page = this.pageTarget;
    const toggleSection = (heading = "") => this.evaluate(
      `(${toggleProjectSection.toString()})(${JSON.stringify(projectID)}, ${JSON.stringify(heading)})`,
    );
    const scoped = process.platform === "darwin" && Boolean(host);
    const opened = scoped && await toggleSection().catch(() => "");
    let expansion;
    try {
      if (opened) await sleep(120);
      expansion = await this.ensureProjectExpanded(projectID, scoped ? { forSelection: true } : {}).catch(() => null);
      return expansion?.expanded === true ? await select() : null;
    } finally {
      if (scoped && host === this.hostConnection && socket === this.ws && page === this.pageTarget) {
        // Restore only controls whose exact state still matches our own change.
        if (expansion?.expanded === true && expansion.alreadyExpanded === false) {
          await this.clickDomElement(`(${projectSelectionToggle.toString()})(${JSON.stringify(projectID)}, false)`).catch(() => {});
        }
        if (opened) await toggleSection(opened).catch(() => {});
      }
    }
  }

  // Track the DOM relationship between the permission control and its menu.
  // This lets the watcher recognize the later confirmation dialog without
  // deriving any behavior from localized visible text.
  async installInteractiveSurfaceCapabilityTracker() {
    await this.evaluate(`(() => {
      const key = '__prismInteractiveSurfaceCapability';
      if (window[key] && window[key].installed === true) return true;
      const state = { installed: true, capability: '', expiresAt: 0 };
      const visible = (el) => {
        const rect = el && el.getBoundingClientRect();
        return Boolean(rect && rect.width > 0 && rect.height > 0);
      };
      const isPermissionMenuRow = (target) => {
        const row = target && target.closest && target.closest('[role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="option"]');
        const trigger = ${visibleDesktopElementExpression('[data-composer-navigation-target="permissions"]')};
        if (!row || !trigger || !visible(trigger)) return false;
        const menu = row.closest('[role="menu"], [role="listbox"]');
        if (!menu || !visible(menu)) return false;
        const triggerID = String(trigger.id || '').trim();
        const menuID = String(trigger.getAttribute('aria-controls') || '').trim();
        return (triggerID && String(menu.getAttribute('aria-labelledby') || '').trim() === triggerID) ||
          (menuID && String(menu.id || '').trim() === menuID);
      };
      document.addEventListener('click', (event) => {
        const target = event.target instanceof Element ? event.target : null;
        if (!target) return;
        if (target.closest('[data-composer-navigation-target="permissions"]') || isPermissionMenuRow(target)) {
          state.capability = 'permission_confirmation';
          state.expiresAt = Date.now() + 5000;
        }
      }, true);
      window[key] = state;
      return true;
    })()`);
  }

  async resolvePageTarget({ deadline = Date.now() + (this.options.connectTimeoutMs || DEFAULT_CONNECT_TIMEOUT_MS), attachOnly = false } = {}) {
    const source = sharedSource(this.options);
    if (source) return (await discoverHost(source, {deadline: performance.now() + deadline - Date.now()})).target;
    const targetUserDataDir = firstNonEmpty(this.options.userDataDir, process.env.PRISM_CODEX_USER_DATA_DIR) || defaultProfileDir();
    const overrideUrl = firstNonEmpty(process.env.PRISM_CODEX_CDP_URL, this.options.cdpUrl);
    if (overrideUrl) {
      const listUrl = overrideUrl.endsWith("/json/list") ? overrideUrl : overrideUrl.replace(/\/$/, "") + "/json/list";
      try { return await this.fetchPageTarget(listUrl, deadline); }
      catch (error) { throw new Error(`指定的 PRISM_CODEX_CDP_URL 无法连接：${error.message} 请检查或清除固定地址后使用托管发现。`); }
    }
    const overridePort = firstNonEmpty(process.env.PRISM_CODEX_CDP_PORT, this.options.cdpPort ? String(this.options.cdpPort) : "");
    if (overridePort) {
      const url = loopbackListURL("127.0.0.1", overridePort);
      if (!url) throw new Error("PRISM_CODEX_CDP_PORT 必须为 1–65535 的整数。");
      return this.fetchPageTargetURLs([url, loopbackListURL("::1", overridePort)], deadline);
    }
    const devtoolsFile = firstNonEmpty(process.env.PRISM_CODEX_DEVTOOLS_FILE, this.options.devtoolsFile);
    const defaultPortFile = path.join(targetUserDataDir, "DevToolsActivePort");
    let fileURLs = [];
    for (const file of [...new Set([devtoolsFile, defaultPortFile].filter(Boolean))]) {
      if (!fs.existsSync(file)) continue;
      try {
        fileURLs.push(...devtoolsListURLsFromFile(file));
      } catch (error) {
        this.recordConnectionDiagnostic(error.message);
      }
    }
    const discovered = await this.discoverCdpURLs(targetUserDataDir, deadline);
    if (process.platform === "win32") {
      if (fileURLs.some((url) => !discovered.includes(url))) this.recordConnectionDiagnostic("端口文件与目标进程监听地址不一致，已忽略未确认的地址；未删除端口文件。");
      fileURLs = fileURLs.filter((url) => discovered.includes(url));
    }
    const urls = [...new Set([...discovered, ...fileURLs])];
    if (urls.length) {
      return this.fetchPageTargetURLs(urls, deadline);
    }
    // A watcher is an observer. It must never turn an explicit user close into
    // a new Desktop process. Dashboard owns the only explicit managed launch
    // action and starts the app before the plugin reconnects over CDP.
    const allowManagedLaunch = !attachOnly && this.options.allowManagedLaunch === true;
    const running = await withinDeadline(() => isCodexRunning(targetUserDataDir), deadline, "Codex 运行状态查询");
    if (running) {
      const allowManagedRelaunch = allowManagedLaunch && this.options.allowManagedRelaunch === true;
      if (allowManagedRelaunch) {
        await stopExistingCodexProcess(targetUserDataDir);
        const stopped = await waitForCodexStopped(this.options.stopTimeoutMs || 15000, targetUserDataDir);
        if (!stopped) {
          throw new Error("Codex 已在运行，但 Prism 在受控重启模式下未能及时关闭旧进程。");
        }
        return this.launchManagedTarget();
      }
      throw new Error(
        "当前 Codex 已运行但没有暴露可用的 CDP 端口，无法走 CDP-only 控制。请先关闭 Codex 后让 Prism 管理启动；如同时运行了多个 Codex/ChatGPT 实例，请先关闭多余实例。普通用户优先在 Prism Dashboard 的插件页使用托管启动或手动指定应用路径 / 数据目录，只有开发者模式才建议配置 PRISM_CODEX_CDP_PORT / PRISM_CODEX_CDP_URL。",
      );
    }
    if (allowManagedLaunch) {
      return this.launchManagedTarget();
    }
    throw new Error("Codex Desktop 未运行。请在 Prism Dashboard 的插件页启动 Codex 后再连接。");
  }

  async devtoolsListUrlFromFile(file) {
    return devtoolsListURLsFromFile(file)[0];
  }

  async fetchPageTargetURLs(urls, deadline) {
    let lastError;
    while (Date.now() < deadline) {
      // 同一轮并行探测已确认的地址，避免一个无响应端口耗尽其他候选的预算。
      try {
        const page = await Promise.any(urls.map((url) => this.fetchPageTarget(url, Math.min(deadline, Date.now() + 2000), false)));
        return page;
      } catch (error) {
        lastError = error.errors?.[0] || error;
      }
      await sleep(Math.max(0, Math.min(300, deadline - Date.now())));
    }
    throw new Error(`Codex CDP 工作区连接失败：${lastError?.message || "连接超时"}。请确认应用仍在运行；如使用固定端口，请清除旧配置后重试。`);
  }

  async fetchPageTarget(listUrl, deadline = Date.now() + (this.options.connectTimeoutMs || DEFAULT_CONNECT_TIMEOUT_MS), retry = true) {
    let lastError = null;
    while (Date.now() < deadline) {
      try {
        const targets = await fetchCdpJSON(listUrl, deadline);
        const page = selectCodexMainPageTarget(targets, { hostLease: legacyLease(), preferredID: this.pageTarget?.id });
        if (page) {
          return page;
        }
      } catch (err) {
        lastError = err;
      }
      if (!retry) break;
      await sleep(Math.max(0, Math.min(300, deadline - Date.now())));
    }
    throw lastError || new Error("CDP 服务尚未发布 Codex 主工作区页面。");
  }

  async launchManagedTarget() {
    const userDataDir = firstNonEmpty(this.options.userDataDir, process.env.PRISM_CODEX_USER_DATA_DIR) || defaultProfileDir();
    const appPath = codexAppPath();
    if (!appPath) {
      throw new Error("未找到 Codex 可执行路径，请设置 PRISM_CODEX_APP_PATH。");
    }
    if (await isCodexRunning(userDataDir)) throw new Error("Codex 旧实例仍在运行，请先受控关闭；不能把新调试参数转交给旧实例。");
    cleanupStaleProfileArtifacts(userDataDir);
    const args = [
      `--user-data-dir=${userDataDir}`,
      "--remote-debugging-port=0",
      "--no-first-run",
      "--no-default-browser-check",
    ];
    const { child, launcherExitsAfterStart } = spawnManagedCodex(appPath, args, userDataDir);
    this.managedProcess = child;
    this.managedUserDataDir = userDataDir;
    this.managedDevtoolsFile = path.join(userDataDir, "DevToolsActivePort");
    this.managedAppPath = appPath;
    this.managedLauncherExitsAfterStart = launcherExitsAfterStart;
    let launchError;
    child.on("error", (error) => { launchError = error; });
    const deadline = Date.now() + (this.options.connectTimeoutMs || DEFAULT_CONNECT_TIMEOUT_MS);
    while (Date.now() < deadline) {
      if (launchError) throw new Error(`Codex 启动失败：${launchError.code || "进程创建失败"}。`);
      try {
        return await this.resolvePageTarget({ deadline, attachOnly: true });
      } catch (error) {
        this.recordConnectionDiagnostic(`托管启动等待 CDP：${error.message}`);
      }
      if (child.exitCode !== null) {
        if (launcherExitsAfterStart && child.exitCode === 0) {
          await sleep(250);
          continue;
        }
        throw new Error(`Codex 启动失败，exit=${child.exitCode}`);
      }
      await sleep(250);
    }
    throw new Error("等待 Codex CDP 端口超时。");
  }

  async relaunchManagedTarget() {
    const userDataDir = firstNonEmpty(this.managedUserDataDir, this.options.userDataDir, process.env.PRISM_CODEX_USER_DATA_DIR, defaultProfileDir());
    await this.close().catch(() => {});
    await stopExistingCodexProcess(userDataDir);
    if (!(await waitForCodexStopped(this.options.stopTimeoutMs || 15000, userDataDir))) throw new Error("Codex 旧实例未退出，已取消托管重启。");
    const target = await this.launchManagedTarget();
    this.pageTarget = target;
    await this.connectToPage(target.webSocketDebuggerUrl);
    await this.waitForReady();
    return this;
  }

  async waitForReady() {
    await this.waitFor(
      // The sidebar is optional in current compact Desktop layouts. The
      // visible Composer is the readiness surface for bound threads and
      // drafts; retained hidden conversation trees must not report ready.
      `Boolean(${composerContainerElementExpression()})`,
      this.options.readyTimeoutMs || DEFAULT_READY_TIMEOUT_MS,
    );
  }

  // Electron 在窗口隐藏时可能延迟 5 秒才确认鼠标移动。输入框和队列按钮无需悬停，
  // 一次校验会话、目标和遮挡后，直接发送原生按下与松开事件。
  async clickComposerOrQueueElement(elementExpr, threadID, draftFingerprint = "") {
    if (!threadID && draftFingerprint) {
      return this.clickComposerTarget("draft", elementExpr, draftFingerprint);
    }
    if (!threadID || await this.evaluate("document.hidden") !== true) {
      return this.clickElement(elementExpr);
    }
    const point = await this.evaluate(`(() => {
      const target = (${elementExpr});
      if (!target || target.disabled || target.getAttribute('aria-disabled') === 'true') return null;
      const rect = target.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;
      const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
      return target.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
    })()`);
    if (!point) throw new Error("CDP target element not found");
    for (const type of ["mousePressed", "mouseReleased"]) {
      await this.send("Input.dispatchMouseEvent", { type, x: point.x, y: point.y, button: "left", clickCount: 1 });
    }
  }

  async focusComposer(threadID = "", draftFingerprint = "") {
    const composer = foregroundScopedExpression(composerEditableElementExpression(), threadID);
    await this.clickComposerOrQueueElement(composer, threadID, draftFingerprint);
    await this.evaluate(`(() => { const el = (${composer}); if (!el) return false; el.focus(); return true; })()`);
  }

  // Electron may ignore CDP mouse coordinates while its native window is in
  // the background. This still targets the exact visible UI element via CDP.
  async clickDomElement(elementExpr) {
    const result = await this.evaluate(`(() => {
      const target = (${elementExpr});
      if (!target) return false;
      const rect = target.getBoundingClientRect();
      if (!rect || rect.width <= 0 || rect.height <= 0) return false;
      if (target.disabled || target.getAttribute('aria-disabled') === 'true') return false;
      target.click();
      return true;
    })()`);
    if (!result) {
      throw new Error("CDP DOM target element not found or unavailable");
    }
  }

  async clearComposer(threadID = "") {
    await this.focusComposer(threadID);
    await this.keyPress("a", [process.platform === "darwin" ? "meta" : "control"]);
    await sleep(40);
    await this.assertForegroundThread(threadID);
    await this.keyPress("Backspace");
  }

  async setComposerText(text) {
    await this.clearComposer();
    if (text) {
      await this.insertText(text);
    }
  }

  async clearComposerAttachments(threadID = "") {
    const remove = `(() => {
      const visible = (element) => {
        const rect = element && element.getBoundingClientRect();
        return Boolean(rect && rect.width > 0 && rect.height > 0);
      };
      // The primary card button opens the file. The final direct button is its
      // remove affordance across the current Codex attachment card variants.
      const buttons = [...document.querySelectorAll('.composer-attachment-surface')]
        .filter(visible)
        .filter(card => !card.closest('[data-history-message-id],[data-turn-transcript]'))
        .map((card) => [...card.querySelectorAll(':scope > button')].at(-1))
        .filter(Boolean);
      for (const button of buttons) {
        button.click();
      }
      return buttons.length;
    })()`;
    const result = await this.evaluate(foregroundScopedExpression(remove, threadID));
    if (threadID && result === null) throw new Error("control_target_stale: Codex 桌面已切换会话。");
  }

  async resetComposer(threadID = "") {
    await this.clearComposerAttachments(threadID);
    await this.clearComposer(threadID);
  }

  async waitForComposerSendReady(timeoutMs = DEFAULT_ACTION_TIMEOUT_MS) {
    const deadline = Date.now() + timeoutMs;
    let lastFacts = null;
    while (Date.now() < deadline) {
      const facts = await this.evaluate(composerPrimaryActionRuntimeExpression());
      lastFacts = facts && typeof facts === "object" ? facts : null;
      const submissionKind = composerSubmissionKind(lastFacts);
      if (submissionKind) return { ...lastFacts, submission_kind: submissionKind };
      await sleep(100);
    }
    // Do not include composer content in the failure. These facts make a
    // timeout actionable while keeping user text out of Hub/API diagnostics.
    const diagnostic = lastFacts ? {
      reason: String(lastFacts.reason || ""),
      action_candidate_count: lastFacts.action_candidate_count,
      usable: lastFacts.usable === true,
      enabled: lastFacts.enabled === true,
      mode: String(lastFacts.mode || ""),
      response_in_progress: lastFacts.response_in_progress === true,
      submit_disabled: lastFacts.submit_disabled === true,
      interaction_blocked: lastFacts.interaction_blocked === true,
      has_message_content: lastFacts.has_message_content === true,
    } : { unavailable: true };
    throw new Error(`queue_unavailable: native composer did not become submit-ready: ${JSON.stringify(diagnostic)}`);
  }

  async clickComposerPrimaryButton(expectedSubmissionKind = "", threadID = "", plainKey = "", draftFingerprint = "", attached = []) {
    const facts = await this.evaluate(composerPrimaryActionRuntimeExpression());
    if (!facts || facts.usable !== true || facts.enabled !== true || facts.submit_disabled === true) {
      throw new Error("control_target_stale");
    }
    const submissionKind = composerSubmissionKind(facts);
    if (!submissionKind) {
      throw new Error("queue_unavailable");
    }
    if (expectedSubmissionKind && expectedSubmissionKind !== submissionKind) {
      throw new Error("control_target_stale");
    }
    let button = composerPrimaryActionElementExpression(submissionKind);
    if (attached.length) {
      button = `(() => {
        ${composerAttachmentStateSource()}
        return prismComposerAttachmentState(${JSON.stringify(attached)}).matched ? ${button} : null;
      })()`;
    }
    const guarded = plainKey ? `(window[${JSON.stringify(plainKey)}]?.ready() ? ${button} : null)` : button;
    const action = foregroundScopedExpression(guarded, threadID);
    const available = await this.evaluate(`Boolean(${action})`);
    if (!available) {
      throw new Error("control_target_stale");
    }
    await this.clickComposerOrQueueElement(action, threadID, submissionKind === "send" ? draftFingerprint : "");
    return { submission_kind: submissionKind };
  }

  async queuedMessageIDs(threadID = "") {
    // 采样失败不能当成空队列，否则已有条目会被认作本次新增。
    const queue = await this.queuedMessageState(threadID);
    return new Set((queue?.items || []).map(item => item.id));
  }

  async waitForQueuedMessageSubmission(previousQueueItemIDs, timeoutMs = 900, threadID = "", text = "") {
    const deadline = Date.now() + timeoutMs;
    const textHash = text ? queueTextDigest(text) : "";
    while (Date.now() < deadline) {
      // 本次提交观察期间不要让上一次尚未确认的回执认领新行。
      const queue = await this.queuedMessageState(threadID, { projectReceipts: false }).catch(() => null);
      const item = newQueueItem(queue?.items || [], previousQueueItemIDs, textHash);
      if (item) {
        return { outcome: "queue_visible", queue_item_id: String(item.id) };
      }
      const surface = await this.readInteractiveSurface();
      if (surface) {
        return { outcome: "interactive_surface_opened", surface };
      }
      await sleep(150);
    }
    // Once the uniquely identified native primary action has been clicked, a
    // delayed queue row is not evidence that the send failed. Codex mounts the
    // row asynchronously; let the foreground watcher publish the authoritative
    // queue snapshot instead of turning a successful click into send_failed.
    return { outcome: "queue_pending" };
  }

  async waitForComposerSubmission(timeoutMs = 6000) {
    const deadline = Date.now() + timeoutMs;
    let sawEmptyComposer = false;
    while (Date.now() < deadline) {
      const state = await this.evaluate(`(() => {
        ${composerDraftContentStateSource()}
        return prismComposerDraftContentState();
      })()`);
      // Some native actions keep the draft intact and open a confirmation
      // dialog. That is an accepted pending confirmation, not a timeout.
      const surface = await this.readInteractiveSurface();
      if (surface) {
        return { outcome: "interactive_surface_opened", surface };
      }
      if (state?.composer_available && !state.composer_text.trim() && !state.composer_has_attachments) {
        if (sawEmptyComposer) {
          return { outcome: "message_visible" };
        }
        sawEmptyComposer = true;
      } else {
        sawEmptyComposer = false;
      }
      await sleep(150);
    }
    throw new Error("Codex message submission did not complete in time.");
  }

  async attachLocalFile(localPath, fileName = "", mimeType = "", threadID = "", previous = [], draftFingerprint = "") {
    const resolvedPath = path.resolve(String(localPath || ""));
    if (!resolvedPath || !fs.existsSync(resolvedPath)) {
      throw new Error("Codex CDP 本地附件不存在。");
    }
    const attachment = {
      name: firstNonEmpty(fileName, path.basename(resolvedPath)),
      mimeType: firstNonEmpty(mimeType, "application/octet-stream"),
    };
    const expected = [...previous, [attachment.name, path.basename(resolvedPath)]];
    // Browser-created Files lose Electron's native filesystem backing. Even
    // adding File.path does not help getPathForFile(), so image handlers fall
    // back to data URIs which local Codex turns cannot open as image paths.
    // CDP's file-input transport creates a real disk-backed File. The hidden
    // input is temporary transport only; native Composer handlers own the UI.
    const inputID = `prism-attachment-${crypto.randomUUID()}`;
    let injection;
    try {
      await this.evaluate(`(() => {
        const input = document.createElement('input');
        input.id = ${JSON.stringify(inputID)};
        input.type = 'file';
        input.hidden = true;
        document.body.appendChild(input);
      })()`);
      const dom = await this.send('DOM.getDocument', {});
      const target = await this.send('DOM.querySelector', { nodeId: dom.root.nodeId, selector: `#${inputID}` });
      if (!target.nodeId) throw new Error('native_attachment_file_transport_unavailable');
      await this.send('DOM.setFileInputFiles', { nodeId: target.nodeId, files: [resolvedPath] });
      const inject = `(async () => {
      const composer = ${composerContainerElementExpression()};
      if (!composer) return { ok: false, reason: 'composer_missing' };
      ${draftFingerprint ? `
        const currentThreadId = ${foregroundThreadIdExpression()};
        ${anonymousDraftFingerprintSource()}
        if (anonymousDraftFingerprint() !== ${JSON.stringify(draftFingerprint)}) return { ok: false, reason: 'draft_stale' };
      ` : ""}
      ${committedFiberSource()}
      let composerController = null;
      for (let el = composer; el && !composerController; el = el.parentElement) {
        for (let fiber = committedFiber(el), depth = 0; fiber && depth < 96; fiber = currentFiber(fiber.return), depth++) {
          const candidate = fiber.memoizedProps?.composerController;
          if (candidate && (!candidate.view || candidate.view.dom === composer || composer.contains?.(candidate.view.dom))) {
            composerController = candidate;
            break;
          }
        }
      }
      if (!composerController) return { ok: false, reason: 'composer_controller_unavailable' };
      const file = document.getElementById(${JSON.stringify(inputID)})?.files?.[0];
      if (!file) return { ok: false, reason: 'native_attachment_file_transport_empty' };
      // Keep the display name while preserving the browser's disk backing.
      // Generic upload MIME metadata must not override an inferred image MIME.
      Object.defineProperty(file, 'name', { value: ${JSON.stringify(attachment.name)}, configurable: true });
      const requestedMIME = ${JSON.stringify(attachment.mimeType)};
      if (requestedMIME !== 'application/octet-stream' || !file.type) {
        Object.defineProperty(file, 'type', { value: requestedMIME, configurable: true });
      }
      Object.defineProperty(file, 'path', { value: ${JSON.stringify(resolvedPath)}, configurable: true });
      const files = [file];
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(file);
      // Some Windows pasted-files listeners destructure the first argument.
      // Keep the same disk-backed File[] for positional listeners as well.
      const emitter = composerController.eventEmitter;
      if (typeof emitter?.emit !== 'function' || !file.type.startsWith('image/')) Object.defineProperties(files, {
        files: { value: files },
        dataTransfer: { value: dataTransfer },
      });
      // Current Desktop registers both listeners on its emitter. Follow the
      // native paste split and never replay an emit through a legacy handler.
      if (typeof emitter?.emit === 'function') {
        ${composerAttachmentStateSource()}
        const prior = prismComposerAttachmentState(${JSON.stringify(previous)});
        if (prior.count !== ${previous.length} || (prior.count && !prior.matched)) {
          return { ok: false, reason: 'draft_stale' };
        }
        try {
          if (file.type.startsWith('image/')) await emitter.emit('pasted-images', files);
          else await emitter.emit('pasted-files', files, dataTransfer);
          return { ok: true };
        } catch {
          return { ok: false, reason: 'native_attachment_handler_failed' };
        }
      }
      const handlers = composerController.pastedFilesHandlers;
      if (!(handlers instanceof Map) || handlers.size === 0) {
        return { ok: false, reason: 'native_attachment_handler_unavailable' };
      }
      let invoked = 0;
      for (const handler of handlers.values()) {
        if (typeof handler !== 'function') continue;
        try {
          await Promise.resolve(handler(files));
          invoked += 1;
        } catch (error) {
          return { ok: false, reason: 'native_attachment_handler_failed', handler_count: invoked, detail: String(error && error.message || error || '').slice(0, 240) };
        }
      }
      return invoked > 0 ? { ok: true, handler_count: invoked } : { ok: false, reason: 'native_attachment_handler_unavailable' };
      })()`;
      injection = await this.evaluate(foregroundScopedExpression(inject, threadID));
    } finally {
      await this.evaluate(`document.getElementById(${JSON.stringify(inputID)})?.remove()`).catch(() => {});
    }
    if (threadID && injection === null) throw new Error("control_target_stale: Codex 桌面已切换会话。");
    if (!injection || injection.ok !== true) {
      const reason = firstNonEmpty(injection && injection.reason, "native_attachment_injection_failed");
      throw new Error(`Codex CDP attachment injection unavailable: ${reason}${injection?.detail ? ` (${String(injection.detail).slice(0, 240)})` : ""}`);
    }
    const attachmentStateExpression = `(() => {
      ${composerAttachmentStateSource()}
      return prismComposerAttachmentState(${JSON.stringify(expected)}).matched;
    })()`;
    try {
      await this.waitFor(foregroundScopedExpression(attachmentStateExpression, threadID), this.options.actionTimeoutMs || DEFAULT_ACTION_TIMEOUT_MS, 100);
    } catch {
      throw new Error('Codex CDP native Composer did not accept the expected attachments.');
    }
    return expected;
  }

  async sendCurrentComposer(text) {
    await this.setComposerText(text);
    const ready = await this.waitForComposerSendReady();
    const previousQueueItemIDs = ready.submission_kind === "queue" ? await this.queuedMessageIDs() : null;
    await sleep(80);
    const submission = await this.clickComposerPrimaryButton(ready.submission_kind);
    if (submission.submission_kind === "queue") {
      return this.waitForQueuedMessageSubmission(previousQueueItemIDs);
    }
    return this.waitForComposerSubmission();
  }

  async sendMessage(payload = {}) {
    const threadID = firstNonEmpty(payload.threadID);
    const text = firstNonEmpty(payload.text);
    const attachments = Array.isArray(payload.attachments) ? payload.attachments : [];
    const host = this.hostConnection;
    const anonymous = host && !threadID;
    // A new thread can remain anonymous until the first submit. Pin its
    // native draft throughout composition and never navigate to recover it.
    const checkTarget = async (hasAttachments = false, expectedText = "") => {
      if (!anonymous) return this.assertForegroundThread(threadID);
      const state = await this.currentThreadRuntimeState({ alreadyAttached: true });
      if (this.hostConnection !== host || !payload.draftFingerprint || !state || state.current_thread_id ||
          state.client_thread_id !== payload.draftFingerprint || state.running || state.waiting_approval ||
          !state.composer_available || typeof state.composer_text !== "string" ||
          queueTextDigest(state.composer_text) !== queueTextDigest(expectedText) ||
          state.composer_has_attachments !== hasAttachments) {
        throw managed.failure("draft_stale");
      }
    };
    await checkTarget();
    let planPath = "";
    if ((host || process.platform === "win32") && threadID) {
      // A target restored by Desktop may already have its own local draft.
      // Never send Select All / Backspace or remove cards from that editor.
      const empty = await this.evaluate(foregroundScopedExpression(`(() => {
        const editor = ${composerEditableElementExpression()};
        ${windowsPlanMentionSource()}
        const plan = prismWindowsPlanMention(editor);
        ${composerAttachmentStateSource()}
        if (plan) return !plan.suffix.trim() && !prismComposerAttachmentState().present
          ? { planPath: plan.mention.attrs.path } : false;
        if (!editor || ((editor.value ?? editor.innerText ?? editor.textContent ?? '').trim()
          && !${emptySuggestionExpression("editor")})) return false;
        return !prismComposerAttachmentState().present;
      })()`, threadID));
      if (empty === null) throw new Error("control_target_stale");
      if (process.platform === "win32" && typeof empty?.planPath === "string") planPath = empty.planPath;
      if (empty !== true && !planPath) throw managed.failure("desktop_draft");
    }
    const textDraft = anonymous ? payload.draftFingerprint : "";
    let attached = [];
    if (host || planPath) await this.focusComposer(threadID, textDraft);
    else await this.resetComposer(threadID);
    for (const [index, attachment] of attachments.entries()) {
      const localPath = firstNonEmpty(attachment && attachment.localPath, attachment && attachment.local_path);
      const name = firstNonEmpty(attachment && attachment.name);
      const mimeType = firstNonEmpty(attachment && attachment.mimeType, attachment && attachment.mime_type);
      if (!localPath) {
        throw new Error("Codex CDP 缺少 Hub materialize 的本地附件路径。");
      }
      await checkTarget(index > 0);
      attached = await this.attachLocalFile(localPath, name, mimeType, threadID, attached, textDraft);
      await sleep(80);
    }
    let plainKey = "";
    if (planPath) {
      const key = "prism-plan-" + crypto.randomUUID();
      const begin = `(() => {
        ${windowsPlanMentionSource()}
        return (${beginWindowsPlanSubmission})(${composerEditableElementExpression()}, ${JSON.stringify(key)},
          ${JSON.stringify(text.replace(/\r\n/g, "\n"))}, ${JSON.stringify(planPath)}, prismWindowsPlanMention);
      })()`;
      if (await this.evaluate(foregroundScopedExpression(begin, threadID)) !== true) throw managed.failure("draft_stale");
      plainKey = key;
    } else if (text) {
      await checkTarget(attachments.length > 0);
      if (/[\\.*_~\x60\[\]{}()#+!<>|:=-]/.test(text)) {
        const key = "prism-plain-" + crypto.randomUUID();
        const begin = `(${beginPlainSubmission})(${composerEditableElementExpression()}, ${JSON.stringify(key)})`;
        const result = await this.evaluate(foregroundScopedExpression(begin, threadID));
        if (result === null) throw new Error("control_target_stale");
        if (result === "draft_stale") throw managed.failure("draft_stale");
        if (result === true) plainKey = key;
      }
    }
    try {
      if (text && !planPath) {
        await this.insertText(text);
      }
      const ready = await this.waitForComposerSendReady();
      const previousQueueItemIDs = ready.submission_kind === "queue" ? await this.queuedMessageIDs(threadID) : null;
      await sleep(80);
      if (anonymous) await checkTarget(attachments.length > 0, text);
      if (plainKey) {
        const expected = JSON.stringify(text.replace(/\r\n/g, "\n"));
        const matches = `window[${JSON.stringify(plainKey)}]?.matches(${composerEditableElementExpression()}, ${expected})`;
        if (!await this.evaluate(foregroundScopedExpression(matches, threadID))) throw managed.failure("draft_stale");
      }
      const attempt = { dispatched: false };
      if (host) host.submission = attempt;
      try {
        const submission = await this.clickComposerPrimaryButton(ready.submission_kind, threadID, plainKey, textDraft, attached);
        attempt.dispatched = true;
        const outcome = submission.submission_kind === "queue"
          ? await this.waitForQueuedMessageSubmission(previousQueueItemIDs, 900, threadID, text)
          : await this.waitForComposerSubmission();
        await this.assertForegroundThread(threadID);
        if (previousQueueItemIDs && payload.clientMessageID) {
          this.queueReceipts.record(threadID, payload.clientMessageID, text, previousQueueItemIDs, outcome);
        }
        return outcome;
      } catch (error) {
        if ((!threadID && !host) || !attempt.dispatched) throw error;
        throw Object.assign(new Error("delivery_indeterminate: 无法确认 Codex 是否已提交，请先核对原会话。", { cause: error }),
          { code: "delivery_indeterminate" });
      } finally {
        if (host) delete host.submission;
      }
    } finally {
      if (plainKey) await this.evaluate(`window[${JSON.stringify(plainKey)}]?.restore()`).catch(() => {});
    }
  }

  async composerRuntimeState() {
    await this.ensureReady();
    return this.evaluate(`(() => {
      const textOf = (el) => (el ? (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim() : '');
      const visible = (el) => {
        if (!el) return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };
      ${approvalDOMHelpersSource()}
      const currentThreadId = ${foregroundThreadIdExpression()};
      const composer = ${composerContainerElementExpression()};
      const composerText = textOf(composer);
      ${composerPrimaryActionFactsSource()}
      const primary = prismComposerPrimaryActionFacts();
      const runtimeNotices = [...document.querySelectorAll('[role="status"], [aria-live], [data-testid*="toast"], [data-testid*="retry"], [data-testid*="connection"]')]
        .filter(visible)
        .map((el) => textOf(el))
        .filter((text, index, all) => text && all.indexOf(text) === index)
        .filter((text) => /(?:重新连接|重试|reconnect(?:ing)?|retry(?:ing)?)/i.test(text))
        .slice(-3)
        .map((text) => ({ title: text, detail: '', status: 'running', created_at: new Date().toISOString() }));
      const approval = collectApproval(currentThreadId);
      const waitingApproval = Boolean(approval);
      const running = primary && primary.usable === true && (
        primary.response_in_progress === true || primary.mode === 'stop'
      );
      // A running, empty Composer correctly exposes its primary button as
      // Stop.  The Fiber queueing flag is nevertheless the Desktop's authoritative
      // default for the next submitted message.  Do not require submit mode here:
      // Mobile needs this fact before it writes a message into the Composer.
      // The actual submission still waits for the real native submit button.
      const canQueue = Boolean(
        !waitingApproval && running && primary
        && primary.queueing_enabled === true && primary.enabled === true
        && primary.interaction_blocked !== true,
      );
      const queuePending = false;
      let primaryAction = 'send';
      if (waitingApproval) primaryAction = 'approval';
      else if (running) primaryAction = canQueue ? 'queue' : (primary && primary.mode === 'submit' ? 'guide' : 'interrupt');
      return {
        running,
        waiting_approval: waitingApproval,
        composer_text: composerText,
        composer_available: Boolean(composer && !composer.getAttribute('aria-disabled')),
        can_queue: canQueue,
        queue_pending: queuePending,
        primary_action: primaryAction,
        send_available: Boolean(primary && primary.usable === true && primary.enabled === true && !running && primary.submit_disabled !== true),
        interrupt_available: Boolean(primary && primary.usable === true && primary.enabled === true && running && primary.mode === 'stop'),
        approval,
        runtime_notices: runtimeNotices,
      };
    })()`);
  }

  async currentThreadRuntimeState({ alreadyAttached = false } = {}) {
    if (!alreadyAttached) await this.ensureReady();
    return this.evaluate(`(() => {
      const textOf = (el) => (el ? (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim() : '');
      const visible = (el) => {
        if (!el) return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };
      ${approvalDOMHelpersSource()}
      const currentThreadId = ${foregroundThreadIdExpression()};
      const composer = ${composerContainerElementExpression()};
      ${anonymousDraftFingerprintSource()}
      const clientThreadID = anonymousDraftFingerprint();
      ${composerDraftContentStateSource()}
      const draftContent = prismComposerDraftContentState();
      ${composerPrimaryActionFactsSource()}
      const primary = prismComposerPrimaryActionFacts();
      ${goalPlanDOMHelpersSource()}
      const goalPlan = prismGoalPlanState();
      const approval = collectApproval(currentThreadId);
      const waitingApproval = Boolean(approval);
      const running = primary && primary.usable === true && (
        primary.response_in_progress === true || primary.mode === 'stop'
      );
      // See composerRuntimeState(): expose the Desktop queue preference even
      // while an empty Composer renders Stop for the current running turn.
      const canQueue = Boolean(
        !waitingApproval && running && primary
        && primary.queueing_enabled === true && primary.enabled === true
        && primary.interaction_blocked !== true,
      );
      const queuePending = false;
      let primaryAction = 'send';
      if (waitingApproval) primaryAction = 'approval';
      else if (running) primaryAction = canQueue ? 'queue' : (primary && primary.mode === 'submit' ? 'guide' : 'interrupt');
      return {
        current_thread_id: currentThreadId,
        client_thread_id: clientThreadID,
        running,
        waiting_approval: waitingApproval,
        ...draftContent,
        can_queue: canQueue,
        queue_pending: queuePending,
        primary_action: primaryAction,
        send_available: Boolean(primary && primary.usable === true && primary.enabled === true && !running && primary.submit_disabled !== true),
        interrupt_available: Boolean(primary && primary.usable === true && primary.enabled === true && running && primary.mode === 'stop'),
        approval,
        plan_mode: goalPlan.plan_mode,
        goal: goalPlan.goal,
      };
    })()`);
  }

  async goalPlanState() {
    await this.ensureReady();
    return this.evaluate(`(() => {
      ${goalPlanDOMHelpersSource()}
      return prismGoalPlanState();
    })()`);
  }

  async openSlashCommand(iconPrefix, threadID = "", onInserted) {
    const prefix = String(iconPrefix || "").trim();
    if (!prefix) throw new Error("control_target_stale: slash command icon is required");
    if (threadID) {
      // The caller verified a clean, pinned Goal editor. Never select-all or
      // restore a suggested follow-up as the user's draft.
      await this.focusComposer(threadID);
      const ready = await this.evaluate(foregroundScopedExpression(`(() => {
        ${goalEditorSource()}
        const state = prismGoalEditor();
        return state && !state.active && !state.draft && document.activeElement === state.editor;
      })()`, threadID));
      if (ready !== true) throw managed.failure("desktop_draft");
      await this.insertText("/");
      onInserted?.();
    } else {
      await this.setComposerText("/");
    }
    const rowExpression = `(() => {
      const visible = (element) => { const rect = element && element.getBoundingClientRect(); return Boolean(rect && rect.width > 0 && rect.height > 0); };
      const rows = [...document.querySelectorAll('button[data-list-navigation-item=true]')]
        .filter(visible)
        .filter((button) => {
          const commandKey = ${JSON.stringify(prefix === PLAN_ICON_PREFIX ? 'plan-mode' : prefix === GOAL_ICON_PREFIX ? 'goal' : '')};
          let fiber = button[Object.keys(button).find((key) => key.startsWith('__reactFiber$'))];
          for (let depth = 0; fiber && depth < 4; depth += 1, fiber = fiber.return) {
            if (commandKey && fiber.key === commandKey) return true;
          }
          return String(button.querySelector('svg path')?.getAttribute('d') || '').startsWith(${JSON.stringify(prefix)});
        });
      return rows.length === 1 ? rows[0] : null;
    })()`;
    const expression = foregroundScopedExpression(rowExpression, threadID);
    await this.waitForControl(`Boolean(${expression})`, "slash command row");
    await this.dispatchDomPointerClick(expression);
  }

  async waitForControl(expression, phase) {
    try {
      await this.waitFor(expression, this.options.actionTimeoutMs || DEFAULT_ACTION_TIMEOUT_MS, 80);
    } catch (error) {
      // Reconcile a late native state once, without repeating a mutating click.
      if (await this.evaluate(expression).catch(() => false)) return;
      throw new Error(`control_target_stale: ${phase} did not settle: ${error.message}`, { cause: error });
    }
  }

  async setPlanMode(enabled, threadID = "") {
    await this.ensureReady();
    const desired = enabled === true;
    const before = await this.goalPlanState();
    if (!before || !before.plan_mode || before.plan_mode.available !== true) {
      throw new Error("control_target_stale: plan mode is unavailable in the current desktop composer");
    }
    if (before.plan_mode.enabled === desired) return before.plan_mode;
    if (process.platform === "win32") {
      if (!threadID) throw new Error("control_target_stale: Windows plan control requires a thread id");
      const scoped = expression => foregroundScopedExpression(expression, threadID);
      await this.assertForegroundThread(threadID);
      const inline = await this.evaluate(scoped(`(() => {
        ${windowsPlanMentionSource()}
        return Boolean(prismWindowsPlanMention(${composerEditableElementExpression()}));
      })()`));
      if (!desired && inline) {
        const removed = await this.evaluate(scoped(`(() => {
          ${windowsPlanMentionSource()}
          const state = prismWindowsPlanMention(${composerEditableElementExpression()});
          if (!state || typeof state.view.dispatch !== 'function') return false;
          // An otherwise empty paragraph contains only the command placeholder.
          const end = state.suffix.trim() ? state.to : state.to + state.suffix.length;
          state.view.dispatch(state.view.state.tr.delete(state.from, end));
          return true;
        })()`));
        if (!removed) throw new Error("control_target_stale: plan mention changed");
        await this.waitForControl(scoped(`(() => { ${goalPlanDOMHelpersSource()} return !prismGoalPlanState().plan_mode.enabled; })()`), "plan.disable");
        return (await this.goalPlanState()).plan_mode;
      }
      if (desired) {
        // The slash command owns its resulting mention. Never restore text over
        // it, and never replace a user's rich draft to insert the command.
        const clean = await this.evaluate(scoped(`(() => {
          ${composerDraftContentStateSource()}
          const state = prismComposerDraftContentState();
          return state.composer_available && !state.composer_text.trim() && !state.composer_has_attachments;
        })()`));
        if (!clean) throw managed.failure("desktop_draft");
        await this.openSlashCommand(PLAN_ICON_PREFIX, threadID);
        await this.waitForControl(scoped(`(() => { ${goalPlanDOMHelpersSource()} return prismGoalPlanState().plan_mode.enabled; })()`), "plan.enable");
        await this.assertForegroundThread(threadID);
        return (await this.goalPlanState()).plan_mode;
      }
    }
    // Once Plan is active, Codex exposes its own persistent Composer toggle.
    // Going through the slash-command list a second time can target the
    // Composer's normal submit action after the menu has unmounted, which is
    // how a remote "close plan" was mistaken for a message send.
    if (!desired) {
      const indicator = `(() => { ${goalPlanDOMHelpersSource()} return prismPlanIndicator(); })()`;
      const available = await this.evaluate(`Boolean(${indicator})`);
      if (!available) {
        throw new Error("control_target_stale: active plan toggle is unavailable");
      }
      await this.dispatchDomPointerClick(indicator);
      await this.waitForControl(`(() => { ${goalPlanDOMHelpersSource()} return prismGoalPlanState().plan_mode.enabled === false; })()`, "plan.disable");
      return (await this.goalPlanState()).plan_mode;
    }
    const draft = String(await this.evaluate(`(() => {
      const composer = ${composerContainerElementExpression()};
      return composer ? (composer.innerText || composer.textContent || '') : '';
    })()`) || "");
    try {
      await this.openSlashCommand(PLAN_ICON_PREFIX);
      await this.waitForControl(`(() => { ${goalPlanDOMHelpersSource()} return prismGoalPlanState().plan_mode.enabled === ${JSON.stringify(desired)}; })()`, "plan.enable");
    } finally {
      await this.setComposerText(draft).catch(() => {});
    }
    const after = await this.goalPlanState();
    if (!after || !after.plan_mode || after.plan_mode.enabled !== desired) {
      throw new Error("control_target_stale: plan mode did not reach the requested state");
    }
    return after.plan_mode;
  }

  async setGoal(objective, threadID) {
    await this.ensureReady();
    const value = String(objective || "").replace(/\r\n/g, "\n").trim();
    if (!value || !threadID) throw new Error("control_target_stale: goal objective and thread are required");
    const scoped = expression => foregroundScopedExpression(expression, threadID);
    const before = await this.currentThreadRuntimeState({ alreadyAttached: true });
    if (before?.current_thread_id !== threadID || before.running || before.waiting_approval ||
        !before.goal?.available || before.goal.status !== "none") {
      throw new Error("control_target_stale: a current goal already exists or goal mode is unavailable");
    }
    if (!before.composer_available || before.composer_text.trim() || before.composer_has_attachments) {
      throw managed.failure("desktop_draft");
    }
    let insertedSlash = false;
    let opened = false;
    let plainKey = "";
    try {
      await this.openSlashCommand(GOAL_ICON_PREFIX, threadID, () => { insertedSlash = true; });
      opened = true;
      await this.waitForControl(scoped(`(() => {
        ${goalEditorSource()}
        const state = prismGoalEditor();
        return state?.active && !state.draft;
      })()`), "goal.editor");
      await this.focusComposer(threadID);
      const key = "prism-goal-" + crypto.randomUUID();
      const result = await this.evaluate(scoped(`(() => {
        ${goalEditorSource()}
        const state = prismGoalEditor();
        if (!state?.active || state.draft || document.activeElement !== state.editor) return 'draft_stale';
        return (${beginPlainSubmission})(state.editor, ${JSON.stringify(key)});
      })()`));
      if (result !== true && result !== false) throw managed.failure("draft_stale");
      if (result) plainKey = key;
      await this.insertText(value);
      const submit = scoped(goalComposerSubmitElementExpression(value, plainKey));
      await this.waitForControl(`Boolean(${submit})`, "goal.submit ready");
      await this.dispatchDomPointerClick(submit);
      const confirmed = scoped(`(() => {
        ${goalPlanDOMHelpersSource()}
        const goal = prismGoalState();
        return goal.status !== 'none' && goal.objective === ${JSON.stringify(value)} ? goal : null;
      })()`);
      // Reuse the matching snapshot: a short goal can finish and unmount
      // before a second read. Never retry the mutating click.
      const deadline = Date.now() + (this.options.actionTimeoutMs || DEFAULT_ACTION_TIMEOUT_MS);
      do {
        const goal = await this.evaluate(confirmed);
        if (goal) return goal;
        await sleep(80);
      } while (Date.now() < deadline);
      throw new Error("control_target_stale: goal.set postcondition did not settle");
    } catch (error) {
      // Only unwind our own unsubmitted slash/goal. Leave changed drafts,
      // switched conversations and already-running goals entirely alone.
      if (insertedSlash) await this.evaluate(scoped(`(() => {
        ${goalEditorSource()}
        ${goalPlanDOMHelpersSource()}
        ${composerAttachmentStateSource()}
        const state = prismGoalEditor();
        if (!state || prismGoalState().status !== 'none' || prismComposerAttachmentState().present) return;
        if (state.active && ${opened} && (!state.draft || state.draft === ${JSON.stringify(value)})) {
          if (state.draft) state.controller.setText('');
          state.clear?.();
        } else if (!state.active && !${opened} && state.draft === '/') state.controller.setText('');
      })()`)).catch(() => {});
      throw error;
    } finally {
      if (plainKey) await this.evaluate(`window[${JSON.stringify(plainKey)}]?.restore()`).catch(() => {});
    }
  }

  async updateGoal(objective) {
    // Codex's native Edit Goal action opens a separate workspace page rather
    // than an in-place, conversation-scoped editor. Replacing a goal through
    // clear/set also leaves the native composer in an inconsistent lifecycle.
    // Do not mutate either the goal or the Desktop selection from a remote
    // edit request until Codex exposes a stable in-place edit contract.
    void objective;
    throw new Error("control_unsupported: Codex goal editing is not safely available remotely");
  }

  async controlGoal(action, threadID = "") {
    await this.ensureReady();
    const normalized = String(action || "").trim().toLowerCase();
    const kind = ({ "goal.pause": "pause", "goal.resume": "resume", "goal.clear": "clear" })[normalized];
    if (!kind) throw new Error("control_target_stale: unsupported goal action");
    const before = await this.goalPlanState();
    const expected = kind === "pause" ? "running" : kind === "resume" ? "paused" : "";
    if (!before || !before.goal || before.goal.status === "none" || (expected && before.goal.status !== expected)) {
      throw new Error("control_target_stale: goal action is no longer available");
    }
    await this.dispatchDomPointerClick(foregroundScopedExpression(`(() => {
      ${goalPlanDOMHelpersSource()}
      const goal = prismGoalState();
      if (goal.status !== ${JSON.stringify(before.goal.status)} || goal.objective !== ${JSON.stringify(before.goal.objective)}) return null;
      return prismGoalControl(${JSON.stringify(kind)});
    })()`, threadID));
    const desired = kind === "pause" ? "paused" : kind === "resume" ? "running" : "none";
    // Goal transitions briefly unmount the card and its lifecycle controls.
    // Return the confirmed snapshot itself, not a second read during animation.
    const deadline = Date.now() + (this.options.actionTimeoutMs || DEFAULT_ACTION_TIMEOUT_MS);
    let confirmed = 0;
    do {
      if (threadID) await this.assertForegroundThread(threadID);
      const goal = (await this.goalPlanState()).goal;
      const settled = goal && goal.status === desired && (
        desired === 'none' || (goal.actions && goal.actions[desired === 'paused' ? 'resume' : 'pause'] === true)
      );
      confirmed = settled ? confirmed + 1 : 0;
      if (confirmed >= 3) return goal;
      await sleep(80);
    } while (Date.now() < deadline);
    throw new Error('control_target_stale: goal did not reach the requested state');
  }

  async queuedMessageState(threadID = "", { projectReceipts = true } = {}) {
    await this.ensureReady();
    const read = `(() => {
      ${queueDOMHelpersSource()}
      const items = queueItemDescriptors();
      return { items, actions: items.length ? queueLevelActions() : [] };
    })()`;
    const result = await this.evaluate(foregroundScopedExpression(read, threadID));
    if (!result) throw new Error("control_target_stale: Codex 桌面已切换会话。");
    const queue = result.items.length ? result : null;
    return threadID && projectReceipts ? this.queueReceipts.project(threadID, queue) : queue;
  }

  async openQueuedMessageMenu(itemID) {
    const normalizedItemID = String(itemID || '').trim();
    if (!normalizedItemID) throw new Error('control_target_stale: queue_item_id is required');
    const triggerExpression = `(() => {
      ${queueDOMHelpersSource()}
      const trigger = queueMenuTrigger(${JSON.stringify(normalizedItemID)});
      return trigger && !trigger.disabled && trigger.getAttribute('aria-disabled') !== 'true' ? trigger : null;
    })()`;
    try {
      await this.dispatchDomPointerClick(triggerExpression);
    } catch {
      throw new Error('control_target_stale: queue item or its action menu is no longer present');
    }
    await this.waitFor(`(() => {
      ${queueDOMHelpersSource()}
      const trigger = queueMenuTrigger(${JSON.stringify(normalizedItemID)});
      return Boolean(trigger && trigger.getAttribute('aria-expanded') === 'true');
    })()`, DEFAULT_ACTION_TIMEOUT_MS, 50);
  }

  async describeQueuedMessageMenu(itemID) {
    const normalizedItemID = String(itemID || '').trim();
    if (!normalizedItemID) throw new Error('control_target_stale: queue_item_id is required');
    await this.openQueuedMessageMenu(normalizedItemID);
    try {
      const rows = await this.evaluate(`(() => {
        ${queueDOMHelpersSource()}
        return queueVisibleMenuRows(${JSON.stringify(normalizedItemID)});
      })()`);
      const diagnostics = await this.evaluate(`(() => {
        ${queueDOMHelpersSource()}
        return queueMenuDiagnostics(${JSON.stringify(normalizedItemID)});
      })()`).catch(() => null);
      if (diagnostics) {
        console.error(`[codex] queue menu diagnostics item_id=${normalizedItemID} ${JSON.stringify(diagnostics)}`);
      }
      if (!Array.isArray(rows) || rows.length === 0) {
        throw new Error('control_target_stale: queue item menu has no readable entries');
      }
      const ids = rows.map((row) => String(row && row.optionId || '').trim());
      if (ids.some((id) => !id) || new Set(ids).size !== ids.length) {
        throw new Error('control_target_stale: queue item menu entries are not uniquely identifiable');
      }
      return rows;
    } finally {
      await this.closeVisibleMenus();
    }
  }

  async applyQueuedMessageMenuSession(itemID, optionID, expectedRows = []) {
    const normalizedItemID = String(itemID || '').trim();
    const normalizedOptionID = String(optionID || '').trim();
    if (!normalizedItemID || !normalizedOptionID) {
      throw new Error('control_target_stale: queue menu item and option are required');
    }
    const queueBefore = await this.queuedMessageState();
    const expectedContent = String(queueBefore && Array.isArray(queueBefore.items)
      ? queueBefore.items.find((item) => String(item && item.id || '').trim() === normalizedItemID)?.content || ''
      : '').trim();
    if (!expectedContent) throw new Error('control_target_stale: queue item content is unavailable');
    await this.openQueuedMessageMenu(normalizedItemID);
    try {
      const rows = await this.evaluate(`(() => {
        ${queueDOMHelpersSource()}
        return queueVisibleMenuRows(${JSON.stringify(normalizedItemID)});
      })()`);
      if (!sameQueueMenuRows(rows, expectedRows)) {
        throw new Error('control_target_stale: queue item menu structure changed');
      }
      const matches = (Array.isArray(rows) ? rows : []).filter((row) => row && row.optionId === normalizedOptionID && row.disabled !== true);
      if (matches.length !== 1) {
        throw new Error('control_target_stale: queue item menu entry is no longer uniquely available');
      }
      const isEditMessage = await this.evaluate(`(() => {
        ${queueDOMHelpersSource()}
        const elements = queueMenuActionElements(${JSON.stringify(normalizedItemID)});
        const target = elements.find((el, index) => queueRemoteActionDescriptor(el, 'item.menu', index)?.id === ${JSON.stringify(normalizedOptionID)});
        return Boolean(target && queueMenuIconIdentity(target) === 'edit_message');
      })()`);
      const target = `(() => {
        ${queueDOMHelpersSource()}
        const elements = queueMenuActionElements(${JSON.stringify(normalizedItemID)});
        const matches = elements.filter((el, index) => queueRemoteActionDescriptor(el, 'item.menu', index)?.id === ${JSON.stringify(normalizedOptionID)});
        const target = matches.length === 1 ? matches[0] : null;
        return target && !target.disabled && target.getAttribute('aria-disabled') !== 'true' ? target : null;
      })()`;
      try {
        await this.clickElement(target);
      } catch {
        throw new Error('control_target_stale: queue item menu entry disappeared before click');
      }
      if (isEditMessage) {
        const composerText = composerContainerElementExpression();
        await this.waitForControl(`(() => {
          ${queueDOMHelpersSource()}
          const queue = queueItemDescriptors();
          const composer = ${composerText};
          const text = String(composer && (composer.innerText || composer.textContent) || '').trim();
          return !queue.some((item) => item.id === ${JSON.stringify(normalizedItemID)})
            && text === ${JSON.stringify(expectedContent)};
        })()`, "queue item edit postcondition");
      }
    } finally {
      await this.closeVisibleMenus();
    }
    await sleep(160);
  }

  async executeQueuedMessageAction(actionID, itemID = '', threadID = '') {
    const normalizedActionID = String(actionID || '').trim();
    const normalizedItemID = String(itemID || '').trim();
    if (!normalizedActionID) throw new Error('control_target_stale: queue action is required');
    // 取点击坐标时再次核对前台、条目、动作指纹及可用性。条目已消费时绝不点击相邻行。
    const target = `(() => {
      ${queueDOMHelpersSource()}
      const actionID = ${JSON.stringify(normalizedActionID)};
      const itemID = ${JSON.stringify(normalizedItemID)};
      const elements = itemID ? queueDirectActionElements(itemID) : queueLevelActionElements();
      const matches = elements.filter((el, index) => {
        const action = queueRemoteActionDescriptor(el, itemID ? 'item.direct' : 'queue', index);
        return action && action.id === actionID && action.available;
      });
      if (matches.length !== 1) return null;
      const button = matches[0];
      button.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
      const rect = button.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return hit && button.contains(hit) ? button : null;
    })()`;
    try {
      await this.clickComposerOrQueueElement(foregroundScopedExpression(target, threadID), threadID);
    } catch (error) {
      if (error.message !== "CDP target element not found") throw error;
      throw new Error('control_target_stale: queue action is no longer present in the current desktop UI');
    }
    await sleep(160);
  }

  async currentThreadId() {
    await this.ensureReady();
    return this.evaluate(foregroundThreadIdExpression()).catch(() => "");
  }

  async isThreadSelected(threadId) {
    const normalized = String(threadId || "").trim();
    if (!normalized) return false;
    const current = String(await this.currentThreadId()).trim();
    return current === normalized || current.endsWith(`:${normalized}`);
  }

  async assertForegroundThread(threadID) {
    if (threadID && !await this.evaluate(foregroundScopedExpression("true", threadID))) {
      throw new Error("control_target_stale: Codex 桌面已切换会话。");
    }
  }

  async projectIdForCwd(cwd) {
    const normalizedCwd = String(cwd || "").trim();
    if (!normalizedCwd) {
      throw new Error("codex project cwd required");
    }
    const projectId = await this.evaluate(`(() => {
      const requestedCwd = ${JSON.stringify(normalizedCwd)};
      ${projectDataSearchSource()}
      for (const row of document.querySelectorAll('[data-app-action-sidebar-project-row]')) {
        const propsKey = Object.keys(row).find((key) => key.startsWith('__reactProps$'));
        const projectId = propsKey ? findExactProject(row[propsKey], requestedCwd) : null;
        if (projectId) return projectId;
      }
      return '';
    })()`);
    const normalizedProjectId = String(projectId || "").trim();
    if (!normalizedProjectId) {
      throw new Error(`codex_project_not_visible_for_cwd: ${normalizedCwd}`);
    }
    return normalizedProjectId;
  }

  async ensureProjectExpanded(projectId, { forCreation = false, forSelection = false } = {}) {
    const normalized = String(projectId || "").trim();
    if (!normalized) {
      return { expanded: false, reason: "project_id_missing" };
    }
    const rowScript = `(() => document.querySelector('[data-app-action-sidebar-project-id=${JSON.stringify(normalized)}]'))()`;
    let projectVisible = await this.evaluate(visibleElementScript(rowScript)).catch(() => false);
    // If the project row is in the DOM but not visible (scrolled out of the sidebar viewport),
    // scroll it into view before giving up. Previously this branch returned silently, which left
    // non-foreground sessions unselectable because the thread row stayed off-screen.
    if (!projectVisible) {
      const scrolled = await this.evaluate(`(() => {
        const row = ${rowScript};
        if (!row) return false;
        try {
          row.scrollIntoView({ block: 'center', inline: 'nearest' });
        } catch {}
        const rect = row.getBoundingClientRect();
        return Boolean(rect && rect.width > 0 && rect.height > 0);
      })()`).catch(() => false);
      if (!scrolled) {
        return { expanded: false, reason: "project_row_not_visible" };
      }
      await sleep(120);
      projectVisible = true;
    }
    const expandScript = forSelection
      ? `(${projectSelectionToggle.toString()})(${JSON.stringify(normalized)}, true)`
      : `(() => {
        const row = ${rowScript};
        if (!row || row.getAttribute('data-app-action-sidebar-project-collapsed') !== 'true') return null;
        // Desktop 26.1218 on macOS and Windows also exposes aria-expanded on the actions popup.
        return row.querySelector('button[aria-expanded]${forCreation && (process.platform === "darwin" || process.platform === "win32") ? ":not([aria-haspopup])" : ""}');
      })()`;
    const needsExpand = await this.evaluate(visibleElementScript(expandScript)).catch(() => false);
    if (forSelection && !needsExpand && await this.evaluate(`(() => {
      const row = ${rowScript};
      return !row || row.getAttribute('data-app-action-sidebar-project-collapsed') === 'true';
    })()`)) return { expanded: false, reason: "project_toggle_unavailable" };
    if (needsExpand) {
      if (forSelection) await this.clickDomElement(expandScript);
      else await this.clickElement(expandScript);
      await sleep(180);
    }
    return { expanded: true, alreadyExpanded: !needsExpand };
  }

  // Clicking the sidebar row keeps the workspace mounted (composer, model and
  // approval controls), unlike the protocol deep link which activates the app
  // through the OS handler and can leave the workspace without its composer.
  async clickSidebarThreadRow(threadId, from = "") {
    const normalized = String(threadId || "").trim();
    if (!normalized) {
      return false;
    }
    if (this.hostConnection) {
      const selected = await this.navigateSharedThread(normalized, from);
      if (selected === "codex_thread_not_visible") return false;
      if (SHARED_SWITCH_FAILURES.has(selected)) throw managed.failure(selected);
      return selected === normalized || selected?.endsWith(":" + normalized);
    }
    const rowScript = `(() => {
      const target = ${JSON.stringify(normalized)};
      const rows = [...document.querySelectorAll('[data-app-action-sidebar-thread-row]')];
      const row = rows.find((el) => {
        const value = el.getAttribute('data-app-action-sidebar-thread-id') || '';
        return value === target || value.endsWith(':' + target);
      });
      if (!row) return null;
      try { row.scrollIntoView({ block: 'center', inline: 'nearest' }); } catch {}
      return row;
    })()`;
    const visible = await this.evaluate(visibleElementScript(rowScript)).catch(() => false);
    if (!visible) {
      return false;
    }
    await this.clickDomElement(rowScript);
    await sleep(160);
    return true;
  }

  async selectThread(threadId, cwd = "", { explicitSelection = false, draftFingerprint = "" } = {}) {
    const normalized = String(threadId || "").trim();
    if (!normalized) {
      throw new Error("Codex thread id required");
    }
    await this.ensureReady();
    if (await this.isThreadSelected(normalized)) {
      return { selected: true, alreadySelected: true };
    }
    const selectStartedAt = Date.now();
    // The sidebar row click is the Windows recovery path: the protocol deep
    // link activates the app through the OS handler there and can leave the
    // workspace without its composer. Other platforms keep the deep link.
    const context = this.options?.getDesktopContext?.();
    managed.check(context);
    const shared = Boolean(context?.connection || this.hostConnection);
    const requireWindowScopedSelect = shared || process.platform === "win32" || Boolean(this.pageTarget && legacyLease());
    let from = "";
    if (explicitSelection && this.hostConnection && process.platform === "darwin") {
      from = await this.currentThreadId();
      if (!from && draftFingerprint) from = { draftFingerprint };
    }
    const clickRow = () => {
      const pending = this.clickSidebarThreadRow(normalized, from);
      return shared ? pending : pending.catch(() => false);
    };
    let clicked = requireWindowScopedSelect && await clickRow();
    if (!clicked && requireWindowScopedSelect && cwd) {
      // Collapsed projects do not render their thread rows; expand the owning
      // project before giving up on the in-page switch.
      clicked = Boolean(await this.withExpandedThreadProject(cwd, clickRow));
    }
    if (clicked) {
      const clickedDeadline = Date.now() + THREAD_SELECTION_TIMEOUT_MS;
      while (Date.now() < clickedDeadline) {
        if (await this.isThreadSelected(normalized)) {
          try { console.error(`[codex] selectThread costMs=${Date.now() - selectStartedAt} thread_id=${normalized} via=sidebar`); } catch {}
          await sleep(120);
          return { selected: true, alreadySelected: false };
        }
        await sleep(200);
      }
    }
    if (requireWindowScopedSelect) {
      // The protocol deep link activates Codex through the OS handler on
      // Windows and can leave the workspace mounted without its composer, so
      // never fall back to it there: report a normal control failure and let
      // the caller retry instead of corrupting the desktop surface.
      console.error(`[codex] selectThread incomplete thread_id=${normalized} reason=thread_row_not_visible`);
      return { selected: false, alreadySelected: false, reason: "thread_row_not_visible" };
    }
    try {
      await this.openThreadByDeepLink(normalized, THREAD_SELECTION_TIMEOUT_MS);
    } catch (error) {
      const message = String(error && error.message ? error.message : error || "");
      if (/deep link select timeout|CDP wait timed out/i.test(message)) {
        console.error(`[codex] selectThread incomplete thread_id=${normalized} reason=thread_row_not_visible`);
        return { selected: false, alreadySelected: false, reason: "thread_row_not_visible" };
      }
      throw error;
    }
    try {
      console.error(`[codex] selectThread costMs=${Date.now() - selectStartedAt} thread_id=${normalized}`);
    } catch {}
    await sleep(120);
    return { selected: true, alreadySelected: false };
  }

  async openThreadByDeepLink(threadId, timeoutMs = THREAD_SELECTION_TIMEOUT_MS) {
    const normalized = String(threadId || "").trim();
    if (!normalized) {
      throw new Error("Codex thread id required for deep link");
    }
    const url = `codex://threads/${normalized}`;
    await new Promise((resolve, reject) => {
      const fail = (err) => reject(new Error(`deep link open failed: ${err.message}`));
      // stdio stays detached: the URI handler and Codex Desktop must not inherit
      // our pipes. On Windows `cmd /c start` never exits while the AppX
      // activation runs, so use the URL handler entry point instead.
      let child;
      if (process.platform === "win32") {
        child = spawn("rundll32.exe", ["url.dll,FileProtocolHandler", url], { windowsHide: true, stdio: "ignore" });
      } else if (process.platform === "linux") {
        child = spawn("xdg-open", [url], { stdio: "ignore" });
      } else {
        child = spawn("/usr/bin/open", [url], { stdio: "ignore" });
      }
      child.once("error", fail);
      child.once("exit", () => resolve());
    });
    const selectionTimeoutMs = Math.max(0, Number(timeoutMs) || THREAD_SELECTION_TIMEOUT_MS);
    const deadline = Date.now() + selectionTimeoutMs;
    while (Date.now() < deadline) {
      const current = await this.currentThreadId().catch(() => "");
      if (current === normalized || current.endsWith(`:${normalized}`)) {
        return;
      }
      await sleep(200);
    }
    throw new Error(`deep link select timeout after ${selectionTimeoutMs}ms: ${normalized}`);
  }

  async threadPinned(threadId) {
    const normalized = String(threadId || "").trim();
    if (!normalized) {
      return false;
    }
    return this.evaluate(`(() => {
      const row = [...document.querySelectorAll('[data-app-action-sidebar-thread-row]')].find((el) => {
        const value = el.getAttribute('data-app-action-sidebar-thread-id') || '';
        return value === ${JSON.stringify(normalized)} || value.endsWith(':' + ${JSON.stringify(normalized)});
      });
      return row ? (row.getAttribute('data-app-action-sidebar-thread-pinned') === 'true') : false;
    })()`).catch(() => false);
  }

  async startNewProjectlessThread() {
    await this.ensureReady();
    const script = `(() => {
      const visible = (element) => {
        const rect = element && element.getBoundingClientRect();
        return Boolean(rect && rect.width > 0 && rect.height > 0);
      };
      const enabled = (element) => Boolean(
        element && !element.disabled && element.getAttribute('aria-disabled') !== 'true',
      );
      const fiberFor = (element) => {
        const key = element && Object.keys(element).find((name) => name.startsWith('__reactFiber$'));
        return key ? element[key] : null;
      };
      const hooksHaveStartNewConversation = (fiber) => {
        const seen = new WeakSet();
        const contains = (value) => {
          if (value === null || value === undefined) return false;
          if (typeof value === 'function') return String(value).includes('startNewConversation');
          if (typeof value !== 'object' || seen.has(value)) return false;
          seen.add(value);
          return Object.values(value).some(contains);
        };
        for (let hook = fiber.memoizedState, depth = 0; hook && depth < 64; hook = hook.next, depth += 1) {
          if (contains(hook.memoizedState)) return true;
        }
        return false;
      };
      const isGlobalNewThreadButton = (element) => {
        for (let fiber = fiberFor(element), depth = 0; fiber && depth < 32; fiber = fiber.return, depth += 1) {
          const props = fiber.memoizedProps;
          if (props
            && Object.prototype.hasOwnProperty.call(props, 'homeComposerMode')
            // Codex Desktop renamed this boolean in 151.0.7922.170. Both
            // variants describe the same global sidebar action; require the
            // startNewConversation owner as well before accepting it.
            && (Object.prototype.hasOwnProperty.call(props, 'showQuickChatButton')
              || Object.prototype.hasOwnProperty.call(props, 'quickChatEnabled'))
            && hooksHaveStartNewConversation(fiber)) return true;
        }
        return false;
      };
      const candidates = [...document.querySelectorAll('button, [role="button"]')]
        .filter(visible)
        .filter(enabled)
        // The quick-chat trailing action is wrapped by its own tooltip and
        // shares the global startNewConversation Fiber owner in Desktop 154.
        // Keep the main sidebar action and exclude tooltip-trigger actions.
        .filter((element) => !element.closest('[aria-describedby]'))
        .filter(isGlobalNewThreadButton);
      return candidates.length === 1 ? candidates[0] : null;
    })()`;
    await this.waitFor(visibleElementScript(script), DEFAULT_ACTION_TIMEOUT_MS);
    await this.clickDomElement(script);
    await sleep(180);
    await sleep(260);
  }

  async startNewThreadInProject(cwd) {
    const normalized = String(cwd || "").trim();
    if (!normalized) {
      return this.startNewProjectlessThread();
    }
    await this.ensureReady();
    return this.withDiscoveredCreationProject(normalized, projectId => this.startNewThreadInResolvedProject(projectId, normalized));
  }

  async withDiscoveredCreationProject(cwd, create) {
    const host = this.hostConnection, socket = this.ws, page = this.pageTarget;
    const samePage = () => host === this.hostConnection && socket === this.ws && page === this.pageTarget;
    const missing = error => String(error?.message || '') === `codex_project_not_visible_for_cwd: ${cwd}`;
    let initialError = new Error(`codex_project_not_visible_for_cwd: ${cwd}`), projectId;
    try {
      projectId = await this.projectIdForCwd(cwd);
    } catch (error) {
      if (process.platform !== 'darwin' || !missing(error)) throw error;
      initialError = error;
    }
    if (process.platform !== 'darwin') return create(projectId);
    const key = '__prismCreationSidebar_' + crypto.randomUUID();
    const find = async () => {
      if (!samePage()) throw new Error('control_target_stale: Codex desktop page changed during project discovery');
      try {
        const resolved = await this.projectIdForCwd(cwd);
        if (!samePage()) throw new Error('control_target_stale: Codex desktop page changed during project discovery');
        return resolved;
      }
      catch (error) { if (!missing(error)) throw error; return ''; }
    };
    let restoreNeeded = false;
    try {
      if (!samePage()) throw new Error('control_target_stale: Codex desktop page changed during project discovery');
      restoreNeeded = true; // A thrown click can still have opened the sidebar.
      const changed = await this.evaluate(`(${toggleCreationSidebar.toString()})(${JSON.stringify(key)})`);
      restoreNeeded = Boolean(changed);
      if (!samePage()) throw new Error('control_target_stale: Codex desktop page changed during project discovery');
      if (projectId && !changed) return await create(projectId);
      // Opening may temporarily unmount retained rows. Always resolve again
      // after our change; an already-open sidebar also gets a bounded retry.
      for (let attempt = 0; attempt < 10; attempt += 1) {
        await sleep(100);
        projectId = await find();
        if (projectId) return await create(projectId);
      }
      throw initialError;
    } finally {
      if (restoreNeeded && samePage()) await this.evaluate(`(${toggleCreationSidebar.toString()})(${JSON.stringify(key)}, true)`)
        .catch(() => console.error('[codex] 未能恢复新建会话侧边栏状态'));
    }
  }

  async startNewThreadInResolvedProject(projectId, normalized) {
    const rowScript = `(() => document.querySelector('[data-app-action-sidebar-project-id=${JSON.stringify(projectId)}]'))()`;
    const toggleSection = (restoreHeading = "") => this.evaluate(
      `(${toggleProjectSection.toString()})(${JSON.stringify(projectId)}, ${JSON.stringify(restoreHeading)})`,
    );
    const host = this.hostConnection, socket = this.ws, page = this.pageTarget;
    const opened = process.platform === "darwin" && await toggleSection();
    try {
      if (opened) await this.waitFor(visibleElementScript(rowScript), DEFAULT_ACTION_TIMEOUT_MS, 50);
      await this.clickProjectNewThread(projectId, normalized, rowScript);
    } finally {
      // 新建草稿和发送首条消息是两次独立请求，用户也可能放弃草稿。在本次操作内恢复。
      if (opened && host === this.hostConnection && socket === this.ws && page === this.pageTarget) {
        try {
          await toggleSection(opened);
        } catch {
          console.error("[codex] 未能恢复项目分组折叠状态");
        }
      }
    }
  }

  async clickProjectNewThread(projectId, normalized, rowScript) {
    const expansion = await this.ensureProjectExpanded(projectId, { forCreation: true });
    if (!expansion || expansion.expanded !== true) {
      throw new Error(`codex_project_row_not_visible: ${projectId}`);
    }
    await this.waitFor(visibleElementScript(rowScript), DEFAULT_ACTION_TIMEOUT_MS);
    const newThreadScript = `(() => {
      const expectedProjectID = ${JSON.stringify(projectId)};
      const requestedCwd = ${JSON.stringify(normalized)};
      const visible = (element) => {
        const rect = element && element.getBoundingClientRect();
        return Boolean(rect && rect.width > 0 && rect.height > 0);
      };
      const enabled = (element) => Boolean(
        element && !element.disabled && element.getAttribute('aria-disabled') !== 'true',
      );
      const fiberFor = (element) => {
        const key = element && Object.keys(element).find((name) => name.startsWith('__reactFiber$'));
        return key ? element[key] : null;
      };
      ${projectDataSearchSource()}
      const hasExactProject = (value) => Boolean(findExactProject(value, requestedCwd, expectedProjectID));
      const isProjectNewThreadButton = (element) => {
        let projectMatched = false;
        let startActionMatched = false;
        for (let fiber = fiberFor(element), depth = 0; fiber && depth < 18; fiber = fiber.return, depth += 1) {
          const props = fiber.memoizedProps;
          if (!props || typeof props !== 'object') continue;
          const exact = hasExactProject(props);
          projectMatched ||= exact;
          startActionMatched ||= props.canStartNewThread === true && typeof props.onStartNewThread === 'function';
          // Desktop 26.1218 on macOS and Windows replaced the boolean with a nullable
          // reason. Match the exact project's own label, never a translation.
          if (${process.platform === "darwin" || process.platform === "win32"} && exact && typeof props.onStartNewThread === 'function'
            && !Object.hasOwn(props, 'canStartNewThread') && props.newThreadDisabledReason === null
            && typeof props.newThreadLabel === 'string' && props.newThreadLabel.trim()
            && props.newThreadLabel === element.getAttribute('aria-label')) return true;
        }
        return projectMatched && startActionMatched;
      };
      const projectRow = document.querySelector('[data-app-action-sidebar-project-id=' + JSON.stringify(expectedProjectID) + ']');
      if (!projectRow) return null;
      const candidates = [...projectRow.querySelectorAll('button, [role="button"]')]
        .filter(visible)
        .filter(enabled)
        // The project action menu and the new-thread action share the same
        // project Fiber owner. The menu is the only candidate that declares
        // a popup, so exclude it without relying on a localized aria-label.
        .filter((element) => !element.hasAttribute('aria-haspopup'))
        .filter(isProjectNewThreadButton);
      return candidates.length === 1 ? candidates[0] : null;
    })()`;
    await this.waitFor(visibleElementScript(newThreadScript), DEFAULT_ACTION_TIMEOUT_MS);
    await this.clickDomElement(newThreadScript);
    await sleep(260);
  }

  async waitForFreshDraft(previousThreadId, timeoutMs = DEFAULT_ACTION_TIMEOUT_MS) {
    const previous = String(previousThreadId || "").trim();
    await this.waitFor(`(() => {
      const normalizeThreadId = (value) => {
        const text = String(value || '').trim();
        const match = text.match(/(^|:)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i);
        return match && match[2] ? match[2] : text;
      };
      const composer = ${composerContainerElementExpression()};
      if (!composer) return false;
      const rect = composer.getBoundingClientRect();
      if (!rect || rect.width <= 0 || rect.height <= 0 || composer.getAttribute('aria-disabled') === 'true') return false;
      const current = ${foregroundThreadIdExpression()};
      return current !== ${JSON.stringify(previous)};
    })()`, timeoutMs, 100);
  }

  async clickComposerTarget(kind, script, draftFingerprint = "") {
    const draft = this.hostConnection && CLIENT_DRAFT_ID.test(draftFingerprint) ? draftFingerprint : "";
    if (process.platform !== "darwin" || (kind === "draft" && !draft) || await this.evaluate("document.hidden") !== true) {
      await this.clickElement(script);
      return false;
    }
    if (!["permission", "intelligence", "draft"].includes(kind) || this.hiddenComposerClickPending) {
      throw new Error("control_target_stale: composer click unavailable");
    }
    this.hiddenComposerClickPending = true;
    try {
      const host = this.hostConnection, socket = this.ws, page = this.pageTarget;
      const key = "__prismComposerClick_" + crypto.randomUUID();
      const snapshot = validate => this.evaluate(hiddenComposerClickExpression(kind, key, validate, draft, script));
      const point = await snapshot(false);
      if (!point) throw new Error("control_target_stale: composer target unavailable");
      if (point.useOrdinaryClick) {
        await this.clickElement(script);
        return false;
      }
      const current = await snapshot(true);
      if (!current || current.x !== point.x || current.y !== point.y
        || this.hostConnection !== host || this.ws !== socket || this.pageTarget !== page) {
        throw new Error("control_target_stale: composer target changed");
      }
      // Use the guarded transport; never replay a dispatched press on failure.
      for (const type of ["mousePressed", "mouseReleased"]) {
        await this.send("Input.dispatchMouseEvent", { type, x: point.x, y: point.y, button: "left", clickCount: 1 });
      }
      return true;
    } finally {
      this.hiddenComposerClickPending = false;
    }
  }

  async openPermissionMenu(draftFingerprint = "") {
    await this.ensureReady();
    await this.closeVisibleMenus();
    const script = `(() => ${visibleDesktopElementExpression('[data-composer-navigation-target="permissions"]')})()`;
    await this.clickComposerTarget("permission", script, draftFingerprint);
    await this.waitFor(`(${visiblePermissionMenuRowsExpression()}).length > 0`, DEFAULT_ACTION_TIMEOUT_MS);
  }

  async openIntelligenceMenu(draftFingerprint = "") {
    await this.ensureReady();
    const script = `(() => ${intelligenceTriggerElementExpression()})()`;
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await this.closeVisibleMenus();
      const dispatchedHiddenClick = await this.clickComposerTarget("intelligence", script, draftFingerprint);
      try {
        await this.waitFor(`(() => {
          const trigger = ${intelligenceTriggerElementExpression()};
          if (!trigger || trigger.getAttribute('aria-expanded') !== 'true') return false;
          const visible = (el) => {
            const rect = el && el.getBoundingClientRect();
            return Boolean(rect && rect.width > 0 && rect.height > 0);
          };
          return [...document.querySelectorAll('[role="menu"]')].some((menu) =>
            visible(menu) && menu.getAttribute('aria-labelledby')
          );
        })()`, DEFAULT_ACTION_TIMEOUT_MS, 100);
        return;
      } catch (err) {
        if (dispatchedHiddenClick) throw err;
        lastError = err;
        await sleep(180);
      }
    }
    throw lastError || new Error("Codex intelligence menu did not open");
  }

  async intelligenceRootControls() {
    const controls = await this.evaluate(intelligenceRootControlsExpression());
    return Array.isArray(controls) ? controls : [];
  }

  async openIntelligenceControl(controlID) {
    const requestedControlID = String(controlID || "").trim();
    if (!requestedControlID) {
      throw new Error("control_target_stale: control_id is required");
    }
    await this.openIntelligenceMenu();
    const controls = await this.intelligenceRootControls();
    const matches = controls.filter((control) => control && control.controlId === requestedControlID);
    if (matches.length !== 1) {
      throw new Error("control_target_stale: intelligence control is not present in the current desktop menu");
    }
    const target = matches[0];
    const script = `(() => {
      const visible = (el) => {
        const rect = el && el.getBoundingClientRect();
        return Boolean(rect && rect.width > 0 && rect.height > 0);
      };
      const isRootRow = (el, menu) => el.closest('[role="menu"]') === menu &&
        ['menuitem', 'menuitemradio', 'menuitemcheckbox'].includes(String(el.getAttribute('role') || '').toLowerCase()) &&
        el.getAttribute('aria-haspopup') === 'menu' && el.hasAttribute('aria-controls');
      const roots = [...document.querySelectorAll('[role="menu"]')].filter((menu) =>
        visible(menu) && [...menu.querySelectorAll('[role]')].some((el) => isRootRow(el, menu))
      );
      if (roots.length !== 1) return null;
      const root = roots[0];
      return [...root.querySelectorAll('[role]')]
        .filter((el) => isRootRow(el, root))
        .filter(visible)
        .find((el) => String(el.getAttribute('aria-controls') || '').trim() === ${JSON.stringify(target.submenuId)} && String(el.id || '').trim() === ${JSON.stringify(target.triggerId)}) || null;
    })()`;
    // The top-level intelligence trigger accepts a native CDP click, while
    // Radix opens its child menu only after the pointer sequence reaches this
    // exact ARIA-linked root element.
    await this.dispatchDomPointerClick(script);
    await this.waitFor(`(${intelligenceSubmenuRowsExpression(requestedControlID)}).length > 0`, DEFAULT_ACTION_TIMEOUT_MS, 100);
  }

  async listIntelligenceControlOptions(controlID, keepOpen = false) {
    await this.openIntelligenceControl(controlID);
    try {
      const rows = await this.evaluate(intelligenceSubmenuRowsExpression(controlID));
      if (!Array.isArray(rows) || !rows.length) {
        throw new Error("control_target_stale: intelligence submenu is not readable");
      }
      return rows;
    } finally {
      if (!keepOpen) await this.closeVisibleMenus();
    }
  }

  // Codex renders model and reasoning as sibling roots below one combined
  // trigger. The closed trigger has no independently addressable roots, so a
  // user-initiated menu session discovers the roots and their native rows
  // together. Each child read deliberately reopens the root menu: this keeps
  // the result independent of Radix hover and focus behaviour.
  async listIntelligenceMenuGroups(draftFingerprint = "") {
    await this.openIntelligenceMenu(draftFingerprint);
    let controls;
    let flatRows = [];
    let effortRows = [];
    try {
      controls = await this.intelligenceRootControls();
      if (!Array.isArray(controls) || controls.length === 0) {
        effortRows = await this.reasoningEffortRows();
        flatRows = await this.evaluate(flatIntelligenceMenuRowsExpression());
      }
    } finally {
      await this.closeVisibleMenus();
    }
    if (!Array.isArray(controls) || !controls.length) {
      const flatGroup = flatIntelligenceModelGroup(flatRows);
      if (!flatGroup) throw new Error("control_target_stale: intelligence menu has no readable groups");
      return effortRows.length
        ? [flatGroup, { control_id: EFFORT_CONTROL_ID, label: "推理强度", rows: effortRows }]
        : [flatGroup];
    }
    const groups = [];
    for (const control of controls) {
      const controlID = String(control && control.controlId || "").trim();
      const label = String(control && control.text || "").replace(/\s+/g, " ").trim();
      if (!controlID || !label) {
        throw new Error("control_target_stale: intelligence menu group is not uniquely identifiable");
      }
      const rows = await this.listIntelligenceControlOptions(controlID);
      groups.push({ control_id: controlID, label, rows });
    }
    return groups;
  }

  // Reasoning effort lives in a native slider row inside the intelligence
  // menu. Native power selections provide the real effort names and lock
  // state; older Desktop builds fall back to the accessibility announcement.
  async readReasoningEffortFacts() {
    return this.evaluate(reasoningSliderFactsExpression());
  }

  async reasoningEffortRows() {
    return reasoningEffortRowsFromFacts(await this.readReasoningEffortFacts());
  }

  async openReasoningSlider() {
    await this.openIntelligenceMenu();
    await this.waitFor(`(() => {
      const facts = ${reasoningSliderFactsExpression()};
      return Boolean(facts && facts.total > 0 && facts.index >= 0);
    })()`, DEFAULT_ACTION_TIMEOUT_MS, 120);
  }

  async listReasoningEffortOptions(keepOpen = false) {
    await this.openReasoningSlider();
    try {
      const rows = await this.reasoningEffortRows();
      if (!rows.length) {
        throw new Error("control_target_stale: reasoning effort slider is not readable");
      }
      return rows;
    } finally {
      if (!keepOpen) await this.closeVisibleMenus();
    }
  }

  async reasoningSliderKey(key, code, windowsVirtualKeyCode) {
    await this.send("Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      key,
      code,
      windowsVirtualKeyCode,
      nativeVirtualKeyCode: windowsVirtualKeyCode,
    });
    await this.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key,
      code,
      windowsVirtualKeyCode,
      nativeVirtualKeyCode: windowsVirtualKeyCode,
    });
  }

  async applyReasoningEffortIndex(optionID = "", expectedRows = []) {
    const requestedOptionID = String(optionID || "").trim();
    await this.openReasoningSlider();
    try {
      const rows = await this.reasoningEffortRows();
      if (!sameComposerMenuRows(rows, expectedRows)) {
        throw new Error("control_target_stale: reasoning effort slider structure changed");
      }
      const matches = rows.filter((row) => row && row.optionId === requestedOptionID && !row.disabled);
      if (matches.length !== 1) {
        throw new Error("control_target_stale: reasoning effort option is not uniquely present in the current desktop menu");
      }
      const targetIndex = Number(matches[0].index);
      const before = await this.readReasoningEffortFacts();
      const stepKey = targetIndex >= before.index
        ? { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 }
        : { key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 };
      for (let step = 0; step < Math.abs(targetIndex - before.index); step += 1) {
        await this.reasoningSliderKey(stepKey.key, stepKey.code, stepKey.windowsVirtualKeyCode);
        await sleep(140);
      }
      const deadline = Date.now() + 2000;
      let facts = null;
      do {
        facts = await this.readReasoningEffortFacts();
        if (facts && facts.index === targetIndex) break;
        await sleep(120);
      } while (Date.now() < deadline);
      if (!facts || facts.index !== targetIndex) {
        throw new Error("control_target_stale: reasoning effort slider did not reach the requested level");
      }
      return { index: facts.index, total: facts.total, label: facts.label, effort_value: facts.effortValue };
    } finally {
      await this.closeVisibleMenus();
    }
  }

  async conversationHeaderMenuAvailable() {
    await this.ensureReady();
    return this.evaluate(conversationHeaderMenuAvailableExpression()).catch(() => false);
  }

  async dispatchDomPointerClick(elementExpr) {
    const result = await this.evaluate(`(() => {
      const target = (${elementExpr});
      if (!target) return false;
      const rect = target.getBoundingClientRect();
      if (!rect || rect.width <= 0 || rect.height <= 0) return false;
      if (target.disabled || target.getAttribute('aria-disabled') === 'true') return false;
      target.focus && target.focus();
      const pointer = { bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse', button: 0, buttons: 1 };
      const down = { bubbles: true, cancelable: true, button: 0, buttons: 1 };
      const up = { bubbles: true, cancelable: true, button: 0, buttons: 0 };
      try { target.dispatchEvent(new PointerEvent('pointerdown', pointer)); } catch {}
      try { target.dispatchEvent(new MouseEvent('mousedown', down)); } catch {}
      try { target.dispatchEvent(new PointerEvent('pointerup', { ...pointer, buttons: 0 })); } catch {}
      try { target.dispatchEvent(new MouseEvent('mouseup', up)); } catch {}
      try { target.dispatchEvent(new MouseEvent('click', up)); } catch {}
      return true;
    })()`);
    if (!result) {
      throw new Error("CDP DOM target element not found or unavailable");
    }
  }

  async openConversationHeaderMenu() {
    await this.ensureReady();
    await this.closeVisibleMenus();
    const candidateIDs = await this.evaluate(conversationHeaderMenuCandidateIDsExpression());
    if (!Array.isArray(candidateIDs) || !candidateIDs.length) {
      throw new Error("control_target_stale: conversation menu trigger is unavailable");
    }
    const remoteSafeCandidateIDs = [];
    for (const candidateID of candidateIDs) {
      const triggerID = String(candidateID || '').trim();
      if (!triggerID) continue;
      await this.closeVisibleMenus();
      const target = `(() => {
        ${conversationHeaderMenuHelpersSource()}
        return prismHeaderTrigger(${JSON.stringify(triggerID)});
      })()`;
      try {
        await this.dispatchDomPointerClick(target);
        await this.waitFor(conversationHeaderMenuVisibleExpression(triggerID), DEFAULT_ACTION_TIMEOUT_MS, 100);
        const rows = await this.evaluate(conversationHeaderMenuRowsExpression(triggerID));
        if (Array.isArray(rows) && rows.length) remoteSafeCandidateIDs.push(triggerID);
      } catch {
        // A Header can also own run-location or other desktop-only menus.
        // They are not conversation actions unless this exact opening exposes
        // at least one row that passed the handler-side-effect filter.
      }
      await this.closeVisibleMenus();
    }
    if (remoteSafeCandidateIDs.length !== 1) {
      throw new Error("control_target_stale: conversation menu owner is not uniquely identifiable");
    }
    const triggerID = remoteSafeCandidateIDs[0];
    const target = `(() => {
      ${conversationHeaderMenuHelpersSource()}
      return prismHeaderTrigger(${JSON.stringify(triggerID)});
    })()`;
    await this.dispatchDomPointerClick(target);
    await this.waitFor(conversationHeaderMenuVisibleExpression(triggerID), DEFAULT_ACTION_TIMEOUT_MS, 100);
    const rows = await this.evaluate(conversationHeaderMenuRowsExpression(triggerID));
    if (!Array.isArray(rows) || !rows.length) {
      await this.closeVisibleMenus();
      throw new Error("control_target_stale: conversation menu changed before apply");
    }
    return triggerID;
  }

  async describeConversationHeaderMenu(keepOpen = false) {
    const triggerID = await this.openConversationHeaderMenu();
    try {
      const rows = await this.evaluate(conversationHeaderMenuRowsExpression(triggerID));
      if (!Array.isArray(rows) || !rows.length) {
        throw new Error("control_target_stale: conversation menu has no remote-safe entries");
      }
      return rows;
    } finally {
      if (!keepOpen) await this.closeVisibleMenus();
    }
  }

  async applyConversationHeaderMenuSession(optionID, expectedRows = []) {
    const targetOptionID = String(optionID || "").trim();
    const expected = Array.isArray(expectedRows) ? expectedRows : [];
    const triggerID = await this.openConversationHeaderMenu();
    let surface = null;
    try {
      const rows = await this.evaluate(conversationHeaderMenuRowsExpression(triggerID));
      if (!sameConversationHeaderMenuRows(rows, expected)) {
        throw new Error("control_target_stale: conversation menu structure changed");
      }
      const matches = rows.filter((row) => row && row.optionId === targetOptionID && !row.disabled);
      if (matches.length !== 1) {
        throw new Error("control_target_stale: conversation menu entry is no longer uniquely available");
      }
      const target = `(() => {
        ${conversationHeaderMenuHelpersSource()}
        const menu = prismHeaderMenu(${JSON.stringify(triggerID)});
        if (!menu) return null;
        const matches = [...menu.querySelectorAll('[role="menuitem"]')]
          .filter(prismHeaderVisible)
          .filter((el) => !el.hasAttribute('aria-haspopup'))
          .filter((el) => {
            const source = prismHeaderHandlerSource(el);
            const label = prismHeaderText(el);
            const stableTarget = prismHeaderStableTarget(el);
            const disabled = el.getAttribute('aria-disabled') === 'true' || el.hasAttribute('disabled');
            const remoteSafe = new Set([
              'rename-thread', 'pin-thread', 'unpin-thread', 'archive-thread', 'unarchive-thread', 'delete-thread',
            ]).has(String(stableTarget.reactKey || ''));
            return source && label && !disabled && remoteSafe && !prismHeaderDesktopOnly(source) &&
              prismHeaderEntryOptionID(source, stableTarget) === ${JSON.stringify(targetOptionID)};
          });
        return matches.length === 1 ? matches[0] : null;
      })()`;
      // Radix requires pointer events to open its Header trigger, but its
      // menu rows invoke the semantic onSelect callback from native click.
      await this.clickDomElement(target);
      await sleep(180);
      surface = await this.readInteractiveSurface();
    } finally {
      if (!surface) await this.closeVisibleMenus();
    }
    return { surface };
  }

  // Menu sessions are explicit user actions, but their temporary Desktop
  // popover is an implementation detail of the remote picker. Keep it
  // mounted and clickable for the DOM/ARIA operation while making it visually
  // transparent, then always remove the one-shot style before returning.
  async withTransparentNativeMenus(callback) {
    const styleID = `prism-menu-session-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    await this.evaluate(`(() => {
      const style = document.createElement('style');
      style.id = ${JSON.stringify(styleID)};
      style.textContent = '[role="menu"], [role="listbox"] { opacity: 0 !important; }';
      document.head.appendChild(style);
      return true;
    })()`);
    try {
      return await callback();
    } finally {
      await this.evaluate(`(() => document.getElementById(${JSON.stringify(styleID)})?.remove())()`).catch(() => null);
    }
  }

  async selectPermissionOption(optionID) {
    const targetOptionID = String(optionID || "").trim();
    const rows = await this.evaluate(visiblePermissionMenuRowsExpression());
    const matches = rows.filter((row) => row && row.optionId === targetOptionID && !row.disabled);
    if (matches.length !== 1) {
      throw new Error("control_target_stale: permission option is not uniquely present in the current desktop menu");
    }
    const targetIndex = matches[0].index;
    const script = `(() => {
      const visible = (el) => {
        const rect = el && el.getBoundingClientRect();
        return Boolean(rect && rect.width > 0 && rect.height > 0);
      };
      const isMenuRow = (el) => ['menuitem', 'menuitemradio', 'menuitemcheckbox', 'option']
        .includes(String(el && el.getAttribute('role') || '').toLowerCase());
      const trigger = ${visibleDesktopElementExpression('[data-composer-navigation-target="permissions"]')};
      if (!trigger) return null;
      const menuID = String(trigger.getAttribute('aria-controls') || '').trim();
      const menus = [
        menuID ? document.getElementById(menuID) : null,
        ...[...document.querySelectorAll('[role="menu"]')].filter((menu) => String(menu.getAttribute('aria-labelledby') || '').trim() === String(trigger.id || '').trim()),
      ].filter((menu, index, all) => menu && visible(menu) && all.indexOf(menu) === index);
      if (menus.length !== 1) return null;
      return [...menus[0].querySelectorAll('[role]')]
        .filter((el) => isMenuRow(el) && el.closest('[role="menu"]') === menus[0])
        .filter(visible)[${Number(targetIndex)}] || null;
    })()`;
    await this.clickDomElement(script);
    await sleep(180);
  }

  async selectIntelligenceControlOption(controlID, optionID) {
    const targetControlID = String(controlID || "").trim();
    const targetOptionID = String(optionID || "").trim();
    const rows = await this.evaluate(intelligenceSubmenuRowsExpression(targetControlID));
    const matches = (Array.isArray(rows) ? rows : []).filter((row) => row && row.optionId === targetOptionID && !row.disabled);
    if (matches.length !== 1) {
      throw new Error("control_target_stale: intelligence option is not uniquely present in the current desktop menu");
    }
    const targetIndex = matches[0].index;
    const script = `(() => {
      const controlID = ${JSON.stringify(targetControlID)};
      const normalize = (value) => String(value || '').normalize('NFKC').replace(/\\s+/g, ' ').trim().toLocaleLowerCase();
      const fingerprint = (value) => {
        let hash = 0xcbf29ce484222325n;
        for (const char of normalize(value)) hash = BigInt.asUintN(64, (hash ^ BigInt(char.codePointAt(0))) * 0x100000001b3n);
        return hash.toString(16).padStart(16, '0');
      };
      const visible = (el) => {
        const rect = el && el.getBoundingClientRect();
        return Boolean(rect && rect.width > 0 && rect.height > 0);
      };
      const isRootRow = (el, menu) => el.closest('[role="menu"]') === menu &&
        ['menuitem', 'menuitemradio', 'menuitemcheckbox'].includes(String(el.getAttribute('role') || '').toLowerCase()) &&
        el.getAttribute('aria-haspopup') === 'menu' && el.hasAttribute('aria-controls');
      const isMenuRow = (el) => ['menuitem', 'menuitemradio', 'menuitemcheckbox', 'option']
        .includes(String(el && el.getAttribute('role') || '').toLowerCase());
      const trigger = ${intelligenceTriggerElementExpression()};
      if (!trigger) return null;
      const menus = [...document.querySelectorAll('[role="menu"]')].filter((menu) =>
        visible(menu) && [...menu.querySelectorAll('[role]')].some((el) => isRootRow(el, menu))
      );
      if (menus.length !== 1) return null;
      const root = menus[0];
      const roots = [...root.querySelectorAll('[role]')]
        .filter((el) => isRootRow(el, root))
        .filter(visible)
        .filter((el) => 'codex.intelligence:' + fingerprint(String(el.getAttribute('aria-label') || el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim()) === controlID);
      if (roots.length !== 1) return null;
      const control = roots[0];
      const menuID = String(control.getAttribute('aria-controls') || '').trim();
      const submenuMenus = [
        menuID ? document.getElementById(menuID) : null,
        ...[...document.querySelectorAll('[role="menu"]')].filter((menu) => String(menu.getAttribute('aria-labelledby') || '').trim() === String(control.id || '').trim()),
      ].filter((menu, index, all) => menu && visible(menu) && all.indexOf(menu) === index);
      if (submenuMenus.length !== 1) return null;
      return [...submenuMenus[0].querySelectorAll('[role]')]
        .filter((el) => isMenuRow(el) && el.closest('[role="menu"]') === submenuMenus[0])
        .filter(visible)[${Number(targetIndex)}] || null;
    })()`;
    await this.clickDomElement(script);
    await sleep(180);
  }

  // Reopens exactly one native composer menu, verifies the complete session
  // fingerprint supplied by the Plugin, then clicks its opaque option. This
  // is the execution half of Prism's short-lived menu-session contract.
  async applyInteractiveComposerMenuSession(controlID, optionID, expectedRows = []) {
    const normalizedControlID = String(controlID || "").trim();
    const expected = Array.isArray(expectedRows) ? expectedRows : [];
    if (normalizedControlID === "codex.permission") {
      await this.openPermissionMenu();
      let surface = null;
      try {
		const rows = await this.evaluate(visiblePermissionMenuRowsExpression());
		if (!sameComposerMenuRows(rows, expected)) {
			throw new Error("control_target_stale: permission menu structure changed");
		}
        await this.selectPermissionOption(optionID);
        // Codex mounts the full-access confirmation asynchronously after the
        // menu item click. Do not close the menu before that real dialog has
        // had a short, bounded window to become readable.
        const deadline = Date.now() + 1200;
        do {
          surface = await this.readInteractiveSurface();
          if (surface) break;
          await sleep(80);
        } while (Date.now() < deadline);
        } finally {
          if (!surface) await this.closeVisibleMenus();
        }
        return { surface };
      }
      if (normalizedControlID === EFFORT_CONTROL_ID) {
        // The effort slider opens, steps, and closes its own native menu.
        const applied = await this.applyReasoningEffortIndex(optionID, expectedRows);
        return { surface: await this.readInteractiveSurface(), effort: applied };
      }
      if (normalizedControlID === FLAT_INTELLIGENCE_MODEL_CONTROL_ID) {
      await this.openIntelligenceMenu();
      try {
        const rows = await this.evaluate(flatIntelligenceMenuRowsExpression());
        if (!sameComposerMenuRows(rows, expected)) {
          throw new Error("control_target_stale: flat intelligence menu structure changed");
        }
        const matches = rows.filter((row) => row && row.optionId === String(optionID || "").trim() && !row.disabled);
        if (matches.length !== 1) {
          throw new Error("control_target_stale: flat intelligence option is not uniquely present in the current desktop menu");
        }
        const target = `(() => {
          const trigger = ${intelligenceTriggerElementExpression()};
          if (!trigger) return null;
          const visible = (el) => {
            const rect = el && el.getBoundingClientRect();
            return Boolean(rect && rect.width > 0 && rect.height > 0);
          };
          const triggerID = String(trigger.id || '').trim();
          const controlledMenuID = String(trigger.getAttribute('aria-controls') || '').trim();
          const menus = [...document.querySelectorAll('[role="menu"]')].filter((menu) =>
            visible(menu) && ((triggerID && String(menu.getAttribute('aria-labelledby') || '').trim() === triggerID) ||
              (controlledMenuID && String(menu.id || '').trim() === controlledMenuID))
          );
          if (menus.length !== 1) return null;
          const fingerprint = (value) => {
            let hash = 0xcbf29ce484222325n;
            for (const char of String(value || '').normalize('NFKC').replace(/\\s+/g, ' ').trim().toLocaleLowerCase()) {
              hash = BigInt.asUintN(64, (hash ^ BigInt(char.codePointAt(0))) * 0x100000001b3n);
            }
            return hash.toString(16).padStart(16, '0');
          };
          const matches = [...menus[0].querySelectorAll('[role="menuitemradio"]')]
            .filter((el) => el.closest('[role="menu"]') === menus[0] && visible(el))
            .filter((el) => {
              const name = String(el.getAttribute('aria-label') || el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
              return ${JSON.stringify(FLAT_INTELLIGENCE_MODEL_CONTROL_ID)} + ':' + fingerprint(name) === ${JSON.stringify(String(optionID || "").trim())};
            })
            .filter((el) => el.getAttribute('aria-disabled') !== 'true' && !el.hasAttribute('disabled'));
          return matches.length === 1 ? matches[0] : null;
        })()`;
        await this.clickDomElement(target);
        await sleep(180);
      } finally {
        await this.closeVisibleMenus();
      }
      return { surface: await this.readInteractiveSurface() };
    }
    await this.openIntelligenceControl(normalizedControlID);
    let surface = null;
    try {
		const rows = await this.evaluate(intelligenceSubmenuRowsExpression(normalizedControlID));
		if (!sameComposerMenuRows(rows, expected)) {
			throw new Error("control_target_stale: intelligence menu structure changed");
		}
      await this.selectIntelligenceControlOption(normalizedControlID, optionID);
      surface = await this.readInteractiveSurface();
    } finally {
      if (!surface) await this.closeVisibleMenus();
    }
    return { surface };
  }

  async readInteractiveSurface() {
    const question = await this.readQuestionSurface(true);
    if (question) {
      const {_identity, _conversationId, _requestId, ...surface} = question;
      return surface;
    }
    const raw = await this.readInteractiveSurfaceRaw();
    return raw ? this.publicInteractiveSurface(raw) : null;
  }

  async readQuestionSurface(includePlan = false) {
    const raw = await this.evaluate(`(() => {
      ${questionOwnerSource(foregroundThreadIdExpression(), includePlan)}
      const foreground = ${foregroundThreadIdExpression()};
      return questionOwner && questionThreadId(questionOwner.conversationId) === foreground
        ? {identity: questionIdentity(questionOwner), conversation_id: foreground, questions: questionOwner.rows, submitting: questionOwner.panel?.isSubmitting === true, diagnostics: questionDiagnostics}
        : {plan: planFacts(planOwner), conversation_id: foreground, diagnostics: questionDiagnostics};
    })()`);
    const diagnosticSignature = JSON.stringify(raw && raw.diagnostics || {reason:'unavailable'});
    if (diagnosticSignature !== this._questionDiagnosticSignature) {
      this._questionDiagnosticSignature = diagnosticSignature;
      console.error('[codex] question.read ' + diagnosticSignature);
    }
    if (includePlan && raw?.plan) {
      const { identity, requestId, markdown, canImplement, submitting } = raw.plan;
      const id = 'desktop-plan:' + crypto.createHash('sha256').update(identity).digest('hex');
      return {
        surface_id: id, capability: 'plan_review', kind: 'plan_review', description: markdown,
        actions: [
          { action_id: id + ':implement', label: '实施此计划', available: canImplement && !submitting },
          { action_id: id + ':revise', label: '提出修改', available: !submitting, accepts_input: true, requires_input: true }
        ],
        _identity: identity, _conversationId: raw.conversation_id, _requestId: requestId
      };
    }
    if (!raw || typeof raw.identity !== "string" || !Array.isArray(raw.questions) || !raw.questions.length) return null;
    const id = 'desktop-question:' + crypto.createHash('sha256').update(raw.identity).digest('hex');
    return {surface_id: id, capability: 'user_question', kind: 'questionnaire', title: '问题',
      description: '', questions: raw.questions.map((q, i) => ({...q, id: id + ':q:' + i})),
      inputs: [], actions: [
        {action_id: id + ':submit', label: '发送', purpose: 'submit_answers', available: raw.submitting !== true, accepts_input: true, requires_input: true},
        {action_id: id + ':skip', label: '跳过', purpose: 'skip_questions', available: raw.submitting !== true, accepts_input: false, requires_input: false}
      ], _identity: raw.identity, _conversationId: raw.conversation_id};
  }

  async applyQuestionSurface(surfaceID, actionID, input) {
    const current = await this.readQuestionSurface();
    if (!current || current.surface_id !== surfaceID || !current.actions.some(a => a.action_id === actionID && a.available !== false)) throw new Error('control_target_stale: question changed or submitting');
    const drafts = validateQuestionAnswers(current.questions, input, actionID === surfaceID + ':skip');
    const outcome = await this.evaluate(`(async () => {
      ${questionOwnerSource(foregroundThreadIdExpression())}
      if (!questionOwner || questionThreadId(questionOwner.conversationId) !== ${foregroundThreadIdExpression()} || questionIdentity(questionOwner) !== ${JSON.stringify(current._identity)}) return 'stale';
      const key = Symbol.for('prism.codex.question-submissions.v1');
      const seen = window[key] || (window[key] = new Set());
      const identity = questionIdentity(questionOwner);
      if (seen.has(identity)) return 'duplicate';
      if (questionOwner.mode === 'async') {
        if (questionOwner.panel.isSubmitting) return 'duplicate';
        if (${JSON.stringify(actionID === surfaceID + ':skip')}) { seen.add(identity); await questionOwner.skip(); return 'submitted'; }
        const draft = ${JSON.stringify(drafts)}[0];
        const text = draft.freeformText || questionOwner.rows[0].options.find(o => o.id === draft.selectedOptionId)?.label;
        if (!text) { seen.add(identity); await questionOwner.skip(); return 'submitted'; }
        // The native async handler reads its store at invocation. Updating
        // the draft atom and calling that handler must stay in one evaluation;
        // a render wait in between can lose the mounted question on navigation.
        const panel = questionOwner.panel;
        panel.onDraftChange(text);
        seen.add(identity);
        if (seen.size > 256) seen.delete(seen.values().next().value);
        await panel.onSubmit();
        return 'submitted';
      }
      // Drafting has no send side effect. Reserve exactly once immediately
      // before invoking the native submit callback, including on timeout.
      seen.add(identity);
      if (seen.size > 256) seen.delete(seen.values().next().value);
      await questionOwner.submit(${JSON.stringify(drafts)});
      return 'submitted';
    })()`);
    if (outcome !== 'submitted') throw new Error('control_target_stale: question is stale or already submitted');
    await this.waitFor(`(() => { ${questionOwnerSource(foregroundThreadIdExpression())} return ${foregroundThreadIdExpression()} === ${JSON.stringify(current._conversationId)} && (!questionOwner || questionIdentity(questionOwner) !== ${JSON.stringify(current._identity)}); })()`, 10000, 100);
  }

  async applyPlanReview(surfaceID, actionID, input) {
    const current = await this.readQuestionSurface(true);
    const action = current?.surface_id === surfaceID && current.actions.find(item => item.action_id === actionID && item.available);
    if (!action) throw new Error('control_target_stale: plan review is no longer available');
    const implement = actionID === surfaceID + ':implement';
    const feedback = typeof input === 'string' ? input.trim() : '';
    if (implement ? Boolean(input) : !feedback || feedback.length > 8192) {
      throw new Error('control_target_stale: invalid plan review response');
    }
    const draft = implement ? { selectedOptionId: PLAN_IMPLEMENT_OPTION } : { freeformText: feedback };
    const source = questionOwnerSource(foregroundThreadIdExpression(), true);
    const outcome = await this.evaluate(`(async () => {
      ${source}
      const current = planFacts(planOwner);
      if (questionOwner || current?.identity !== ${JSON.stringify(current._identity)} || current.submitting
        || (${implement} && !current.canImplement)) return 'stale';
      const key = Symbol.for('prism.codex.plan-submissions.v1');
      const seen = window[key] || (window[key] = new Set());
      if (seen.has(current.identity)) return 'duplicate';
      const draft = ${JSON.stringify(draft)};
      if (!${implement}) {
        // Desktop reserves a feedback response only when the submitted text
        // matches its own draft. Update that draft with the native comparison
        // callback and submit in the same evaluation.
        const props = planOwner.props;
        const previous = props.freeformEditorRef?.current?.getText?.()
          ?? props.initialDraft?.answers?.[0]?.freeformText ?? '';
        props.onFreeformChange(draft.freeformText, previous);
      }
      seen.add(current.identity);
      if (seen.size > 256) seen.delete(seen.values().next().value);
      await planOwner.submit([draft]);
      return 'submitted';
    })()`);
    if (outcome !== 'submitted') throw new Error('control_target_stale: plan version changed or is already submitted');
    await this.waitFor(`(() => {
      ${source}
      return ${foregroundThreadIdExpression()} === ${JSON.stringify(current._conversationId)}
        && planOwner?.request.id !== ${JSON.stringify(current._requestId)};
    })()`, 10000, 100);
  }

  async applyInteractiveSurface(surfaceID, actionID, input = "") {
    if (String(surfaceID).startsWith('desktop-plan:')) return this.applyPlanReview(surfaceID, actionID, input);
    if (String(surfaceID).startsWith('desktop-question:')) return this.applyQuestionSurface(surfaceID, actionID, input);
    const raw = await this.readInteractiveSurfaceRaw();
    const surface = raw ? this.publicInteractiveSurface(raw) : null;
    const targetSurfaceID = String(surfaceID || "").trim();
    const targetActionID = String(actionID || "").trim();
    if (!surface || surface.surface_id !== targetSurfaceID) {
      throw new Error("control_target_stale: desktop interaction surface is no longer present");
    }
    const actionIndex = surface.actions.findIndex((item) => item.action_id === targetActionID && item.available !== false);
    if (actionIndex < 0) {
      throw new Error("control_target_stale: desktop interaction action is no longer present");
    }
    const action = surface.actions[actionIndex];
    const rawAction = raw.actions
      .filter((item) => item && item.remoteAvailable !== false)
      .find((item) => this.interactiveSurfaceActionID(surface.surface_id, item) === targetActionID);
    if (!rawAction) {
      throw new Error("control_target_stale: desktop interaction action cannot be mapped to the current surface");
    }
    const suppliedInput = String(input || "");
    if (action.requires_input && !suppliedInput.trim()) {
      throw new Error("control_target_stale: desktop interaction action requires input");
    }
    if (!action.accepts_input && suppliedInput) {
      throw new Error("control_target_stale: desktop interaction action does not accept input");
    }
    if (suppliedInput) {
      if (surface.inputs.length !== 1) {
        throw new Error("control_target_stale: desktop interaction input is ambiguous");
      }
      await this.evaluate(`(() => {
        const dialogs = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"], form[aria-modal="true"]')]
          .filter((el) => { const r = el.getBoundingClientRect(); return r && r.width > 0 && r.height > 0; });
        const dialog = dialogs[0];
        if (!dialog) return false;
        const inputs = [...dialog.querySelectorAll('textarea, input:not([type="hidden"]), [contenteditable="true"]')]
          .filter((el) => { const r = el.getBoundingClientRect(); return r && r.width > 0 && r.height > 0 && !el.disabled && el.getAttribute('aria-disabled') !== 'true'; });
        const input = inputs[0];
        if (!input) return false;
        if (input.isContentEditable) {
          input.textContent = ${JSON.stringify(suppliedInput)};
        } else {
          // React wraps the instance value setter to track controlled inputs.
          // Use the native setter so the following input event is observable.
          const prototype = input instanceof HTMLTextAreaElement
            ? HTMLTextAreaElement.prototype
            : HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
          if (setter) setter.call(input, ${JSON.stringify(suppliedInput)});
          else input.value = ${JSON.stringify(suppliedInput)};
        }
        input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: ${JSON.stringify(suppliedInput)} }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      })()`);
    }
    const clicked = await this.evaluate(`(() => {
      const dialogs = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"], form[aria-modal="true"]')]
        .filter((el) => { const r = el.getBoundingClientRect(); return r && r.width > 0 && r.height > 0; });
      const dialog = dialogs[0];
      if (!dialog) return false;
      // Keep the index against every visible action: it is the same identity
      // captured by readInteractiveSurfaceRaw. Filtering disabled items here
      // would shift that index and can select a different confirmation button.
      const actions = [...dialog.querySelectorAll('button, [role="button"], input[type="submit"], input[type="button"]')]
        .filter((el) => { const r = el.getBoundingClientRect(); return r && r.width > 0 && r.height > 0; });
      const action = actions[${Number(rawAction.index)}];
      if (!action || action.disabled || action.getAttribute('aria-disabled') === 'true') return false;
      // Codex's dialog actions are React/Radix controls. A bare .click() can
      // update no native state, even though it reports success to CDP.
      action.focus && action.focus();
      const pointer = { bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse', button: 0, buttons: 1 };
      const down = { bubbles: true, cancelable: true, button: 0, buttons: 1 };
      const up = { bubbles: true, cancelable: true, button: 0, buttons: 0 };
      try { action.dispatchEvent(new PointerEvent('pointerdown', pointer)); } catch {}
      try { action.dispatchEvent(new MouseEvent('mousedown', down)); } catch {}
      try { action.dispatchEvent(new PointerEvent('pointerup', { ...pointer, buttons: 0 })); } catch {}
      try { action.dispatchEvent(new MouseEvent('mouseup', up)); } catch {}
      try { action.dispatchEvent(new MouseEvent('click', up)); } catch {}
      return true;
    })()`);
    if (!clicked) throw new Error("control_target_stale: desktop interaction action disappeared before click");
    // A native click only proves dispatch. Wait for Codex to consume it before
    // another remote control selects a different thread and tears down the form.
    const deadline = Date.now() + 1500;
    do {
      await sleep(80);
      const current = await this.readInteractiveSurface();
      if (!current || current.surface_id !== targetSurfaceID) return;
    } while (Date.now() < deadline);
    throw new Error("control_target_stale: desktop interaction did not complete");
  }

  async readInteractiveSurfaceRaw() {
    return this.evaluate(`(() => {
      const visible = (el) => { const rect = el && el.getBoundingClientRect(); return Boolean(rect && rect.width > 0 && rect.height > 0); };
      const text = (el) => String(el?.innerText || el?.textContent || '').replace(/\\s+/g, ' ').trim();
      const described = (dialog, attr) => String(dialog.getAttribute(attr) || '').split(/\\s+/).map((id) => text(document.getElementById(id))).filter(Boolean).join(' ');
      const handlerSource = (element) => {
        const fiberKey = element && Object.keys(element).find((key) => key.startsWith('__reactFiber$'));
        let fiber = fiberKey ? element[fiberKey] : null;
        const sources = [];
        for (let depth = 0; fiber && depth < 4; depth += 1, fiber = fiber.return) {
          const props = fiber.memoizedProps;
          if (!props || typeof props !== 'object') continue;
          for (const key of ['onClick', 'onSelect', 'onPress']) {
            if (typeof props[key] === 'function') sources.push(String(props[key]));
          }
        }
        return sources.join('\\n');
      };
      const desktopOnlyAction = (source) => /(?:open_in_browser_bridge|openExternal|window\\.open|location\\.(?:assign|replace|href)|clipboard|showOpenDialog|showSaveDialog|dispatchHostMessage)/i.test(source);
      const dialogs = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"], form[aria-modal="true"]')].filter(visible);
      if (dialogs.length !== 1) return null;
      const dialog = dialogs[0];
      const inputs = [...dialog.querySelectorAll('textarea, input:not([type="hidden"]), [contenteditable="true"]')]
        .filter((el) => visible(el) && !el.disabled && el.getAttribute('aria-disabled') !== 'true')
        .map((el, index) => ({ index, tag: el.tagName, type: el.getAttribute('type') || '', name: el.getAttribute('name') || '', aria: el.getAttribute('aria-label') || '', label: text(el.labels?.[0]) || text(document.getElementById(el.getAttribute('aria-labelledby') || '')), placeholder: el.getAttribute('placeholder') || '', multiline: el.tagName === 'TEXTAREA' || el.getAttribute('aria-multiline') === 'true', required: el.required || el.getAttribute('aria-required') === 'true' }));
      const hasRequiredInput = inputs.some((item) => item.required);
      const allActions = [...dialog.querySelectorAll('button, [role="button"], input[type="submit"], input[type="button"]')]
        .filter((el) => visible(el))
        .map((el, index) => {
          const type = (el.getAttribute('type') || '').toLowerCase();
          const submits = type === 'submit' || (el.tagName === 'BUTTON' && !type && Boolean(el.closest('form')));
          const source = handlerSource(el);
          const label = text(el) || el.getAttribute('aria-label') || '';
          const directAction = submits || Boolean(source);
          return {
            index,
            tag: el.tagName,
            type,
            name: el.getAttribute('name') || '',
            id: el.id || '',
            dataAction: el.getAttribute('data-action') || el.getAttribute('data-value') || '',
            aria: el.getAttribute('aria-label') || '',
            label,
            available: !el.disabled && el.getAttribute('aria-disabled') !== 'true',
            requiresInput: hasRequiredInput && submits,
            acceptsInput: inputs.length === 1 && submits,
            remoteAvailable: Boolean(label && directAction && !desktopOnlyAction(source)),
          };
        });
      const actions = allActions.filter((item) => item.remoteAvailable !== false);
      if (!actions.length) return null;
      const title = described(dialog, 'aria-labelledby') || text(dialog.querySelector('[data-radix-dialog-title], [role="heading"], h1, h2, h3'));
      const actionTail = allActions.map((item) => String(item.label || '').trim()).filter(Boolean).join(' ');
      const dialogText = text(dialog);
      const fallbackDescription = actionTail && dialogText.endsWith(actionTail)
        ? dialogText.slice(0, -actionTail.length).trim()
        : dialogText;
      const description = described(dialog, 'aria-describedby') || fallbackDescription;
      const capabilityState = window.__prismInteractiveSurfaceCapability;
      const capability = capabilityState && capabilityState.expiresAt > Date.now()
        ? String(capabilityState.capability || '')
        : '';
      return { role: dialog.getAttribute('role') || 'dialog', id: dialog.id || '', ariaLabel: dialog.getAttribute('aria-label') || '', title, description, inputs, actions, capability };
    })()`);
  }

  interactiveSurfaceActionID(surfaceID, item) {
    const digest = (value) => crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 32);
    return `${surfaceID}:action:${digest(item)}`;
  }

  publicInteractiveSurface(raw) {
    if (!raw || typeof raw !== "object") return null;
    const digest = (value) => crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 32);
    const actions = raw.actions.filter((item) => item && item.remoteAvailable !== false);
    const surfaceSeed = {
      role: raw.role,
      id: raw.id,
      ariaLabel: raw.ariaLabel,
      title: raw.title,
      description: raw.description,
      inputs: raw.inputs.map((item) => ({ tag: item.tag, type: item.type, name: item.name, aria: item.aria, label: item.label, placeholder: item.placeholder })),
      actions: actions.map((item) => ({ index: item.index, tag: item.tag, type: item.type, name: item.name, id: item.id, dataAction: item.dataAction, aria: item.aria, label: item.label, available: item.available, requiresInput: item.requiresInput, acceptsInput: item.acceptsInput })),
    };
    const surfaceID = `desktop-surface:${digest(surfaceSeed)}`;
    return {
      surface_id: surfaceID,
      capability: String(raw.capability || '').trim() || undefined,
      kind: "dialog",
      title: String(raw.title || "").trim(),
      description: String(raw.description || "").trim(),
      inputs: raw.inputs.map((item) => ({ input_id: `${surfaceID}:input:${digest(item)}`, label: String(item.label || "").trim(), placeholder: String(item.placeholder || "").trim(), multiline: item.multiline === true, required: item.required === true })),
      actions: actions.map((item) => ({ action_id: this.interactiveSurfaceActionID(surfaceID, item), label: String(item.label || item.aria || "").trim(), available: item.available !== false, requires_input: item.requiresInput === true, accepts_input: item.acceptsInput === true })),
    };
  }

  async closeVisibleMenus() {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const hasMenu = await this.evaluate(`(() => [...document.querySelectorAll('[role="menu"]')].some((menu) => {
        const rect = menu.getBoundingClientRect();
        return rect && rect.width > 0 && rect.height > 0;
      }))()`).catch(() => false);
      if (!hasMenu) return;
      await this.keyPress("Escape").catch(() => {});
      await sleep(120);
    }
  }

  async listPermissionOptions(keepOpen = false, draftFingerprint = "") {
    await this.openPermissionMenu(draftFingerprint);
    try {
      return await this.evaluate(visiblePermissionMenuRowsExpression());
    } finally {
      if (!keepOpen) {
        await this.closeVisibleMenus();
      }
    }
  }

  async composerControlState() {
    return this.evaluate(`(() => {
      const textOf = (el) => (el ? (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim() : '');
      // Mirrors closedComposerControlsExpression: the stacked ModelPicker
      // trigger hides all non-current effort layers behind aria-hidden, so the
      // readable label is the model-name leaf plus the sr-only current effort.
      const stackedPickerParts = (el) => {
        if (!el || (!el.querySelector('[data-reasoning-effort]') && !el.hasAttribute('data-selected-reasoning-effort'))) return [];
        const clone = el.cloneNode(true);
        clone.querySelectorAll('[aria-hidden="true"]').forEach((node) => node.remove());
        return [...clone.querySelectorAll('span')]
          .filter((node) => node.children.length === 0)
          .map((node) => textOf(node))
          .filter(Boolean);
      };
      const permission = ${visibleDesktopElementExpression('[data-composer-navigation-target="permissions"]')};
      const intelligence = ${intelligenceTriggerElementExpression()};
      const effortAttr = intelligence ? (intelligence.getAttribute('data-selected-reasoning-effort') || '').trim() : '';
      const pickerParts = stackedPickerParts(intelligence);
      return {
        permission: textOf(permission),
        intelligence: pickerParts.length ? pickerParts.join(' ') : textOf(intelligence),
        model: pickerParts[0] || '',
        reasoning: effortAttr,
        reasoningLabel: effortAttr,
        reasoningEffort: effortAttr,
      };
    })()`);
  }

  async closedComposerControls() {
    const controls = await this.evaluate(closedComposerControlsExpression());
    if (!controls || typeof controls !== "object") {
      return { permission: null, intelligence: null };
    }
    return {
      permission: controls.permission && typeof controls.permission === "object" ? controls.permission : null,
      intelligence: controls.intelligence && typeof controls.intelligence === "object" ? controls.intelligence : null,
    };
  }

  // This is deliberately read-only. Callers use it to avoid opening a menu
  // while Codex is still replacing the composer after a thread selection.
  async composerControlReadiness(threadId = "") {
    const expectedThreadId = String(threadId || "").trim();
    return this.evaluate(`(() => {
      const visible = (el) => {
        if (!el) return false;
        const rect = el.getBoundingClientRect();
        return Boolean(rect && rect.width > 0 && rect.height > 0);
      };
      const normalizeThreadId = (value) => {
        const text = String(value || '').trim();
        const match = text.match(/(^|:)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i);
        return match && match[2] ? match[2] : text;
      };
      const selectedThreadId = ${foregroundThreadIdExpression()};
      const composer = ${composerContainerElementExpression()};
      const intelligence = ${intelligenceTriggerElementExpression()};
      const permission = ${visibleDesktopElementExpression('[data-composer-navigation-target="permissions"]')};
      return {
        selected: ${JSON.stringify(expectedThreadId)} ? selectedThreadId === ${JSON.stringify(expectedThreadId)} : Boolean(selectedThreadId),
        composer: visible(composer),
        intelligence: visible(intelligence),
        permission: visible(permission),
      };
    })()`);
  }

  async interrupt() {
    await this.ensureReady();
    // Recheck the native Composer state in the target expression, then use
    // CDP's trusted mouse input. Synthetic DOM events can look like a click to
    // the caller without activating Codex's React handler.
    await this.clickElement(composerStopElementExpression()).catch((error) => {
      throw new Error(`interrupt_control_unavailable: ${error.message}`);
    });
    // A dispatched click is not proof that Codex stopped the active run.
    // Wait until the Composer reports that response generation has ended so
    // Prism does not acknowledge a no-op as a successful interrupt.
    await this.waitFor(`(() => {
      ${composerPrimaryActionFactsSource()}
      const facts = prismComposerPrimaryActionFacts();
      return Boolean(facts && facts.usable === true && facts.response_in_progress !== true);
    })()`, this.options?.actionTimeoutMs || DEFAULT_ACTION_TIMEOUT_MS, 100);
  }

  async resolveApproval(actionId, inputValue = "") {
    const requestedActionId = String(actionId || "").trim();
    const requestedInput = String(inputValue || "").trim();
    if (!requestedActionId) {
      throw new Error("Codex approval action id required");
    }
    await this.ensureReady();
    const result = await this.evaluate(`(() => {
      const requestedActionId = ${JSON.stringify(requestedActionId)};
      const requestedInput = ${JSON.stringify(requestedInput)};
      const textOf = (el) => (el ? (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim() : '');
      const visible = (el) => {
        if (!el) return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };
      ${approvalDOMHelpersSource()}
      const dialog = findApprovalDialog();
      if (!dialog) return { ok: false, reason: 'Codex approval dialog is not visible' };
      const input = approvalInputElement(dialog);
      const actions = approvalActionElements(dialog);
      const matches = actions.filter((el) => approvalActionMatches(requestedActionId, el));
      if (matches.length !== 1) return { ok: false, reason: 'Codex approval action is no longer available: ' + requestedActionId };
      const action = matches[0];
      const requiresInput = approvalActionRequiresInput(action, input);
      if (requiresInput && !requestedInput) return { ok: false, reason: 'Codex approval action requires input' };
      if (!requiresInput && requestedInput) return { ok: false, reason: 'Codex approval action does not accept input' };
      if (requiresInput) {
        input.focus && input.focus();
        if (input.getAttribute('contenteditable') === 'true') {
          input.textContent = requestedInput;
        } else {
          const prototype = input.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
          if (setter) setter.call(input, requestedInput);
          else input.value = requestedInput;
        }
        input.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true, inputType: 'insertText', data: requestedInput }));
        input.dispatchEvent(new Event('change', { bubbles: true, cancelable: true }));
      }
      action.focus && action.focus();
      const pointerInit = { bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse', button: 0, buttons: 1 };
      const mouseDownInit = { bubbles: true, cancelable: true, button: 0, buttons: 1 };
      const mouseUpInit = { bubbles: true, cancelable: true, button: 0, buttons: 0 };
      try { action.dispatchEvent(new PointerEvent('pointerdown', pointerInit)); } catch {}
      try { action.dispatchEvent(new MouseEvent('mousedown', mouseDownInit)); } catch {}
      try { action.dispatchEvent(new PointerEvent('pointerup', { ...pointerInit, buttons: 0 })); } catch {}
      try { action.dispatchEvent(new MouseEvent('mouseup', mouseUpInit)); } catch {}
      try { action.dispatchEvent(new MouseEvent('click', mouseUpInit)); } catch {}
      return { ok: true };
    })()`);
    if (!result || result.ok !== true) {
      throw new Error(result && result.reason ? result.reason : "Codex approval action failed");
    }
    await sleep(220);
  }

}

function createCodexDesktopController(options = {}) {
  return new CodexDesktopController(options);
}

module.exports = {
  usesManagedSharedHost,
  bindCodexWindow,
  CodexDesktopController,
  createCodexDesktopController,
  defaultProfileDir,
  windowsCodexAppPath,
  codexAppPath,
  isCodexMainPageTarget,
  normalizeCwdForMatch,
  probeCodexMainPage,
  diagnoseCodexMainPage,
  selectCodexMainPageTarget,
  __test: {
    hiddenRootMenuClickExpression: hiddenComposerClickExpression,
    goalPlanDOMHelpersSource,
    windowsPlanMentionSource,
    beginWindowsPlanSubmission,
    goalComposerSubmitElementExpression,
    goalEditorSource,
    conversationHeaderEntryOptionID,
    sameConversationHeaderMenuRows,
    conversationHeaderMenuRowsExpression,
    beginPlainSubmission,
    composerDraftContentStateSource,
    composerEditableElementExpression,
    composerContainerElementExpression,
    visibleDesktopElementExpression,
    loopbackListeningPorts,
    flatIntelligenceMenuRowsExpression,
    flatIntelligenceModelGroup,
    reasoningSliderFactsExpression,
    reasoningEffortRowsFromFacts,
    EFFORT_CONTROL_ID,
    FLAT_INTELLIGENCE_MODEL_CONTROL_ID,
    windowsProfileDir,
    windowsListeningPortsFromJSON,
    windowsListeningURLsFromJSON,
    netstatListeningURLs,
    managedCdpListURLs,
    listCodexProcesses,
    windowsCodexProcess,
    normalizedProfilePath,
    devtoolsListURLsFromFile,
    quoteWindowsArgument,
    windowsStoreLaunchScript,
    processUserDataDir,
    processMatchesUserDataDir,
    managedCdpProcessCandidates,
    uniqueManagedCdpProcess,
  },
};
