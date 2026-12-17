"use strict";

const { createHash } = require("node:crypto");

// 只保存原生队列项与 Prism 请求的对应关系。队列的内容、顺序和生命周期均由桌面决定。
const MAX_THREADS = 64;
const PENDING_MS = 10_000;
const digest = text => createHash("sha256").update(String(text || "").trim().replace(/\r\n/g, "\n")).digest("hex");

function newQueueItem(items, previous, textHash) {
  if (!(previous instanceof Set)) return null;
  const added = items.filter(item => item.id && !previous.has(item.id));
  if (added.length !== 1) return null;
  // 附件消息的预览由桌面生成。正文只能用于排除冲突，不能代替原生 ID。
  if (textHash && digest(added[0].content) !== textHash) return null;
  return added[0];
}

class QueueReceipts {
  constructor() {
    this.threads = new Map();
  }

  // 在串行的桌面提交完成并重新确认前台线程后调用。
  record(threadID, clientID, text, previous, submission) {
    if (!threadID || !clientID || !(previous instanceof Set)) return;
    const state = this.threads.get(threadID) || { links: new Map() };
    this.threads.delete(threadID);
    this.threads.set(threadID, state);
    if (this.threads.size > MAX_THREADS) this.threads.delete(this.threads.keys().next().value);

    // 上一次提交尚未看到条目且两次输入相同，无法确定后来出现的行归属于哪一次。
    const textHash = text ? digest(text) : "";
    const overlap = state.pending && state.pending.until > Date.now() && state.pending.textHash === textHash;
    delete state.pending;
    if (overlap) return;
    if (submission.outcome === "queue_visible" && submission.queue_item_id) {
      state.links.set(submission.queue_item_id, clientID);
    } else if (submission.outcome === "queue_pending") {
      state.pending = { previous, clientID, textHash, until: Date.now() + PENDING_MS };
    }
  }

  // 仅对同一前台线程的真实快照补充字段。空快照清理已离队项，读取异常不进入本方法。
  project(threadID, queue) {
    const state = this.threads.get(threadID);
    if (!state) return queue;
    const items = queue?.items || [];
    const live = new Set(items.map(item => item.id));
    for (const id of state.links.keys()) {
      if (!live.has(id)) state.links.delete(id);
    }
    const pending = state.pending;
    if (pending) {
      if (pending.until <= Date.now()) delete state.pending;
      else if (items.some(item => !pending.previous.has(item.id))) {
        const match = newQueueItem(items, pending.previous, pending.textHash);
        if (match && !state.links.has(match.id)) state.links.set(match.id, pending.clientID);
        delete state.pending;
      }
    }
    if (!state.links.size && !state.pending) this.threads.delete(threadID);
    if (!state.links.size) return queue;
    return {
      ...queue,
      items: items.map(item => state.links.has(item.id)
        ? { ...item, client_message_id: state.links.get(item.id) } : item),
    };
  }
}

module.exports = { QueueReceipts, newQueueItem, digest };
