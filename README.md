# Agent Plan 用量监控

一个零依赖的本地 Web 监控面板，实时展示火山方舟（Volcengine Ark）**Agent Plan** 套餐的 5 小时 / 周 / 月三个维度用量，支持阈值告警、历史曲线、静默窗口与每周维护重置。

后端为单文件 Node.js 原生 `http` 服务（无框架、无 `node_modules`），前端为单文件 HTML + 本地托管的 Chart.js 4.4.1（vendored，默认离线可用，副本缺失时自动回退 CDN）。

![Agent Plan 用量实时监控面板](docs/screenshot.png)

## 特性

| 能力 | 说明 |
| --- | --- |
| 实时推送 | SSE（`/api/stream`），前端无需轮询 |
| 混合数据源 | 定时轮询 `arkcli usage plan` 套餐快照 + per-request usage 上报滑动窗口累加 |
| 阈值告警 | `warn` / `critical` 双阈值，强校验 `warn < critical` |
| 静默窗口 | quiet hours 内暂停轮询，`/api/refresh` 可强制绕过 |
| 每周维护重置 | 按 `dayOfWeek` / `hour` / `minute` 调度，也可手动触发 |
| 离线降级 | 拉取失败时回落 `cache.json` 并打 stale 标记 |
| 历史曲线 | 保留最近 24h 点位，上限 `HISTORY_MAX = 2000` |
| 健康检查 | `/api/health`，服务 down 时返回 503 |

## 环境要求

| 项 | 版本 / 说明 |
| --- | --- |
| Node.js | ≥ 18（仅用标准库，无需 `npm install`） |
| arkcli | 已安装并完成登录，能执行 `arkcli usage plan --product agent-plan --format json` |
| 操作系统 | Windows（启动脚本为 PowerShell；服务本体跨平台） |

### 关于 ARKCLI_HOME

`arkcli` 没有 `--config-dir` 之类的 flag，改变其状态目录的**唯一通路**是设置 `USERPROFILE` / `HOME` / `ARKCLI_HOME`。因此 `start-monitor.ps1` 在启动任何子进程之前先注入这三个变量，确保 CLI 读到指定目录下的 `.arkcli\config.yaml`。若你的 arkcli 配置就在默认用户目录，可自行删除这段。

## 快速开始

```powershell
# 1. 准备配置
Copy-Item config.example.json config.json

# 2. 按需修改 start-monitor.ps1 中的 ARKCLI_HOME 路径

# 3. 启动
.\start-monitor.ps1
```

打开 <http://127.0.0.1:8787/>。

启动脚本依次做五件事：注入环境变量 → 确定端口（默认 8787）→ 前置校验（`ARKCLI_HOME` 存在性、`.arkcli\config.yaml`、端口占用）→ `node preflight.js` 验证登录态 → `node server.js`。

也可直接跳过脚本：

```powershell
$env:PORT = '8787'
node server.js
```

## 配置

`config.json`（被 `.gitignore` 排除，从 `config.example.json` 复制）：

```json
{
  "pollIntervalMs": 60000,
  "quietHours": { "enabled": true, "start": 22, "end": 7 },
  "thresholds": { "warn": 80, "critical": 90 },
  "weeklyReset": { "enabled": true, "dayOfWeek": 1, "hour": 0, "minute": 5 }
}
```

| 字段 | 含义 | 约束 |
| --- | --- | --- |
| `pollIntervalMs` | 轮询间隔 | 最小 3000 |
| `quietHours` | 静默窗口，`start`/`end` 为 0-23 整点 | 跨零点写法如 22 → 7 |
| `thresholds.warn` / `.critical` | 告警百分比 | 必须 `warn < critical`，否则 API 返回 400 |
| `weeklyReset.dayOfWeek` | 0=周日，1=周一 | — |

配置变更通过 `/api/config`、`/api/thresholds` 写入即持久化，并记录到 `config-changes.log`。

### 环境变量

| 变量 | 默认 | 作用 |
| --- | --- | --- |
| `PORT` | `8787` | 服务端口 |
| `APM_PRODUCT` | `agent-plan` | arkcli 查询的产品标识 |
| `ARKCLI_HOME` | 空 | arkcli 状态目录 |
| `ALLOW_FAULT_INJECT` | 未设置 | 设为 `1` 才启用 `/api/_fault` 故障注入 |
| `APM_MONITOR_URL` | `http://127.0.0.1:8787` | `ark-wrapper.js` 上报地址 |
| `ARKCLI_PATH` | 自动 `where.exe arkcli` | 指定 arkcli 可执行文件 |

## API

| 路由 | 方法 | 说明 |
| --- | --- | --- |
| `/` `/index.html` | GET | 前端页面 |
| `/api/stream` | GET | SSE 实时推送 |
| `/api/state` | GET | 当前用量 payload |
| `/api/history` | GET | 24h 窗口历史点位 |
| `/api/health` | GET | 健康检查，down 返 503，`?force=1` 跳过 60s 缓存 |
| `/api/refresh` | POST | 手动强制拉取（绕过静默窗口） |
| `/api/config` | GET / POST | 读写 `pollIntervalMs` 与 `quietHours` |
| `/api/thresholds` | POST | 调整告警阈值 |
| `/api/report-usage` | POST | per-request usage 上报，字段 `totalTokens`（有限正数） |
| `/api/maintenance/weekly-reset` | POST | 手动触发周重置 |
| `/api/_fault` | GET | 故障注入，`kind=async\|fatal`，需 `ALLOW_FAULT_INJECT=1` |

响应统一开放 CORS：`Access-Control-Allow-Origin: *`，允许 `GET,POST,OPTIONS`。未匹配路由返回 404 `{ "error": "not found" }`。

## arkcli 透明包装

`ark-wrapper.js` 用于替代直接调用 `arkcli`，在转发子进程输出的同时把本次请求的 token 消耗上报给监控服务：

```powershell
node ark-wrapper.js chat --model doubao-seed-1-6 --prompt "hello"
```

实现要点：

- Windows 上 npm 全局安装的是 `arkcli.cmd`，`spawn` 不会自动补扩展名，因此用 `where.exe arkcli` 解析真实路径
- 子进程 `close` 后从 stdout 提取 JSON 的 `.usage` / `.usage_metadata`，POST 到 `/api/report-usage`
- 上报请求的 `error` 事件被静默吞掉，监控服务未启动时不影响主流程

## 文件说明

| 文件 | 作用 |
| --- | --- |
| `server.js` | 服务主体：轮询调度、SSE、路由、持久化 |
| `index.html` | 单页前端（深色主题 + Chart.js 4.4.1） |
| `chart.umd.min.js` | Chart.js 4.4.1 UMD 本地副本（vendored，MIT，见「第三方库」） |
| `preflight.js` | 启动前登录态预检 |
| `start-monitor.ps1` | 推荐启动入口 |
| `ark-wrapper.js` | arkcli 透明包装 + usage 上报 |
| `config.example.json` | 配置模板 |
| `CHANGELOG-20260822.md` | 开发变更记录 |
| `bugfix-technical-doc.md` | 缺陷分析与修复技术文档 |

以下为运行时产物，已在 `.gitignore` 中排除：`cache.json`、`history.json`、`config.json`、`maintenance.log`、`config-changes.log`。

## 第三方库

运行时 **无 npm 依赖**（`dependencies` 为空，不需要 `npm install`）。唯一的第三方库是前端图表库，以 vendored 方式随仓库分发：

| 项 | 值 |
| --- | --- |
| 名称 | Chart.js |
| 版本 | 4.4.1 |
| 文件 | `chart.umd.min.js`（205,399 字节） |
| SHA-256 | `d2af8974e95271638772e9e9524db5b9a6f58d6ec2d5d781400447b4a31c681e` |
| 上游来源 | `https://cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.min.js` |
| 许可 | MIT（与本项目一致，可直接分发） |
| 交付路由 | `GET /chart.umd.min.js`，白名单静态路由，`ETag` + `immutable` 长缓存 |
| 缺失降级 | 本地副本不存在时服务端返回 404，前端 `document.write` 自动回退上游 CDN |

校验本地副本完整性：

```powershell
(Get-FileHash 'chart.umd.min.js' -Algorithm SHA256).Hash.ToLower()
# 应输出 d2af8974e95271638772e9e9524db5b9a6f58d6ec2d5d781400447b4a31c681e
```

升级版本时需同步三处：`chart.umd.min.js` 文件本身、`index.html` 中 CDN 回退地址的版本号、本表的版本与哈希。

## License

MIT
