"use strict";

const { diagnoseCodexMainPage } = require("../codex_cdp");

async function main() {
  if (process.platform !== "win32") {
    console.error("此检测需要在 Windows 目标机器运行，不会启动、关闭或重启 Codex。");
    process.exitCode = 2;
    return;
  }
  console.error("正在只读检查 Windows Codex 进程、端口与主工作区；不会修改端口文件。");
  const result = await diagnoseCodexMainPage({
    onDiagnostic: (message) => console.error(`连接诊断：${message}`),
  });
  console.log(JSON.stringify({ CDP服务可达: result.reachable, Codex主工作区可达: result.page }));
  if (!result.page) {
    console.error("检测未通过：请核对 Hub 与 Codex 的用户/权限、应用路径、数据目录，以及是否残留固定 CDP 配置。");
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(`Windows 连接检测失败：${error.message}`);
  process.exitCode = 1;
});
