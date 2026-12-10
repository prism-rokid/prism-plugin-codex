# Windows 连接验收

本次修复涉及 Codex 插件及 Hub 的桌面托管代码，必须同时部署两端修复。插件仍使用 Node 22；没有改版本号或发布 tag。

## 修复契约

- CDP 监听地址与端口一起保留，支持 IPv4、IPv6 回环，不扫描任意端口。
- Windows 自动发现必须绑定唯一主进程、明确的 Codex 安装身份与完整数据目录，不把普通 ChatGPT 当作 Store Codex。
- 路径比较处理大小写、分隔符及长路径前缀，不能接受目录前缀。
- 端口文件不是实例证明；文件无效时回退到已确认 PID 的监听地址，观察连接不会删除文件。
- 显式 CDP URL/端口属于开发者指定目标，失败时明确报错，不自动连接其他实例。仅指定端口时同时探测 IPv4/IPv6 回环。
- HTTP 请求、正文及重试受连接预算限制；进程查询失败不再等同于“没有进程”。
- Store 托管启动使用包上下文，含空格/中文的参数保留引号。确认旧实例退出之后才允许清理启动文件。

## 自动测试

在插件仓库执行：

```powershell
node --version
npm ci
npm test
```

`test/windows_connection.test.js` 在 Windows 上额外执行真实系统监听查询；其他宿主会明确跳过这一项。连接 CI 的 Windows runner 是 Windows Server，不等同于 Win11 桌面/Store 验收。

在已经通过 Hub 托管启动 Codex 的 Win11 机器上执行只读检查：

```powershell
node scripts/check-windows-connection.cjs
```

退出码 0 表示当前 CDP 主工作区可达，不证明 Composer 发送、审批等功能已经通过端到端测试。检测不会启动/关闭应用、发送消息或删除文件。

## Win11 发布前验收

需要在普通安装版和 Microsoft Store 版分别执行以下场景，记录 Windows、Codex、Hub 和插件的版本：

| 场景 | 预期结果 |
| --- | --- |
| 普通权限冷启动、连接 | 主工作区可达，Hub Runtime 正常 |
| 数据目录含中文和空格 | Hub 与插件连接到同一个目录，不新建错误 profile |
| Codex 重启后随机端口变化 | 不依赖旧固定端口，重新发现新监听 |
| Hub 重启、Codex 保持运行 | 重新发现现有实例，无需重启 Codex |
| 端口文件缺失或失效 | 从同一 PID 监听地址恢复，不删除文件 |
| classic、Store、普通 ChatGPT 同时运行 | 仅绑定指定 Codex/profile；无法唯一确定时明确拒绝 |
| 请求/正文无响应 | 超时退出，不永久卡住 |
| CIM/NetTCPIP 模块查询失败 | WMI/netstat 回退；全部失败显示查询错误 |
| Hub 与 Codex 权限不一致 | 显示命令行/目录无法确认，不猜端口或自动杀进程 |
| 新建临时会话后远程发送 | 消息提交成功、响应可见、停止/重连正常 |

重启前保存草稿；权限不一致时先正常退出并以同一用户、同一权限级别重启，不应默认要求管理员权限。自动化测试和跨平台编译不能替代 Win11 桌面实机验收，未实测的场景不能标记为通过。
