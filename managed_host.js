"use strict";

// macOS shared window discovery is read-only. Only Hub can update the binding
// files; in particular a dead Dot host still records which room to restore.
const fs = require("node:fs");
const path = require("node:path");
const { promisify } = require("node:util");
const { setTimeout: delay } = require("node:timers/promises");
const execFile = promisify(require("node:child_process").execFile);
const { readWindowLease, windowLeasePath } = require("./shared/desktop-host.cjs");

function failure(code) {
  return Object.assign(new Error(code), { code });
}

function check(ctx) {
  ctx?.signal?.throwIfAborted();
  if (ctx?.deadline <= performance.now()) throw failure("host_timeout");
}

// The deadline covers the whole operation (including queueing and body reads).
// A caller timing out must not close the socket of a later request.
async function bounded(ctx, run, onAbort) {
  check(ctx);
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(failure("host_timeout")),
    Math.max(1, ctx.deadline - performance.now()),
  );
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, controller.signal]) : controller.signal;
  const stopped = Promise.withResolvers();
  const abort = () => {
    stopped.reject(signal.reason);
    onAbort?.();
  };
  const stopTimer = () => {
    clearTimeout(timer);
    ctx.deadline = undefined;
  };
  signal.addEventListener("abort", abort, { once: true });
  try {
    const result = await Promise.race([stopped.promise, run(signal, stopTimer, stopped.promise)]);
    check(ctx);
    return result;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
    controller.abort();
  }
}

async function command(file, args, signal) {
  const { stdout } = await execFile(file, args, {
    signal,
    maxBuffer: 4 * 1024 * 1024,
    env: { ...process.env, LC_ALL: "C" },
  });
  return stdout;
}

function records(dir) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (e) {
    if (e.code === "ENOENT") return [];
    throw failure("host_unverified");
  }
  return names
    .filter((name) => name.endsWith("-window.json"))
    .map((name) => {
      const entry = readWindowLease(path.join(dir, name), { requireLive: false });
      if (!entry) throw failure("host_unverified");
      return entry;
    });
}

function sharedDirectory() {
  if (process.platform !== "darwin") return null;
  const dir = path.dirname(windowLeasePath("codex"));
  try {
    if (!records(dir).some((r) => r.shared_window)) return null;
  } catch {
    // A damaged lease must not turn a shared window into an exclusive one.
  }
  return dir;
}

function sharedOptions(options, profile, app) {
  if (options.sharedHost) return options.sharedHost;
  // Explicit CDP endpoints are never silently redirected to another process.
  if (process.env.PRISM_CODEX_CDP_URL || options.cdpUrl || process.env.PRISM_CODEX_CDP_PORT || options.cdpPort)
    return null;
  const dir = sharedDirectory();
  if (!dir) return null;
  if (app.endsWith(".app")) app = path.join(app, "Contents/MacOS/ChatGPT");
  return { dir, profile, app };
}

function rootCandidate(rows, app, leases) {
  // kill(pid, 0) also succeeds for zombies. Compare the same LC_ALL=C
  // timestamp as Hub and use comm (not a match on a helper's command line).
  const processes = new Map();
  for (const line of rows.split("\n")) {
    const m = line.match(/^\s*(\d+)\s+(\S+)\s+(.{24})\s+(.+?)\s*$/);
    if (m && !m[2].startsWith("Z")) processes.set(+m[1], { pid: +m[1], start: m[3], app: m[4] });
  }
  const candidates = [...processes.values()].filter((row) => row.app === app);
  if (!candidates.length) throw failure("host_stopped");
  if (candidates.length !== 1) throw failure("host_ambiguous");
  const host = candidates[0];
  const hints = [];
  for (const lease of leases) {
    if (!lease.shared_window || lease.phase !== "ready") continue;
    const row = processes.get(lease.host_pid);
    if (!row) continue;
    if (!lease.host_start) throw failure("host_unverified");
    if (row.start !== lease.host_start) continue;
    if (row !== host) throw failure("host_ambiguous");
    hints.push(lease);
  }
  return { ...host, hints };
}

async function scan(source, signal, isMain, userDataDir) {
  const { dir, profile, app, run = command, fetch: request = globalThis.fetch } = source;
  const entries = records(dir);
  const snapshot = await run("/bin/ps", ["-axww", "-o", "pid=,state=,lstart=,comm="], signal);
  const { pid, start, hints } = rootCandidate(snapshot, app, entries);
  const confirm = async () => {
    const line = (await run("/bin/ps", ["-ww", "-p", String(pid), "-o", "lstart=,command="], signal)).trim();
    const cmd = line.slice(24).trim();
    if (line.slice(0, 24) !== start || (cmd !== app && !cmd.startsWith(app + " "))) throw failure("host_changed");
    const directory = userDataDir(cmd);
    if (
      !directory ||
      path.resolve(directory) !== path.resolve(profile) ||
      !/(?:^|\s)--remote-debugging-port(?:=|\s+)0(?:\s|$)/.test(cmd)
    )
      throw failure("host_unmanaged");
  };
  await confirm();
  const listeners = await run(
    "/usr/sbin/lsof",
    ["-nP", "-a", "-p", String(pid), "-iTCP", "-sTCP:LISTEN"],
    signal,
  ).catch((e) => {
    if (e.code === 1 && !e.stderr) return "";
    throw e;
  });
  const origins = new Set();
  for (const m of listeners.matchAll(/\bTCP (127\.0\.0\.1:\d+) \(LISTEN\)/g)) origins.add("http://" + m[1]);
  const pages = [];
  await Promise.all(
    [...origins].map(async (origin) => {
      try {
        const response = await request(origin + "/json/list", { signal, redirect: "error", cache: "no-store" });
        if (!response.ok) {
          await response.body?.cancel();
          return;
        }
        const targets = await response.json();
        if (!Array.isArray(targets)) return;
        for (const target of targets) {
          if (
            !isMain(target) ||
            !/^[a-z0-9_-]{1,128}$/i.test(target.id || "") ||
            target.webSocketDebuggerUrl !== origin.replace("http:", "ws:") + "/devtools/page/" + target.id
          )
            continue;
          if (entries.some((r) => !r.shared_window && r.target_id === target.id)) continue;
          pages.push({ pid, start, origin, target, key: JSON.stringify([profile, pid, start, origin, target.id]) });
        }
      } catch {
        signal.throwIfAborted();
      }
    }),
  );
  signal.throwIfAborted();
  if (!pages.length) throw failure("workspace_pending");
  const verified = pages.filter((p) => hints.some((h) => h.cdp_origin === p.origin && h.target_id === p.target.id));
  if (verified.length > 1 || (!verified.length && pages.length !== 1)) throw failure("workspace_ambiguous");
  await confirm();
  return verified[0] || pages[0];
}

// Share only in-flight discovery, never a cached permission to control a page.
// Validation after taking the cross-process lock always uses a fresh snapshot.
const flights = new Map();
async function probe(source, signal, isMain, userDataDir, fresh) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await scan(source, signal, isMain, userDataDir);
    } catch (error) {
      signal.throwIfAborted();
      if (!/^(host|workspace)_/.test(error.code)) throw failure("host_unverified");
      if (fresh || attempt || !["workspace_pending", "host_changed"].includes(error.code)) throw error;
      await delay(200, undefined, { signal });
    }
  }
}

async function discover(source, ctx, isMain, userDataDir, fresh = false) {
  const deadline = Math.min(ctx.deadline ?? Infinity, performance.now() + (fresh ? 400 : 1500));
  return bounded({ deadline, signal: ctx.signal }, async (signal) => {
    // Install cancellation before starting any I/O. Even synchronous process
    // creation can exhaust a short deadline.
    if (fresh) return probe(source, signal, isMain, userDataDir, true);
    const key = JSON.stringify([source.dir, source.profile, source.app]);
    let flight = flights.get(key);
    if (!flight) {
      const owner = new AbortController();
      const timeout = setTimeout(() => owner.abort(failure("host_timeout")), 1500);
      const clear = () => {
        clearTimeout(timeout);
        if (flights.get(key) === flight) flights.delete(key);
      };
      flight = { owner, callers: 0, clear };
      flight.promise = probe(source, owner.signal, isMain, userDataDir, false).finally(clear);
      flights.set(key, flight);
    }
    flight.callers++;
    const leave = () => {
      if (--flight.callers === 0) {
        flight.clear();
        flight.owner.abort();
      }
    };
    signal.addEventListener("abort", leave, { once: true });
    if (signal.aborted) leave();
    return flight.promise;
  });
}

module.exports = { sharedDirectory, sharedOptions, discover, check, bounded, failure };
