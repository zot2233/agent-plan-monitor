# Agent Plan Monitor — Bug 修复技术文档

> 项目：Agent Plan 用量实时监控服务  
> 文件范围：`server.js`、`index.html`、`ark-wrapper.js`  
> 修复日期：2026-08-21  
> 文档版本：1.0

---

## 一、文档整理与规范化

### [B1] Windows 下 arkcli 可执行文件路径解析失败（server.js:214-230）

**问题描述**

Windows 平台通过 `npm install -g` 安装的 arkcli 实际生成的是 `arkcli.cmd`（npm shim），而 Node.js `child_process.execFile` 不会自动补全 `.cmd` 扩展名，直接调用 `'arkcli'` 会触发 `ENOENT` 错误，导致服务启动后首次拉取即失败。

**解决方案**

新增 `resolveArkcliPath()` 函数，通过 `where.exe arkcli` 查找系统 PATH 中的完整文件路径，优先选取 `.cmd` 后缀项（npm shim），其次取第一个匹配项。同时支持 `ARKCLI_PATH` 环境变量直接指定路径。在非 Windows 平台直接返回 `'arkcli'`。

**代码变更位置**

- [server.js:214-230](file:///d:/agent-plan-monitor/server.js#L214-L230) — `resolveArkcliPath()` 函数
- [server.js:232](file:///d:/agent-plan-monitor/server.js#L232) — 模块加载时调用并缓存 `ARKCLI_BIN`
- [ark-wrapper.js:20-29](file:///d:/agent-plan-monitor/ark-wrapper.js#L20-L29) — 同步修复 wrapper 中的路径解析

**验证结果**

服务启动后 `callArkcli()` 成功 spawn 子进程，不再报 ENOENT。

---

### [B2] 静默窗口跨零点判断错误（server.js:149-155）

**问题描述**

静默窗口配置为 `22:00 - 07:00`（跨零点）时，原判断逻辑使用简单的 `h >= start && h < end`，在 23:00、00:00-06:00 等时段均返回 `false`，导致静默窗口失效、定时采样在凌晨持续运行。

**解决方案**

重写 `isQuietNow()` 判断逻辑：当 `start < end`（同日区间，如 08-12）用 `h >= start && h < end`；当 `start > end`（跨零点区间，如 22-07）用 `h >= start || h < end`。当 `start === end` 返回 `false`（无静默）。

**代码变更位置**

- [server.js:149-155](file:///d:/agent-plan-monitor/server.js#L149-L155) — `isQuietNow()` 函数

**验证结果**

通过 `config-changes.log` 可见静默参数在 22:00 / 07:00 时刻正确触发状态翻转。

---

### [B3] 超大请求体导致连接挂起（server.js:424-449）

**问题描述**

`POST /api/report-usage` 接口的 `readBody()` 函数无请求体大小限制，恶意或异常客户端发送超大 body 会导致 Node.js 进程内存膨胀、连接长时间挂起。

**解决方案**

在 `readBody()` 中累加 buffer 长度，当 `buf.length > 1e6`（约 1MB）时立即调用 `req.destroy()` 断开连接并返回空对象 `{}`。同时设置 `done` 标志防止 `finish()` 重复调用。

**代码变更位置**

- [server.js:424-449](file:///d:/agent-plan-monitor/server.js#L424-L449) — `readBody()` 函数，第 435-438 行为限制逻辑

**验证结果**

测试日志确认：发送 >1MB body 时 `elapsed=69ms` 快速返回，连接不再挂起（虽有连接重置错误，但服务不阻塞）。

---

### [B4] 并发请求触发多个 arkcli 子进程（server.js:292-353）

**问题描述**

当多个 HTTP 请求（SSE 重连、手动刷新、定时轮询）同时触发 `fetchOnce()` 时，会 spawn 多个 `arkcli` 子进程，造成 CPU 和内存浪费，且 arkcli 内部状态可能冲突。

**解决方案**

引入模块级互斥变量 `fetchInFlight`（Promise 引用）。`fetchOnce()` 入口检查：若 `fetchInFlight` 非空则 `await` 复用该 Promise 并返回 `false`（表示未发起独立拉取）。实际拉取赋值给 `fetchInFlight`，`finally` 块中清理为 `null`。

**代码变更位置**

- [server.js:71](file:///d:/agent-plan-monitor/server.js#L71) — `let fetchInFlight = null;` 声明
- [server.js:293-296](file:///d:/agent-plan-monitor/server.js#L293-L296) — 复用进行中请求
- [server.js:298-352](file:///d:/agent-plan-monitor/server.js#L298-L352) — IIFE 赋值 + `finally` 清理

**验证结果**

并发请求场景下仅一个 arkcli 子进程运行，后续请求复用结果。

---

### [B5] 环境变量覆盖的采样间隔被错误写回配置文件（server.js:48-51, 96-102, 117-129）

**问题描述**

`APM_POLL_MS` 环境变量临时覆盖 `pollIntervalMs` 后，当 `saveConfig()` 被调用（如修改阈值、修改静默窗口）时，环境变量覆盖值被持久化到 `config.json`，导致下次重启时临时覆盖变成了永久配置。

**解决方案**

引入两个标志变量：
- `envOverridePoll`（布尔）：标记 `pollIntervalMs` 是否被环境变量覆盖
- `filePollIntervalMs`（数字）：保存配置文件中的原始 `pollIntervalMs` 值

`saveConfig()` 中检测 `envOverridePoll` 为 true 时，将 `toWrite.pollIntervalMs` 替换为 `filePollIntervalMs`。用户通过 API 主动修改 `pollIntervalMs` 时，解除环境变量覆盖（`envOverridePoll = false`）。

**代码变更位置**

- [server.js:48-51](file:///d:/agent-plan-monitor/server.js#L48-L51) — 标志变量声明
- [server.js:96-102](file:///d:/agent-plan-monitor/server.js#L96-L102) — `loadConfig()` 中处理环境变量覆盖
- [server.js:107](file:///d:/agent-plan-monitor/server.js#L107) — 记录文件原值
- [server.js:117-129](file:///d:/agent-plan-monitor/server.js#L117-L129) — `saveConfig()` 中防止污染
- [server.js:509-510](file:///d:/agent-plan-monitor/server.js#L509-L510) — API 修改时解除覆盖

**验证结果**

测试日志确认：`APM_POLL_MS=15000` 启动后 kill 进程，`config.json` 中 `pollIntervalMs` 仍为 `30000`，B5 PASS。

---

### [B6] 前端卡片 DOM 全量重建导致闪烁（index.html:546-568, 573-582）

**问题描述**

`renderSnapshot()` 每次收到 SSE 快照时通过 `innerHTML` 重建所有卡片和明细行 DOM，导致页面闪烁、Chart.js 重绘卡顿，尤其在 30s 采样间隔下体验差。

**解决方案**

实现基于 `Map` 的 DOM 元素缓存：
- `cardCache`（Map）：`label -> { root, pctEl, numsEl, barEl, fillEl, resetEl }`
- `rowCache`（Map）：`label -> { root, label, used, total, pct, reset }`

`getCardEl(label)` / `getRowEl(label)` 按 label 查找缓存，不存在时创建新元素并缓存。`renderSnapshot()` 中遍历 `snap.periods`，对每个 period 获取缓存引用并局部更新文本和样式。使用 `DocumentFragment` 批量插入新元素，最后清除不再活跃的 label 对应的 DOM 节点。

**代码变更位置**

- [index.html:546-568](file:///d:/agent-plan-monitor/index.html#L546-L568) — `cardCache` 和 `getCardEl()`
- [index.html:573-582](file:///d:/agent-plan-monitor/index.html#L573-L582) — `rowCache` 和 `getRowEl()`
- [index.html:630-668](file:///d:/agent-plan-monitor/index.html#L630-L668) — `renderSnapshot()` 中的局部更新逻辑

**验证结果**

快照更新时页面无闪烁，DOM 元素复用，仅文本和样式类名变化。

---

### [B7] Chart.js 图表每次重建 Canvas 上下文（index.html:709-745）

**问题描述**

`drawChart()` 每次调用都创建新的 `Chart` 实例，导致 Canvas 2D 上下文重建、动画闪烁、内存泄漏（旧实例未销毁）。

**解决方案**

在 `drawChart()` 入口检查 `chart` 变量是否已存在。若存在，仅替换 `chart.data.labels` 和各 `datasets[].data`，然后调用 `chart.update('none')`（'none' 禁用动画，立即重绘）。仅在首次调用（`chart === null`）时创建新 `Chart` 实例。

**代码变更位置**

- [index.html:715-723](file:///d:/agent-plan-monitor/index.html#L715-L723) — 增量更新分支
- [index.html:724-744](file:///d:/agent-plan-monitor/index.html#L724-L744) — 首次创建分支

**验证结果**

图表更新流畅无闪烁，`loadHistory()` 在每次 SSE 消息时调用不再造成性能问题。

---

### [B8] 静默窗口边界切换依赖轮询导致延迟（server.js:633-668）

**问题描述**

静默窗口的进入/退出依赖 `pollTimer` 的定时轮询检测 `isQuietNow()`，在 30s 采样间隔下，恢复采样时刻可能延迟最多 30s。且恢复后不会立即拉取一次，需要等待下一个采样周期。

**解决方案**

新增 `scheduleQuietBoundary()` 函数，使用 `setTimeout` 精确调度到 `nextBoundary()` 时刻：
1. 计算下一次状态切换的精确时间（静默→恢复或恢复→静默）
2. 设置 `quietBoundaryTimer` 定时器到该时刻
3. 触发时翻转 `quietLogged` 标志，广播状态变更
4. 若从静默恢复采样，立即调用 `fetchOnce()` 补一次拉取
5. 递归调用 `scheduleQuietBoundary()` 排定下一次边界

防御措施：delay 异常（非有限数、<=0、>24h）时 fallback 到 60s 轮询。配置变更时通过 `scheduleQuietBoundary()` 重新排定。

**代码变更位置**

- [server.js:638](file:///d:/agent-plan-monitor/server.js#L638) — `let quietBoundaryTimer = null;`
- [server.js:640-668](file:///d:/agent-plan-monitor/server.js#L640-L668) — `scheduleQuietBoundary()` 函数
- [server.js:541-543](file:///d:/agent-plan-monitor/server.js#L541-L543) — 配置变更时重新排定
- [server.js:691](file:///d:/agent-plan-monitor/server.js#L691) — 服务启动时初始化

**验证结果**

日志显示 `[quiet] next boundary scheduled at ...` 精确到秒级，边界时刻自动触发状态翻转。

---

## 二、代码审查与优化建议

### server.js 审查（B1-B5, B8）

| Bug | 健壮性评估 | 可维护性评估 | 优化建议 |
|-----|-----------|-------------|---------|
| B1 | 良好：fallback 到 `arkcli.cmd` 保证可用 | 良好：逻辑集中在一个函数 | 可缓存 `where.exe` 结果避免每次启动都执行；考虑 `ARKCLI_PATH` 环境变量文档化 |
| B2 | 良好：覆盖跨零点和同日两种场景 | 良好：逻辑清晰 | 可增加单元测试覆盖边界值（start=0, end=23, start===end） |
| B3 | 良好：1MB 限制合理 | 可改进：`1e6` 魔法数字 | 建议提取为常量 `const MAX_BODY_SIZE = 1e6`；考虑返回 413 状态码而非空 200 |
| B4 | 良好：Promise 复用避免 spawn 泛滥 | 良好：IIFE + finally 模式标准 | 可增加并发请求数指标统计，便于监控 |
| B5 | 良好：双标志隔离临时与持久配置 | 可改进：三个全局变量管理状态 | 可封装为 `ConfigManager` 类，减少全局变量数量 |
| B8 | 良好：fallback 机制完善 | 良好：递归调度清晰 | 可增加边界调度日志的级别控制，避免生产环境日志过多 |

**通用优化建议**：

1. **错误处理**：`callArkcli()` 的 `reject` 信息包含 stderr，建议增加错误分类（网络超时 vs 认证失败 vs 配额查询失败），便于前端针对性展示
2. **性能改进**：`saveHistory()` 每次 `JSON.stringify` 整个历史数组（最多 2000 条），可改为增量追加或分片写入
3. **代码可读性**：`buildPayload()` 中 `stale: !online` 的语义不够直观，建议改为 `stale: !lastFetchOk && latestSnapshot !== null`
4. **安全**：`shell: process.platform === 'win32'` 在 `execFile` 中启用 shell 有注入风险（DEP0190 警告），建议改用 `spawn` 并显式指定 `.cmd` 路径

### index.html 审查（B6-B7）

| Bug | 有效性评估 | 优化建议 |
|-----|-----------|---------|
| B6 | 有效：Map 缓存 + 局部更新消除闪烁 | 可增加 `MutationObserver` 监听 DOM 变更用于调试；考虑虚拟列表方案应对大量 period |
| B7 | 有效：增量更新 + 'none' 模式流畅 | 可增加数据点数量上限，防止长时间运行后 chart 数据过多导致渲染卡顿 |

**前端通用优化建议**：

1. **SSE 重连**：`es.onerror` 仅设置状态文本，未实现指数退避重连。建议捕获 `es.readyState` 并在 `onerror` 中延迟重连
2. **内存**：`lastPayload` 在 `setInterval` 中每 30s 调用 `renderSnapshot(lastPayload)` 刷新倒计时，但未在页面不可见时暂停。建议使用 `document.hidden` + `visibilitychange` 事件暂停
3. **预警签名**：`renderSnapshot._lastSig` 作为函数属性存储签名，虽然有效但不直观。建议改为模块级变量

---

## 三、测试用例文档

### TC-B1: arkcli 路径解析

| 步骤 | 输入 | 预期结果 |
|------|------|---------|
| 1 | Windows 环境，未设置 `ARKCLI_PATH`，arkcli 已全局安装 | `resolveArkcliPath()` 返回 `.cmd` 结尾的完整路径 |
| 2 | 设置 `ARKCLI_PATH=C:\custom\arkcli.exe` | 返回 `C:\custom\arkcli.exe` |
| 3 | 非 Windows 环境 | 返回 `'arkcli'` |
| 4 | Windows 环境，`where.exe arkcli` 无结果 | fallback 返回 `'arkcli.cmd'` |

### TC-B2: 静默窗口判断

| 步骤 | 输入（时间） | 配置 | 预期结果 |
|------|-------------|------|---------|
| 1 | 23:00 | start=22, end=7 | `isQuietNow()` = true |
| 2 | 02:00 | start=22, end=7 | `isQuietNow()` = true |
| 3 | 08:00 | start=22, end=7 | `isQuietNow()` = false |
| 4 | 10:00 | start=8, end=12 | `isQuietNow()` = true |
| 5 | 13:00 | start=8, end=12 | `isQuietNow()` = false |
| 6 | 任意 | start=10, end=10 | `isQuietNow()` = false |
| 7 | 22:00 | enabled=false | `isQuietNow()` = false |

### TC-B3: 大请求体防护

| 步骤 | 输入 | 预期结果 |
|------|------|---------|
| 1 | POST body = 500KB JSON | 正常解析，返回 200 |
| 2 | POST body = 1.1MB | 连接在 <100ms 内断开，返回空对象 |
| 3 | POST body = 空 | 正常返回 `{}` |
| 4 | POST body = 非法 JSON | `readBody()` catch 返回 `{}` |

### TC-B4: 并发请求互斥

| 步骤 | 输入 | 预期结果 |
|------|------|---------|
| 1 | 同时发起 3 个 `POST /api/refresh` | 仅 1 个 arkcli 子进程运行，3 个请求复用同一结果 |
| 2 | 定时轮询与手动刷新同时触发 | `fetchInFlight` 复用，不 spawn 第二个子进程 |
| 3 | 拉取失败时并发请求 | 所有等待者收到相同的 error 广播 |

### TC-B5: 环境变量覆盖不写盘

| 步骤 | 输入 | 预期结果 |
|------|------|---------|
| 1 | `APM_POLL_MS=15000` 启动服务，`config.json` 原值 30000 | 运行时 `config.pollIntervalMs=15000`，`config.json` 仍为 30000 |
| 2 | 环境变量覆盖状态下，通过 API 修改阈值 | `config.json` 的 `pollIntervalMs` 不变 |
| 3 | 环境变量覆盖状态下，通过 API 修改 `pollIntervalMs` 为 20000 | `envOverridePoll` 重置为 false，`config.json` 更新为 20000 |

### TC-B6: 前端 DOM 局部更新

| 步骤 | 输入 | 预期结果 |
|------|------|---------|
| 1 | 首次收到含 3 个 period 的快照 | 创建 3 个卡片，`cardCache.size` = 3 |
| 2 | 再次收到相同 3 个 period 的快照 | 不创建新 DOM，仅更新文本和样式 |
| 3 | 快照减少为 2 个 period | 移除 1 个卡片，`cardCache.size` 仍为 3（缓存保留）但 DOM 中 2 个 |
| 4 | 快照恢复为 3 个 period | 复用缓存的第 3 个卡片，不创建新 DOM |

### TC-B7: 图表增量更新

| 步骤 | 输入 | 预期结果 |
|------|------|---------|
| 1 | 首次调用 `drawChart(points)` | `chart` 不为 null，创建 Chart 实例 |
| 2 | 再次调用 `drawChart(newPoints)` | 不创建新 Chart，`chart.data` 更新，调用 `chart.update('none')` |
| 3 | 连续 10 次调用 | 仅 1 个 Chart 实例，无 Canvas 内存泄漏 |

### TC-B8: 静默边界精确调度

| 步骤 | 输入 | 预期结果 |
|------|------|---------|
| 1 | 服务启动时为 20:00，静默 22-07 | 日志显示 next boundary at 22:00:00 |
| 2 | 到达 22:00 | 自动进入静默，广播状态，排定下次 07:00 |
| 3 | 到达 07:00 | 自动恢复采样，立即 `fetchOnce()` 补一次 |
| 4 | 修改静默窗口为 23-06 | `scheduleQuietBoundary()` 重新排定，旧定时器清除 |
| 5 | delay 计算异常（如系统时间跳变） | fallback 到 60s 轮询 |

---

## 四、部署与维护指南

### 环境要求

| 项目 | 要求 |
|------|------|
| Node.js | >= 16（使用 `??` 运算符、`EventSource` 客户端 API） |
| 操作系统 | Windows 10/11、Linux、macOS |
| arkcli | 已通过 `npm install -g @volcengine/arkcli` 安装并完成 `arkcli auth login` |
| 网络 | 可访问火山引擎 ARK API（arkcli 调用） |
| 端口 | 8787（默认，可通过 `PORT` 环境变量修改） |

### 配置说明

**环境变量**

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `PORT` | 8787 | HTTP 服务端口 |
| `APM_PRODUCT` | agent-plan | 监控的产品类型 |
| `APM_POLL_MS` | 30000 | 临时覆盖采样间隔（不写盘） |
| `ARKCLI_PATH` | 自动解析 | 直接指定 arkcli 可执行文件路径 |
| `APM_MONITOR_URL` | http://127.0.0.1:8787 | ark-wrapper.js 上报地址 |

**配置文件（config.json）**

```json
{
  "pollIntervalMs": 30000,
  "quietHours": { "enabled": true, "start": 22, "end": 7 },
  "thresholds": { "warn": 70, "critical": 90 }
}
```

### 部署步骤

```bash
# 1. 确认 arkcli 已安装并登录
arkcli auth login

# 2. 进入项目目录
cd d:\agent-plan-monitor

# 3. 启动服务（前台）
node server.js

# 4. 或通过环境变量自定义配置启动
PORT=9000 APM_POLL_MS=10000 node server.js

# 5. 验证服务运行
curl http://127.0.0.1:8787/api/state
```

### 日常维护

**日志监控**

| 日志来源 | 路径 | 关注内容 |
|----------|------|---------|
| 服务控制台 | stdout/stderr | `[fetch] failed` 频率、`[quiet]` 状态切换 |
| 配置变更 | `config-changes.log` | 非预期的配置修改记录 |
| 缓存状态 | `cache.json` | 最后一次成功拉取时间 |
| 历史快照 | `history.json` | 数据点数量是否接近 2000 上限 |

**常见问题排查**

| 现象 | 可能原因 | 排查方法 |
|------|---------|---------|
| 前端显示"离线（缓存数据）" | arkcli 调用失败 | 检查 `arkcli auth login` 状态；查看控制台 `[fetch] failed` 错误信息 |
| 数据长时间不更新 | 处于静默窗口 | 检查前端静默横幅提示；或手动点击"立即刷新" |
| `config.json` 值异常 | 环境变量覆盖写盘 | 确认是否使用了 `APM_POLL_MS`，该变量不应持久化 |
| 前端图表卡顿 | 历史数据过多 | 检查 `history.json` 大小，必要时清理（备份后删除，服务会重新积累） |

### 沙箱环境 "Access is denied" 问题

**原因**：arkcli 内部在 `C:\Users\<user>\.arkcli-bytecloud.staging-*` 创建临时 staging directory，Trae 沙箱对该路径无写入权限，导致每次 `arkcli usage plan` 调用失败。

**生产环境解决方案**：

1. 在 Trae 设置中配置沙箱规则：`Settings -> Permission & Approval -> Custom Configuration`，允许 `C:\Users\<user>\.arkcli*` 路径访问
2. 或在非沙箱终端中运行 `node server.js`
3. 或设置 `ARKCLI_PATH` 指向手动安装的 arkcli，并确保其 staging 路径在可写目录

**当前降级策略**：服务通过 `cache.json` 提供离线缓存数据，前端显示 stale 标记。

---

## 五、知识沉淀与经验总结

### 关键技术经验

**定时任务调度（B8）**

- **精确调度优于轮询检测**：静默窗口边界切换使用 `setTimeout` 精确调度到目标时刻，而非依赖 `setInterval` 轮询检测 `isQuietNow()`。前者延迟 <1s，后者延迟可达一个轮询周期（30s）。
- **递归排定模式**：边界触发后立即递归调用 `scheduleQuietBoundary()` 排定下一次，无需维护定时器队列。
- **防御性 fallback**：delay 计算异常时回退到 60s 轮询，避免定时器丢失导致永久卡在某一状态。
- **状态翻转后立即补偿**：从静默恢复采样时立刻 `fetchOnce()`，不必等待下一个采样周期。

**并发控制（B4）**

- **Promise 复用模式**：模块级变量 `fetchInFlight` 持有进行中的 Promise，并发请求 `await` 同一 Promise，避免 spawn 多个子进程。
- **finally 清理**：无论成功失败都在 `finally` 中清理 `fetchInFlight = null`，防止异常后永久互斥。
- **返回值区分**：复用请求返回 `false`（表示未独立拉取），发起请求返回 `true`，调用方可区分行为。

**配置持久化隔离（B5）**

- **临时覆盖与持久配置分离**：环境变量覆盖是运行时行为，不应污染持久化文件。使用 `envOverridePoll` 标志和 `filePollIntervalMs` 原始值备份实现隔离。
- **用户主动修改解除覆盖**：通过 API 修改 `pollIntervalMs` 时设置 `envOverridePoll = false`，因为用户意图是永久修改。

**前端性能优化（B6, B7）**

- **Map 缓存 DOM 引用**：按业务主键（label）缓存 DOM 元素引用，更新时仅修改 `textContent` 和 `className`，避免 `innerHTML` 重建。
- **增量更新图表**：Chart.js 实例复用，仅替换 `data` 并调用 `update('none')` 禁用动画，性能远优于销毁重建。
- **DocumentFragment 批量插入**：新增 DOM 节点时先挂载到 Fragment，一次性 append，减少 reflow。

### Experience 1506800 的应用价值

Experience 1506800（定时任务调度、日报自动更新异常排查）在本次修复中的核心应用：

| 经验维度 | 本次应用 |
|----------|---------|
| 定时任务调度 | B8 静默窗口边界精确调度，从"轮询检测"升级为"事件驱动调度" |
| 状态恢复补偿 | 静默恢复后立即 `fetchOnce()` 补偿，与日报异常后自动重试同构 |
| 边界条件处理 | 跨零点时间判断（B2）、delay 异常 fallback（B8），与日报跨日统计边界问题同构 |
| 并发互斥 | B4 的 Promise 复用模式，与多定时器并发写同一资源的保护策略同构 |

### Bug 修复优先级排序策略

本次 8 个 bug 的修复优先级排序逻辑：

| 优先级 | Bug | 排序依据 |
|--------|-----|---------|
| P0（阻断性） | B1 | 服务启动即失败，所有功能不可用 |
| P0（阻断性） | B2 | 静默窗口失效导致凌晨持续采样，可能触发 arkcli 限流 |
| P1（安全） | B3 | 超大 body 可导致 DoS |
| P1（资源） | B4 | 并发 spawn 子进程可能耗尽资源 |
| P2（正确性） | B5 | 配置污染导致重启后行为异常 |
| P2（体验） | B8 | 恢复采样延迟 30s，非致命但影响数据连续性 |
| P3（体验） | B6 | DOM 闪烁，不影响功能 |
| P3（体验） | B7 | 图表重建，不影响功能 |

**排序原则**：阻断性 > 安全 > 正确性 > 体验。同级别内按影响范围排序。

### 验证流程方法论

1. **代码审查**：确认修复逻辑覆盖所有边界条件（如 B2 的跨零点 + 同日 + start===end）
2. **运行时验证**：启动服务观察控制台日志，确认 `[fetch]`、`[quiet]`、`[config]` 输出符合预期
3. **配置变更验证**：通过 API 修改配置，检查 `config-changes.log` 和 `config.json` 一致性
4. **并发场景验证**：同时发起多个请求，确认互斥逻辑生效
5. **前端体验验证**：观察 DOM 更新和图表渲染，确认无闪烁和卡顿
6. **离线降级验证**：断开网络或模拟 arkcli 失败，确认缓存数据和 stale 标记正常显示
7. **环境隔离验证**：使用环境变量覆盖后 kill 进程，确认配置文件未被污染
