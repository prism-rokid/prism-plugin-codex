const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { CodexDesktopController } = require('../codex_cdp');

// Run the generated renderer code. The DOM doubles distinguish current draft
// pills from the visually identical submitted transcript attachment surfaces.
function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'attachment-cdp-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, '000-disk-file.bin');
  fs.writeFileSync(filePath, 'disk-backed sentinel');
  const inputs = new Map();
  const cards = [];
  const history = [];
  const events = [];
  const diskFiles = [];
  let legacyCalls = 0;
  let threadID = 'native-thread';
  let clicks = 0;
  const node = (fields = {}) => ({
    getBoundingClientRect: () => ({ width: 20, height: 20 }),
    getClientRects: () => [{}],
    getAttribute: () => null,
    hasAttribute: () => false,
    closest: () => null,
    querySelectorAll: () => [],
    matches: () => false,
    ...fields,
  });
  function card(name, { historical = '', nested = false, hidden = false } = {}) {
    const attachment = node({
      tagName: 'BUTTON', innerText: name, textContent: name, childElementCount: 0,
      getAttribute(key) { return key === 'data-composer-attachment-pill' ? '' : key === 'data-file-name' ? name : null; },
      hasAttribute(key) { return key === 'data-composer-attachment-pill'; },
      matches(selector) { return selector.includes('button') || selector.includes('data-composer-attachment-pill') || selector === '.composer-attachment-surface'; },
      closest(selector) {
        if (historical && (selector.includes(historical) || selector.includes('[data-history-message-id]') && historical === 'data-history-message-id' || selector.includes('[data-turn-transcript]') && historical === 'data-turn-transcript')) return node();
        if (hidden && /hidden|inert|aria-hidden/.test(selector)) return node();
        return null;
      },
    });
    if (nested) attachment.parentElement = { closest: selector => selector === '.composer-attachment-surface' ? cards[0] : null };
    else attachment.parentElement = { closest: () => null };
    (historical ? history : cards).push(attachment);
    return attachment;
  }
  const editor = node({ innerText: '', textContent: '', isConnected: true,
    matches: selector => /contenteditable|textarea/.test(selector) });
  const composer = node({
    innerText: '', contains: candidate => candidate === editor,
    querySelectorAll: selector => /textarea|contenteditable/.test(selector) ? [editor] : selector.includes('composer-attachment') ? cards : [],
  });
  const native = {
    view: { dom: editor },
    eventEmitter: { async emit(event, files, dataTransfer) {
      events.push({ event, files, dataTransfer });
      assert.equal(files[0], diskFiles.at(-1), 'import must retain the exact disk-backed File object');
      if (event === 'pasted-files') assert.equal(dataTransfer.files[0], files[0]);
      if (options.windowsListener && event === 'pasted-files') {
        const { files: incoming, dataTransfer: transfer } = files;
        assert.equal(transfer, dataTransfer);
        assert.equal(incoming.map(item => item.name)[0], files[0].name);
        assert.equal(incoming[0], transfer.files[0]);
        assert.deepEqual(Object.keys(files), ['0']);
      }
      if (options.handlerError) throw new Error('native handler failure');
      if (!options.noCard) card(options.wrongName || files[0].name);
      if (options.extraCard) card('unrelated-file.txt');
      if (options.afterEmit) options.afterEmit({ files, card, cards });
    } },
    pastedFilesHandlers: new Map([['legacy', () => { legacyCalls++; }]]),
  };
  composer.__reactFiber$fixture = { memoizedProps: { composerController: native } };
  const marker = node({ parentElement: node(), getAttribute: () => threadID });
  const document = {
    querySelectorAll(selector) {
      if (selector === '[data-above-composer-conversation-id]') return [marker];
      if (selector.includes('composer-attachment-surface') || selector.includes('data-composer-attachment-pill')) return [...history, ...cards];
      if (selector.includes('data-codex-composer')) return [composer];
      return [];
    },
    createElement: () => ({ files: [], remove() { inputs.delete(this.id); } }),
    body: { appendChild: input => inputs.set(input.id, input) },
    getElementById: id => inputs.get(id),
  };
  class DataTransfer {
    constructor() { this.files = []; this.items = { add: file => this.files.push(file) }; }
  }
  const context = vm.createContext({ document, DataTransfer, Map, window: {} });
  const c = Object.create(CodexDesktopController.prototype);
  c.options = { actionTimeoutMs: 1 };
  c.focusComposer = async () => {};
  c.resetComposer = async () => { assert.fail('managed attachment send must preserve the native draft'); };
  c.evaluate = async source => vm.runInContext(source, context);
  c.waitFor = async source => { if (!await c.evaluate(source)) throw new Error('mock renderer predicate timed out'); };
  c.send = async (method, params) => {
    if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
    if (method === 'DOM.querySelector') return { nodeId: inputs.has(params.selector.slice(1)) ? 2 : 0 };
    assert.equal(method, 'DOM.setFileInputFiles');
    assert.deepEqual(params.files, [filePath]);
    const diskFile = new File(['disk-backed sentinel'], '000-disk-file.bin', { type: options.nativeMIME || 'text/plain' });
    diskFiles.push(diskFile);
    [...inputs.values()][0].files = [diskFile];
    if (options.beforeImport) options.beforeImport({ setThread(value) { threadID = value; }, card });
    return {};
  };
  c.hostConnection = {};
  c.assertForegroundThread = async expected => { if (expected && expected !== threadID) throw new Error('control_target_stale'); };
  c.waitForComposerSendReady = async () => ({ submission_kind: 'send' });
  c.insertText = async text => { editor.innerText = text; };
  c.clickComposerPrimaryButton = async (_kind, target, _plain, _draft, attached) => {
    await c.assertForegroundThread(target);
    assert.equal(cards.length, attached.length);
    clicks++;
    return { submission_kind: 'send' };
  };
  c.waitForComposerSubmission = async () => ({ outcome: 'message_visible' });
  return { c, native, filePath, inputs, events, cards, history, editor, composer, diskFiles, card,
    legacyCalls: () => legacyCalls, clicks: () => clicks,
    setThread(value) { threadID = value; },
    attach: (name = 'visible.txt', mime = 'text/plain', previous = []) => c.attachLocalFile(filePath, name, mime, 'native-thread', previous),
  };
}

test('current emitter imports disk-backed files once and preserves display metadata', async t => {
  const f = fixture(t);
  const expected = await f.attach('测试 文件.txt', 'text/plain');
  assert.equal(f.events.length, 1);
  assert.equal(f.events[0].event, 'pasted-files');
  assert.equal(f.events[0].files[0].name, '测试 文件.txt');
  assert.equal(f.events[0].files[0].path, f.filePath);
  assert.equal(f.events[0].files[0].type, 'text/plain');
  assert.equal(f.legacyCalls(), 0);
  assert.equal(f.inputs.size, 0);
  assert.equal(expected.length, 1);
});

test('Windows destructured pasted-files and positional pasted-images accept mixed attachments once', async t => {
  const f = fixture(t, { windowsListener: true });
  const previous = await f.attach('附件 100%.txt', 'text/plain');
  await f.attach('image.png', 'image/png', previous);
  assert.deepEqual(f.events.map(event => event.event), ['pasted-files', 'pasted-images']);
  assert.equal(f.events[0].files[0], f.diskFiles[0]);
  assert.equal(f.events[1].files[0], f.diskFiles[1]);
  assert.equal(f.legacyCalls(), 0);
  assert.equal(f.inputs.size, 0);
});

test('inferred image MIME takes the pasted-images event while retaining its disk-backed File', async t => {
  const f = fixture(t, { nativeMIME: 'image/png' });
  await f.attach('picture.png', 'application/octet-stream');
  assert.equal(f.events.length, 1);
  assert.equal(f.events[0].event, 'pasted-images');
  assert.equal(f.events[0].files[0].type, 'image/png');
  assert.equal(f.events[0].files[0], f.diskFiles[0]);
  assert.equal(f.legacyCalls(), 0);
});

for (const options of [{ handlerError: true }, { noCard: true }]) {
  test(`an unsuccessful emitter never falls back or repeats native import ${JSON.stringify(options)}`, async t => {
    const f = fixture(t, options);
    await assert.rejects(f.attach(), /native_attachment_handler_failed|did not accept/);
    assert.equal(f.events.length, 1);
    assert.equal(f.legacyCalls(), 0);
    assert.equal(f.inputs.size, 0);
  });
}

test('repeated attachment names consume separate new native pills', async t => {
  const f = fixture(t);
  const first = await f.attach('same.txt');
  const second = await f.attach('same.txt', 'text/plain', first);
  assert.equal(f.cards.length, 2);
  assert.equal(second.length, 2);
  assert.equal(f.events.length, 2);
  assert.notEqual(f.events[0].files[0], f.events[1].files[0]);
});

for (const historical of ['data-history-message-id', 'data-turn-transcript']) {
  test(`submitted historical surfaces inside ${historical} do not count as new draft pills`, async t => {
    const f = fixture(t);
    f.card('visible.txt', { historical });
    await f.attach();
    assert.equal(f.events.length, 1);
    assert.equal(f.cards.length, 1);
    assert.equal(f.history.length, 1);
  });
}

for (const options of [{ wrongName: 'wrong.txt' }, { wrongName: 'unrelated visible.txt' }, { extraCard: true }]) {
  test(`wrong or excess imported cards cannot confirm an attachment ${JSON.stringify(options)}`, async t => {
    const f = fixture(t, options);
    await assert.rejects(f.attach(), /did not accept/);
    assert.equal(f.events.length, 1);
    assert.equal(f.legacyCalls(), 0);
    assert.equal(f.inputs.size, 0);
  });
}

test('an existing unrelated draft pill blocks import before native handlers run', async t => {
  const f = fixture(t);
  f.card('unsent-native.txt');
  await assert.rejects(f.attach(), /draft_stale/);
  assert.equal(f.events.length, 0);
  assert.equal(f.inputs.size, 0);
});

test('a foreground switch during transport aborts import without invoking native handlers', async t => {
  const f = fixture(t, { beforeImport: ({ setThread }) => setThread('different-thread') });
  await assert.rejects(f.attach(), /control_target_stale/);
  assert.equal(f.events.length, 0);
  assert.equal(f.inputs.size, 0);
});

for (const text of ['', 'read these files']) {
  test(`sendMessage submits native attachments exactly once with text=${JSON.stringify(text)}`, async t => {
    const f = fixture(t);
    const receipt = await f.c.sendMessage({ threadID: 'native-thread', text,
      attachments: [
        { localPath: f.filePath, name: 'same.txt', mimeType: 'text/plain' },
        { localPath: f.filePath, name: 'same.txt', mimeType: 'text/plain' },
      ] });
    assert.equal(receipt.outcome, 'message_visible');
    assert.equal(f.events.length, 2);
    assert.equal(f.clicks(), 1);
    assert.equal(f.editor.innerText, text);
  });
}

test('sendMessage ignores history surfaces when protecting the current empty draft', async t => {
  const f = fixture(t);
  f.card('previously-sent.txt', { historical: 'data-history-message-id' });
  await f.c.sendMessage({ threadID: 'native-thread', attachments: [{ localPath: f.filePath, name: 'current.txt' }] });
  assert.equal(f.clicks(), 1);
  assert.equal(f.events.length, 1);
});

test('sendMessage does not click when attachment selection is not confirmed', async t => {
  const f = fixture(t, { wrongName: 'other.txt' });
  await assert.rejects(f.c.sendMessage({ threadID: 'native-thread', attachments: [{ localPath: f.filePath, name: 'current.txt' }] }), /did not accept/);
  assert.equal(f.events.length, 1);
  assert.equal(f.clicks(), 0);
});

test('one existing same-name pill cannot confirm a second attachment import', async t => {
  const f = fixture(t);
  const previous = await f.attach('same.txt');
  f.native.eventEmitter.emit = async (event, files) => { f.events.push({ event, files }); };
  await assert.rejects(f.attach('same.txt', 'text/plain', previous), /did not accept/);
  assert.equal(f.cards.length, 1);
  assert.equal(f.events.length, 2);
  assert.equal(f.legacyCalls(), 0);
});

test('a changed prior attachment name is stale even when its card count still matches', async t => {
  const f = fixture(t);
  f.card('user-changed.txt');
  await assert.rejects(f.attach('next.txt', 'text/plain', [['original.txt']]), /draft_stale/);
  assert.equal(f.events.length, 0);
});

test('nested attachment hover surfaces count as one native draft pill', async t => {
  const f = fixture(t, { afterEmit: ({ card }) => card('visible.txt', { nested: true }) });
  await f.attach();
  assert.equal(f.events.length, 1);
});

test('sendMessage preserves native text drafts without importing or clicking', async t => {
  const f = fixture(t);
  f.editor.innerText = 'native unsent work';
  await assert.rejects(f.c.sendMessage({ threadID: 'native-thread', attachments: [{ localPath: f.filePath, name: 'current.txt' }] }), /desktop_draft/);
  assert.equal(f.editor.innerText, 'native unsent work');
  assert.equal(f.events.length, 0);
  assert.equal(f.clicks(), 0);
});

test('a lost native submission receipt stays indeterminate after exactly one click', async t => {
  const f = fixture(t);
  f.c.waitForComposerSubmission = async () => { throw new Error('receipt missing after click'); };
  await assert.rejects(f.c.sendMessage({ threadID: 'native-thread', attachments: [{ localPath: f.filePath, name: 'current.txt' }] }), { code: 'delivery_indeterminate' });
  assert.equal(f.events.length, 1);
  assert.equal(f.clicks(), 1);
});
