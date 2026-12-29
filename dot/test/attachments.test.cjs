"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { mkdtemp, writeFile, rm } = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { prepareAttachments } = require("../attachments.cjs");
const fail = (code, message) => Object.assign(new Error(message), { code });
test("Dot reads SDK MimeType and preserves supplied names across Hub file prefixes", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dot-attachments-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const LocalPath = path.join(dir, "000-original.txt");
  await writeFile(LocalPath, "hello");
  const [file] = await prepareAttachments([{ LocalPath, Name: "原始文件.txt", MimeType: "text/plain" }], fail);
  assert.deepEqual(file, { name: "原始文件.txt", mimeType: "text/plain", size: 5, localPath: LocalPath });
  assert.equal((await prepareAttachments([{ LocalPath }], fail))[0].name, "original.txt");
  for (const attachment of [{ LocalPath: dir }, { LocalPath: "relative.txt" }, { LocalPath, Name: "../wrong.txt" }, { LocalPath: path.join(dir, "missing") }]) {
    await assert.rejects(prepareAttachments([attachment], fail), { code: "dot_attachment_invalid" });
  }
});
