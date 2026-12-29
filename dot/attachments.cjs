"use strict";

const { open } = require("node:fs/promises");
const path = require("node:path");

// Dot enforces its own account and MIME limits after importing the native Files.
// Match the Hub upload cap; CDP transports disk-backed Files without copying bytes.
const MAX_FILE_BYTES = 100 * 1024 * 1024;
async function prepareAttachments(attachments, fail) {
  const result = [];
  for (const item of attachments || []) {
    const localPath = item?.LocalPath;
    const name = item?.Name || item?.Filename || item?.FileName || (typeof localPath === "string" ? path.basename(localPath).replace(/^\d{3}-/u, "") : "");
    const mimeType = item?.MIMEType || item?.MimeType || "application/octet-stream";
    if (typeof localPath !== "string" || !path.isAbsolute(localPath) || typeof name !== "string" || !name.trim() || /[\x00-\x1f\x7f/\\]/u.test(name) || typeof mimeType !== "string" || /[\r\n]/u.test(mimeType)) {
      throw fail("dot_attachment_invalid", "A Dot attachment has invalid local file metadata.");
    }
    let file;
    try {
      file = await open(localPath, "r");
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > MAX_FILE_BYTES) {
        throw fail("dot_attachment_invalid", "A Dot attachment is not a regular file or exceeds the supported file size.");
      }
      result.push({ localPath, name, mimeType, size: stat.size });
    } catch (error) {
      if (error?.code === "dot_attachment_invalid") throw error;
      throw fail("dot_attachment_invalid", "A Dot attachment could not be read from its local file.");
    } finally {
      await file?.close();
    }
  }
  return result;
}
module.exports = { prepareAttachments };
