const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const http = require("node:http");
const { CodexDesktopController, __test: helpers } = require("../codex_cdp");

const page = { type: "page", url: "app://-/index.html", webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/main" };

test("跨平台旧实例检查不把查询进程和 Chromium 子进程当作应用", async () => {
  const processes = await helpers.listCodexProcesses({ platform: "darwin", execute: async (command) => {
    assert.equal(command, "/bin/ps");
    return [
      "1 /Applications/Codex.app/Contents/MacOS/Codex --remote-debugging-port=0",
      "2 /bin/sh -lc ps ax -o pid=,command= | rg Codex",
      "3 rg -i Codex",
      "4 /Applications/Codex.app/Contents/MacOS/Codex --type=renderer",
    ].join("\n");
  } });
  assert.deepEqual(processes.map((proc) => proc.pid), [1]);
});

for (const stage of ["请求", "正文"]) {
  test(`CDP ${stage}无响应时必须在连接预算内退出`, async () => {
    const original = global.fetch;
    let signal;
    global.fetch = async (_url, options) => {
      signal = options.signal;
      if (stage === "请求") return new Promise(() => {});
      return { ok: true, json: () => new Promise(() => {}) };
    };
    const controller = new CodexDesktopController({ connectTimeoutMs: 40 });
    try {
      const result = await Promise.race([
        controller.fetchPageTarget("http://127.0.0.1:9222/json/list").then(() => "成功", () => "已超时"),
        new Promise((resolve) => setTimeout(() => resolve("仍卡住"), 160)),
      ]);
      assert.equal(result, "已超时");
      assert.equal(signal.aborted, true);
    } finally {
      global.fetch = original;
    }
  });
}

test("Windows 监听发现保留 IPv6 地址并排除非回环监听", () => {
  assert.deepEqual(helpers.windowsListeningURLsFromJSON(JSON.stringify([
    { LocalAddress: "::1", LocalPort: 9222 },
    { LocalAddress: "127.0.0.1", LocalPort: 9223 },
    { LocalAddress: "::ffff:127.0.0.1", LocalPort: 9224 },
    { LocalAddress: "0.0.0.0", LocalPort: 9225 },
    { LocalAddress: "::1", LocalPort: 0 },
  ])), ["http://[::1]:9222/json/list", "http://127.0.0.1:9223/json/list", "http://127.0.0.1:9224/json/list"]);
});

test("Windows CIM 查询失败时使用 WMI，并保留中文可执行路径", async () => {
  const calls = [];
  const result = await helpers.listCodexProcesses({ platform: "win32", execute: async (command, args) => {
    calls.push({ command, script: args.at(-1) });
    if (args.at(-1).includes("Get-CimInstance")) throw new Error("CIM 不可用");
    return JSON.stringify([{ ProcessId: 10, Name: "Codex.exe", CommandLine: '"C:\\测试 用户\\Codex.exe"', ExecutablePath: "C:\\测试 用户\\Codex.exe" }]);
  } });
  assert.equal(result[0].executable, "C:\\测试 用户\\Codex.exe");
  assert.match(calls[1].script, /Get-WmiObject/);
  assert.ok(calls.every((call) => call.command === "powershell.exe"));
});

test("Windows 查询全部失败时必须报错，不能伪装成没有进程", async () => {
  await assert.rejects(helpers.listCodexProcesses({ platform: "win32", execute: async () => { throw new Error("权限不足"); } }), /不能按“未运行”处理/);
  assert.deepEqual(await helpers.listCodexProcesses({ platform: "win32", execute: async () => "[]" }), []);
});

test("Windows 端口查询失败时 netstat 回退仍按 PID、地址和监听状态筛选", async () => {
  const options = {
    platform: "win32", env: {},
    listProcesses: async () => [{ pid: 101, executable: "C:\\Apps\\Codex.exe", command: 'Codex.exe --user-data-dir=C:\\profile --remote-debugging-port=0' }],
    execute: async (command, args) => {
      if (command === "powershell.exe") throw new Error("模块不可用");
      assert.equal(command, "netstat.exe");
      assert.deepEqual(args, ["-ano"], "不能用仅枚举 IPv4 TCP 的协议过滤漏掉 IPv6");
      return [
        "TCP [::1]:9222 [::]:0 LISTENING 101",
        "TCP 127.0.0.1:9223 0.0.0.0:0 LISTENING 102",
        "TCP 127.0.0.1:9224 127.0.0.1:443 ESTABLISHED 101",
        "TCP 0.0.0.0:9225 0.0.0.0:0 LISTENING 101",
      ].join("\n");
    },
  };
  assert.deepEqual(await helpers.managedCdpListURLs("c:/profile", options), ["http://[::1]:9222/json/list"]);
});

test("Windows 命令行不可读以及同 profile 多实例必须拒绝猜测", async () => {
  const proc = { pid: 101, executable: "C:\\Apps\\Codex.exe", command: 'Codex.exe --user-data-dir=C:\\profile --remote-debugging-port=0' };
  const options = { platform: "win32", env: {}, listProcesses: async () => [proc, { ...proc, pid: 102 }] };
  await assert.rejects(helpers.managedCdpListURLs("c:/profile", options), /2 个 CDP 主进程/);
  options.listProcesses = async () => [{ ...proc, command: "" }];
  await assert.rejects(helpers.managedCdpListURLs("c:/profile", options), /同一权限级别/);
});

test("Store 启动完整引用含空格中文目录，并通过包上下文传入调试参数", () => {
  const profile = "C:\\Users\\测试 用户\\Codex";
  const arg = "--user-data-dir=" + profile;
  const script = helpers.windowsStoreLaunchScript("C:\\Program Files\\WindowsApps\\OpenAI.Codex_1\\app\\ChatGPT.exe", [arg, "--remote-debugging-port=0"]);
  assert.match(script, /Invoke-CommandInDesktopPackage/);
  assert.ok(script.includes('"' + arg + '" --remote-debugging-port=0'));
  assert.equal(helpers.processUserDataDir('Codex.exe "' + arg + '" --remote-debugging-port=0'), profile);
  assert.equal(helpers.quoteWindowsArgument('C:\\有 空格\\'), '"C:\\有 空格\\\\"');
});

test("真实 HTTP 服务不发送响应或不结束正文时连接有硬超时", async () => {
  for (const stage of ["请求", "正文"]) {
    const server = http.createServer((_request, response) => {
      if (stage === "正文") { response.writeHead(200); response.write("["); }
    });
    await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    const controller = new CodexDesktopController({ connectTimeoutMs: 80 });
    try {
      const started = Date.now();
      await assert.rejects(controller.fetchPageTarget(`http://127.0.0.1:${server.address().port}/json/list`), /超时/);
      assert.ok(Date.now() - started < 800, "真实请求必须被取消，而不是等待系统网络超时");
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  }
});

for (const host of ["127.0.0.1", "::1"]) {
  test(`Win 系统查询可以发现当前测试进程的真实 ${host} 监听`, { skip: process.platform !== "win32" }, async () => {
    const server = http.createServer((_request, response) => { response.writeHead(200); response.end(JSON.stringify([page])); });
    await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, host, resolve); });
    const profile = path.join(os.tmpdir(), "prism 测试", "Codex");
    try {
      const urls = await helpers.managedCdpListURLs(profile, {
        listProcesses: async () => [{ pid: process.pid, executable: "C:\\Codex\\Codex.exe", command: `Codex.exe "--user-data-dir=${profile}" --remote-debugging-port=0` }],
      });
      const expected = `http://${host === "::1" ? "[::1]" : host}:${server.address().port}/json/list`;
      assert.ok(urls.includes(expected), "真实系统端口查询必须返回当前 PID 的端口");
      assert.deepEqual(await new CodexDesktopController().fetchPageTarget(expected), page);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });
}

test("Windows profile 比较忽略大小写和长路径前缀，但不接受目录前缀", () => {
  const options = { platform: "win32" };
  const proc = { command: 'Codex.exe --user-data-dir="\\\\?\\C:\\Users\\ME\\Codex" --remote-debugging-port=0' };
  assert.equal(helpers.processMatchesUserDataDir(proc, "c:/users/me/codex/", "", options), true);
  assert.equal(helpers.processMatchesUserDataDir(proc, "c:/users/me/codex-backup", "", options), false);
});

test("Windows 普通启动的 Store、classic 和 ChatGPT 不能混淆", () => {
  const options = { platform: "win32", env: { APPDATA: "C:\\Users\\me\\AppData\\Roaming" } };
  const classicDir = "C:\\Users\\me\\AppData\\Roaming\\Codex";
  const storeDir = classicDir + "\\web\\Codex";
  const store = { executable: "C:\\Program Files\\WindowsApps\\OpenAI.Codex_1\\app\\ChatGPT.exe", command: "ChatGPT.exe --remote-debugging-port=0" };
  const classic = { executable: "C:\\Apps\\Codex\\Codex.exe", command: "Codex.exe --remote-debugging-port=0" };
  const chatgpt = { executable: "C:\\Program Files\\WindowsApps\\OpenAI.ChatGPT_1\\app\\ChatGPT.exe", command: "ChatGPT.exe --remote-debugging-port=0" };
  assert.equal(helpers.processMatchesUserDataDir(store, storeDir, classicDir, options), true);
  assert.equal(helpers.processMatchesUserDataDir(store, classicDir, classicDir, options), false);
  assert.equal(helpers.processMatchesUserDataDir(classic, classicDir, storeDir, options), true);
  assert.equal(helpers.processMatchesUserDataDir(chatgpt, classicDir, classicDir, options), false);
});

test("旧的指定端口文件失败后回退到已确认实例的监听地址，且不删除文件", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "prism-codex-port-"));
  const file = path.join(root, "DevToolsActivePort");
  fs.writeFileSync(file, "9999\n/devtools/browser/old\n");
  const controller = new CodexDesktopController({ userDataDir: root, devtoolsFile: file, connectTimeoutMs: 200 });
  controller.discoverCdpURLs = async () => ["http://[::1]:9222/json/list"];
  const attempts = [];
  controller.fetchPageTarget = async (url) => {
    attempts.push(url);
    if (url.includes("9999")) throw new Error("旧端口");
    return page;
  };
  try {
    assert.deepEqual(await controller.resolvePageTarget(), page);
    assert.ok(attempts.includes("http://[::1]:9222/json/list"));
    assert.equal(fs.readFileSync(file, "utf8"), "9999\n/devtools/browser/old\n");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Windows 旧端口被其他 Codex 复用时也必须只连接已确认 PID 的地址", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "prism-codex-reused-port-"));
  const file = path.join(root, "DevToolsActivePort");
  fs.writeFileSync(file, "9999\n/devtools/browser/old\n");
  const originalFetch = global.fetch;
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  const calls = [];
  const controller = new CodexDesktopController({ userDataDir: root, devtoolsFile: file, connectTimeoutMs: 100, onDiagnostic: () => {} });
  controller.discoverCdpURLs = async () => ["http://127.0.0.1:9222/json/list"];
  global.fetch = async (url) => {
    calls.push(url);
    return { ok: true, json: async () => [page] };
  };
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  try {
    assert.deepEqual(await controller.resolvePageTarget(), page);
    assert.deepEqual(calls, ["http://127.0.0.1:9222/json/list"]);
    assert.ok(fs.existsSync(file));
  } finally {
    Object.defineProperty(process, "platform", platform);
    global.fetch = originalFetch;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("多个已确认地址并行探测，卡住的地址不能阻塞可用候选", async () => {
  const originalFetch = global.fetch;
  global.fetch = async (url) => url.includes("9999") ? new Promise(() => {}) : { ok: true, json: async () => [page] };
  try {
    const controller = new CodexDesktopController({ connectTimeoutMs: 100 });
    assert.deepEqual(await controller.fetchPageTargetURLs(["http://127.0.0.1:9999/json/list", "http://[::1]:9222/json/list"], Date.now() + 100), page);
  } finally {
    global.fetch = originalFetch;
  }
});
