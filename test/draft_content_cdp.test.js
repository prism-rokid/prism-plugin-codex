const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const { __test } = require('../codex_cdp');

function readDraft({ text = '', value, attachments = false, editors = 1, disabled = false, editorIsContainer = false, controlText = 'Plan Model Context' } = {}) {
  const visible = extra => ({
    getBoundingClientRect: () => ({ width: 20, height: 20 }),
    getAttribute: () => null,
    closest: () => null,
    matches: () => false,
    querySelectorAll: () => [],
    ...extra,
  });
  const editor = visible({ innerText: text, value, disabled });
  const container = visible({
    innerText: editorIsContainer ? text : controlText,
    value: editorIsContainer ? value : undefined,
    matches: () => editorIsContainer,
    querySelectorAll: () => Array.from({ length: editorIsContainer ? 0 : editors }, () => editor),
  });
  const card = visible({ classList: { contains: () => true }, innerText: 'local-file.png' });
  const document = {
    querySelectorAll: selector => selector === '.composer-attachment-surface'
      ? (attachments ? [card] : []) : [container],
  };
  return vm.runInNewContext(`(() => { ${__test.composerDraftContentStateSource()} return prismComposerDraftContentState(); })()`, { document });
}

test('draft emptiness ignores surrounding model and plan control text', () => {
  const state = readDraft();
  assert.equal(state.composer_text, '');
  assert.equal(state.composer_available, true);
  assert.equal(state.composer_has_attachments, false);
});

test('draft content preserves native text and textarea values', () => {
  assert.equal(readDraft({ text: 'unsent work' }).composer_text, 'unsent work');
  assert.equal(readDraft({ value: 'textarea work' }).composer_text, 'textarea work');
});

test('attachment-only drafts are explicitly non-empty', () => {
  assert.equal(readDraft({ attachments: true }).composer_has_attachments, true);
});

for (const options of [{ editors: 0 }, { editors: 2 }, { disabled: true }]) {
  test(`unreadable or ambiguous draft editor fails closed ${JSON.stringify(options)}`, () => {
    const state = readDraft(options);
    assert.equal(state.composer_available, false);
    assert.equal(state.composer_text, null);
  });
}

// Legacy Desktop marks the editable itself as the Composer container.
test('draft content reads an editable container itself', () => {
  assert.equal(readDraft({ editorIsContainer: true, text: 'legacy draft' }).composer_text, 'legacy draft');
  assert.equal(readDraft({ editorIsContainer: true }).composer_text, '');
});

test('an editor without readable text fails closed', () => {
  const state = readDraft({ text: null });
  assert.equal(state.composer_text, null);
  assert.equal(state.composer_available, false);
});

function readSuggestedDraft({ platform = 'darwin', extraText = '', extraElement = false,
  extraParagraph = false, knownEditor = true, knownWidget = true, value,
  attachments = false } = {}) {
  const layout = { getBoundingClientRect: () => ({ width: 100, height: 30 }),
    getAttribute: () => null, closest: () => null, querySelectorAll: () => [] };
  const suggestion = { textContent: 'A suggested follow-up' };
  const paragraph = { children: [suggestion,
    { matches: selector => selector.includes('img.ProseMirror-separator') },
    { matches: selector => selector.includes('br.ProseMirror-trailingBreak') }] };
  suggestion.parentElement = paragraph;
  if (extraElement) paragraph.children.push({ matches: () => false });
  const editor = { ...layout, value,
    innerText: suggestion.textContent + extraText, textContent: suggestion.textContent + extraText,
    children: extraParagraph ? [paragraph, {}] : [paragraph],
    matches: selector => selector === '[data-codex-composer][contenteditable="true"]' ? knownEditor : true,
    querySelector: selector => {
      assert.equal(selector, ':scope > p[data-empty-paragraph="true"] > span.ProseMirror-widget[data-cumberbatch][inert][aria-hidden="true"][contenteditable="false"]');
      return knownWidget ? suggestion : null;
    },
  };
  const document = { querySelectorAll: selector => selector === '.composer-attachment-surface'
    ? (attachments ? [{ ...layout, innerText: 'attachment.png', classList: { contains: () => true } }] : []) : [editor] };
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  let source;
  try {
    Object.defineProperty(process, 'platform', { value: platform });
    source = __test.composerDraftContentStateSource();
  } finally {
    Object.defineProperty(process, 'platform', descriptor);
  }
  return vm.runInNewContext(`(() => { ${source} return prismComposerDraftContentState(); })()`, { document });
}

test('macOS treats the exact inert inline suggestion and native separator nodes as empty', () => {
  const state = readSuggestedDraft();
  assert.equal(state.composer_text, '');
  assert.equal(state.composer_available, true);
  assert.equal(state.composer_has_attachments, false);
  assert.equal(readSuggestedDraft({ attachments: true }).composer_has_attachments, true);
});

test('macOS never hides text mixed with a suggestion or extra editor elements', () => {
  for (const options of [{ extraText: ' unsent work' }, { extraElement: true }, { extraParagraph: true }]) {
    const state = readSuggestedDraft(options);
    assert.ok(state.composer_text, JSON.stringify(options));
    assert.equal(state.composer_available, true);
  }
  assert.equal(readSuggestedDraft({ value: 'native value' }).composer_text, 'native value');
});

test('unknown editor or widget structure keeps suggestion-like text protected', () => {
  for (const options of [{ knownEditor: false }, { knownWidget: false }]) {
    assert.equal(readSuggestedDraft(options).composer_text, 'A suggested follow-up');
  }
});

test('Windows ignores only the exact inert suggestion, preserving actual drafts and attachments', () => {
  const win = options => readSuggestedDraft({ platform: 'win32', ...options });
  assert.equal(win({}).composer_text, '');
  assert.equal(win({ attachments: true }).composer_has_attachments, true);
  for (const options of [{ extraText: ' work' }, { extraElement: true }, { extraParagraph: true },
    { knownEditor: false }, { knownWidget: false }, { value: 'draft' }]) {
    assert.ok(win(options).composer_text, JSON.stringify(options));
  }
});

test('other platforms preserve their existing suggestion-like draft text', () => {
  assert.equal(readSuggestedDraft({ platform: 'linux' }).composer_text, 'A suggested follow-up');
});
