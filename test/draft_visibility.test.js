const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { __test } = require("../index.js");

function withRollout(rows, verify) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "prism-draft-visibility-"));
  const file = path.join(directory, "rollout.jsonl");
  try {
    fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
    verify(file);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

test("draft visibility matches decoded multiline user text", () => {
  const marker = "Reply exactly PRISM_DRAFT_E2E_REPLY\no";
  withRollout([
    {
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: `${marker}\n` }],
      },
    },
  ], (file) => {
    assert.equal(__test.rolloutContainsVisibilityMarker(file, marker), true);
  });
});

test("draft visibility does not accept an assistant-only marker", () => {
  const marker = "PRISM_DRAFT_E2E_REPLY";
  withRollout([
    {
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: marker }],
      },
    },
  ], (file) => {
    assert.equal(__test.rolloutContainsVisibilityMarker(file, marker), false);
  });
});

test("draft visibility accepts the submitted image when Codex rewrites its filename", () => {
  const timestamp = "2026-10-14T06:00:00.000Z";
  withRollout([
    {
      type: "response_item",
      timestamp,
      payload: {
        type: "message",
        role: "user",
        content: [{ type: "input_image", name: "codex-clipboard-generated.png" }],
      },
    },
  ], (file) => {
    assert.equal(__test.rolloutContainsVisibilityMarker(file, "Prism-qa-codex-image.png", { allowAttachmentMatch: true, sinceMs: Date.parse(timestamp) - 1000 }), true);
    assert.equal(__test.rolloutContainsVisibilityMarker(file, "Prism-qa-codex-image.png"), false);
    assert.equal(__test.rolloutContainsVisibilityMarker(file, "Prism-qa-codex-image.png", { allowAttachmentMatch: true, sinceMs: Date.parse(timestamp) + 1000 }), false);
  });
});

function submittedUser(text, timestamp, type = "response_item") {
  return type === "event_msg"
    ? { type, timestamp, payload: { type: "user_message", message: text } }
    : { type, timestamp, payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } };
}

test("receipt accepts one layer of Desktop Markdown escapes in the submitted user text", () => {
  const t = "2026-12-28T14:38:00.000Z";
  for (const type of ["response_item", "event_msg"]) {
    for (const [input, stored] of [
      ["查看 hw.model", "查看 hw\\.model"],
      ["~/.codex\n时间 22~23", "\\~/.codex\n时间 22\\~23"],
      ["查看 https://a.com", "查看 https\\://a.com"],
      ["请看 **正文**", "请看 \\*\\*正文\\*\\*"],
      ["原文 hw\\.model", "原文 hw\\\\.model"],
    ]) {
      withRollout([submittedUser(stored, t, type)], file => {
        const match = marker => __test.rolloutContainsVisibilityMarker(file, marker, { sinceMs: Date.parse(t) - 1 });
        assert.ok(match(input), type + " " + input);
        assert.ok(match(stored));
        assert.equal(match(input + "x"), false);
      });
    }
  }
});

test("receipt never strips a requested backslash, unrelated escapes, or user context", () => {
  for (const [input, stored] of [
    ["hw\\.model", "hw.model"], ["C:temp", "C:\\temp"], ["x~x", "x\\\\~x"],
    ["hw.model", "hw\\.model\n## My request:\n其他内容"],
    ["hw.model", "A hw\\.model B"], ["hw.model", "hw-model"],
  ]) {
    withRollout([submittedUser(stored)], file => assert.equal(__test.rolloutContainsVisibilityMarker(file, input), false));
  }
});

test("both user event shapes reject pre-send evidence and invalid timestamps for a timed receipt", () => {
  const sinceMs = Date.parse("2026-12-28T14:38:00.000Z");
  for (const type of ["event_msg", "response_item"]) {
    for (const timestamp of [undefined, "unknown", "2026-12-28T14:37:59.999Z"]) {
      withRollout([submittedUser("hello", timestamp, type)], file => {
        assert.equal(__test.rolloutContainsVisibilityMarker(file, "hello", { sinceMs }), false);
      });
    }
  }
});

test("timed first-message receipts match the whole prompt and allow Codex request wrappers", () => {
  const t = "2026-12-28T14:38:00.000Z";
  const opts = { sinceMs: Date.parse(t) };
  withRollout([submittedUser("prefix hw.model suffix", t)], file => {
    assert.equal(__test.rolloutContainsVisibilityMarker(file, "hw.model", opts), false);
    assert.equal(__test.rolloutContainsVisibilityMarker(file, "hw.model"), true);
  });
  withRollout([submittedUser("context\n## My request:\nhw\\.model", t)], file => {
    assert.equal(__test.rolloutContainsVisibilityMarker(file, "hw.model", opts), true);
    assert.equal(__test.rolloutContainsVisibilityMarker(file, "context", opts), false);
  });
});
