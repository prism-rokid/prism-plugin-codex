"use strict";

const { execFile, spawn } = require("node:child_process");
const { once } = require("node:events");
const { setTimeout: delay } = require("node:timers/promises");
const { promisify } = require("node:util");

const run = promisify(execFile);
// NSScreen supplies the CoreGraphics IDs even when a Mac mini's external
// displays are asleep. A missing/mirrored screen or an empty list is ambiguous.
const displayProbe = `
ObjC.import("AppKit");
ObjC.import("CoreGraphics");
function run() {
  const screens = $.NSScreen.screens;
  const count = Number(screens.count);
  const online = Ref();
  if (!count || $.CGGetOnlineDisplayList(0, null, online) !== 0 || online[0] !== count) return "unknown";
  const seen = new Set();
  for (let i = 0; i < count; i++) {
    const description = screens.objectAtIndex(i).deviceDescription;
    const id = ObjC.unwrap(description.objectForKey("NSScreenNumber"));
    if (!id || !$.CGDisplayIsOnline(id) || seen.has(id)) return "unknown";
    seen.add(id);
    if (!$.CGDisplayIsAsleep(id)) return "awake";
  }
  return "asleep";
}`;

async function readDisplayState(execute = run) {
  try {
    const { stdout } = await execute("/usr/bin/osascript", ["-l", "JavaScript", "-e", displayProbe],
      { timeout: 850, maxBuffer: 4096 });
    const state = stdout.trim();
    if (state === "awake" || state === "asleep") return state;
  } catch {}
  return "unknown";
}

async function wakeDisplay() {
  const child = spawn("/usr/bin/caffeinate", ["-u", "-t", "5"], { stdio: "ignore" });
  await once(child, "spawn");
  child.unref();
}

async function prepareDisplayForSend({ platform = process.platform, read = readDisplayState,
  wake = wakeDisplay, wait = delay } = {}) {
  if (platform !== "darwin") return "unknown";
  const state = await read();
  if (state !== "asleep") return state;
  try {
    await wake();
    const deadline = performance.now() + 2200;
    for (let attempt = 0; attempt < 8 && performance.now() < deadline; attempt++) {
      await wait(150);
      if (await read() === "awake") return "woke";
    }
  } catch {}
  return "failed";
}

module.exports = { prepareDisplayForSend, readDisplayState };
