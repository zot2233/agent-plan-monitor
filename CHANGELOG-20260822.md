# 变更日志 · CHG-20260822-01

| 项 | 内容 |
| --- | --- |
| 变更编号 | CHG-20260822-01 |
| 变更标题 | agent-plan-monitor 启动环境变量固化 + 代码加固 + 周维护任务 |
| 实施时间 | 2026-08-22 08:44 ~ 08:57（GMT+8） |
| 负责人 | AI Agent（Trae），执行账户 `OMEN\HP` |
| 变更类型 | 配置变更 + 代码变更（非破坏性，可回滚） |
| 影响范围 | `D:\agent-plan-monitor` 服务进程（端口 8787）、`D:\arkcli-home` 只读消费 |
| 未触及 | `C:\Users\<user>\.arkcli`（legacy source）、`C:\Users\<user>\.arkcli-bytecloud`（target），全程未读写 |

---

## 1. 变更内容清单

### 1.1 服务启动前环境变量配置（请求 1）

| 编号 | 变更点 | 落点 |
| --- | --- | --- |
| 1a | 启动脚本首行设置 `USERPROFILE` / `HOME` / `ARKCLI_HOME` = `D:\arkcli-home`，位于任何进程启动之前 | `start-monitor.ps1` 第 1 段 |
| 1b | 新增 preflight 校验器：与 `server.js` 同构的 bin 解析 + env 注入，实调 `auth whoami --format json`，`logged_in=false` 时 exit 1 | `preflight.js`（新建）；`start-monitor.ps1` 第 4 段调用 |
| 1c | 端口占用前置检查（`Get-NetTCPConnection`）、`config.yaml` 缺失告警（降级为缓存模式启动而非拒启） | `start-monitor.ps1` 第 3 段 |

补充说明：`ARKCLI_HOME` 是本项目自定义变量，仅供 `server.js` 内 `buildArkcliEnv()` 使用，与 `USERPROFILE`/`HOME` 保持同值；arkcli 本身无 `--config-dir` 类 flag，`HOME`/`USERPROFILE` 是唯一状态目录重定向通路。

### 1.2 代码加固（请求 3）

| 编号 | 变更点 | 落点 |
| --- | --- | --- |
| 3a | 新增 `GET /api/health`，返回 `service` / `dependencies` / `data` / `scheduler` / `resources` / `lastUncaught` 六段；依赖探活结果 60s TTL 缓存，`?force=1` 强制刷新；`status` ∈ `ok` / `degraded` / `down`，`down` 返回 503 | `server.js` 健康检查段 + 路由 `/api/health` |
| 3b | 三层异常兜底：① HTTP 层 `createServer` 同步壳 + `Promise.resolve().then(route).catch()` 收敛标准化 500；② 进程层 `uncaughtException` / `unhandledRejection` 记录 `lastUncaught` 并落 `maintenance.log`；③ `server.on('error')` 对 `EADDRINUSE` 显式 `exit(1)` | `server.js` route 拆分段 + 全局异常兜底段 |
| 3c | `callArkcli(args, opts)` 支持 `opts.home` 显式指定；抽出 `buildArkcliEnv(homeOverride)` 统一注入 `USERPROFILE`/`HOME`/`ARKCLI_HOME`；留空时保持继承原行为 | `server.js` `buildArkcliEnv` / `callArkcli` |
| 3d | 移除 `shell: true`。`resolveArkcliBin()` 优先取 `where.exe` 命中的 `.exe`；未命中则由 `.cmd` shim 推导 `node_modules\@volcengine\ark-cli\bin\arkcli-windows-<arch>.exe`；仅二者皆失败才退回 `.cmd + shell:true` | `server.js` `resolveArkcliBin()` |

3d 风险分析与替代方案：

| 维度 | `shell:true`（旧） | 直调 `.exe`（新） |
| --- | --- | --- |
| 命令注入面 | 参数经 `cmd.exe` 解析，触发 Node DEP0190（参数不转义） | 参数以数组直传，无 shell 解析 |
| Node 24 兼容 | `.cmd` 无 shell 直调抛 `spawn EINVAL`（CVE-2024-27980 修补），被迫开 shell | `.exe` 无此限制，实测 `shell:false` 可用 |
| 额外进程 | 多一层 `cmd.exe` | 无 |
| 降级路径 | — | exe 缺失时回退 `.cmd + shell:true`，参数全部为程序内硬编码常量，无外部输入拼接 |

### 1.3 定期维护任务（请求 4）

| 编号 | 变更点 | 落点 |
| --- | --- | --- |
| 4a | 周维护任务：默认周一 00:05（本地时区），配置项 `weeklyReset: {enabled, dayOfWeek, hour, minute}`；进程内 `setTimeout` 排定（周级间隔 < 2^31-1ms 上限，安全）；异常时退化为 1h 后重排 | `server.js` 每周维护任务段；`config.json` 新增 `weeklyReset` |
| 4b | `logMaintenance(level, msg, extra)` 追加写 `maintenance.log` 并同步 console；成功/失败均记录，失败进 `errors[]`；`uncaughtException` / `serverError` 复用同一通道 | `server.js` `logMaintenance` / `recordFatal` |
| 4c | 任务内归零 `liveCounter`、裁剪 `history` 至 `HISTORY_MAX` 并落盘、`fetchOnce({force:true})` 校准；记录 before/after 的 `rssMB` / `historyPoints` 快照 | `server.js` `runWeeklyReset()` |
| 4d | 手动触发入口 `POST /api/maintenance/weekly-reset` | `server.js` 路由 |

执行时间 / 用户 / 权限：

| 项 | 值 |
| --- | --- |
| 执行时间 | 每周一 00:05（本地 GMT+8），下一次 2026-08-24 00:05 |
| 执行用户 | 与服务进程同一账户，当前 `OMEN\HP` |
| 所需权限 | `D:\agent-plan-monitor` 写权限（`history.json` / `maintenance.log`）+ `D:\arkcli-home` 读写权限；**无需管理员** |
| 边界说明 | 套餐 weekly 配额由服务端按 `reset_at` 自动重置（本次实测 `weekly.reset_at = 2026-08-24T00:00:00+08:00`），本地无写权限。本任务做的是**本地侧计数器重置 + 历史裁剪 + 服务端真值校准**，时间点设在服务端重置后 5 分钟 |

---

## 2. 验证结果

### 2.1 测试环境验证（端口 18787，隔离实例）

| # | 用例 | 方法 | 结果 |
| --- | --- | --- | --- |
| T1 | 语法校验 | `node --check server.js` / `preflight.js` | PASS，exit=0 |
| T2 | bin 解析与 shell 关闭 | 启动日志 | PASS：`resolve=shim-resolved, shell=false`，**无 DEP0190 警告** |
| T3 | 环境变量生效 | 启动日志 + health | PASS：`arkcli home = D:\arkcli-home`，`dependencies[0].arkcliHome` 一致 |
| T4 | 数据链路恢复 | 启动首次拉取 | PASS：`[fetch] OK 5h=40.96% weekly=40.26% monthly=14.09%` |
| T5 | `/api/health` 结构 | GET | PASS：六段齐全，`status=ok`，`dependencies[0].loggedIn=true`、`account=<account-id>`、`profile=platform_cn-beijing_accountwide` |
| T6 | 60s TTL 缓存（性能） | 连续 GET | PASS：首次 394ms（含 arkcli 探活 299ms）→ 命中 2ms，缓存命中 `cached:true` |
| T7 | 强制刷新 | `GET /api/health?force=1` | PASS：`cached=false`，latency 332ms |
| T8 | 并发性能 | Node `Promise.all` 30 路 `/api/health` | PASS：38ms 全部 200，无 arkcli 放大调用 |
| T9 | 路由同步异常兜底 | `GET /api/_fault?kind=sync` | PASS：500 + `{"error":"internal server error","message":"injected sync fault","path":...,"serverTime":...}` |
| T10 | 路由异步 reject 兜底 | `GET /api/_fault?kind=async` | PASS：同上标准化 500 |
| T11 | 进程级未捕获异常 | `GET /api/_fault?kind=fatal`（定时器内抛错） | PASS：进程存活、后续 health 仍 200，`lastUncaught` 记录 kind/at/message/stack，`maintenance.log` 落 `[error] uncaughtException` |
| T12 | `EADDRINUSE` 处理 | 端口占用时二次启动 | PASS：落日志 `[error] serverError` + `port 18787 already in use, exiting`，exit=1（不静默悬挂） |
| T13 | 周维护手动触发 | `POST /api/maintenance/weekly-reset` | PASS：`ok:true`、`errors:[]`、before/after 快照完整（`historyPoints 258→259`、`rssMB 46.7→47`、`online:true`），`maintenance.log` 落 `[info] weekly-reset` |
| T14 | 周维护自动排定 | health `scheduler.weeklyReset` | PASS：`timerActive=true`、`nextRun=2026-08-24T00:05+08:00` |
| T15 | 未知路由 | `GET /api/nope` | PASS：404（未被 500 兜底误吞） |
| T16 | 安全 · 参数传递 | 代码核对 + T2 | PASS：`execFile` 数组传参，无 shell 拼接；故障注入路由受 `ALLOW_FAULT_INJECT=1` 保护 |

### 2.2 生产环境验证（端口 8787，`start-monitor.ps1` 启动）

| # | 验证项（对应实施要求 3） | 结果 |
| --- | --- | --- |
| P1 | 启动脚本前置流程 | PASS：打印四项环境变量 → `config.yaml (found)` → preflight `login=true` → 拉起 node |
| P2 | **a) `online:true` 自动恢复** | PASS：`data.online=true`、`lastFetchOk=true`、`stale=false`、`status=ok`，**无任何手动干预** |
| P3 | b) 权限控制系统 | PASS：`dependencies[0].status=ok`、`loggedIn=true`、`account=<account-id>`、`arkcliHome=D:\arkcli-home`；legacy / target 目录未触碰 |
| P4 | c) 代码加固生效 | PASS：`shell=false`、`resolveKind=shim-resolved`、`lastUncaught=null`、`rssMB=47.5`；`/api/_fault` 返回 404（注入开关生产关闭） |
| P5 | d) 定时任务按预期 | PASS：`timerActive=true`、`nextRun=2026-08-23T16:05:00Z`（= 本地 2026-08-24 00:05）、`dayOfWeek=1`、`00:05` |
| P6 | 前端可用性 | PASS：`GET /` 返回 200 |
| P7 | 首次拉取 | PASS：`[fetch] OK 5h=44.38% weekly=41.24% monthly=14.43%` |

---

## 3. 部署与回滚方案

### 3.1 部署步骤（已执行）

| 步 | 操作 |
| --- | --- |
| 1 | 备份：`Copy-Item server.js server.js.bak-20260822`（已确认 `backup=True`） |
| 2 | 停旧实例；确认 8787 `NO_LISTENER` |
| 3 | `powershell -ExecutionPolicy Bypass -File D:\agent-plan-monitor\start-monitor.ps1` |
| 4 | 按 §2.2 P1~P7 逐项验证 |

### 3.2 回滚方案

| 级别 | 触发条件 | 操作 | 预期 |
| --- | --- | --- | --- |
| R1 · 配置回滚 | 环境变量重定向导致 arkcli 异常 | 删除 `config.json` 中 `weeklyReset` 段并直接 `node server.js`（不经启动脚本） | 回到继承进程 env 的原行为 |
| R2 · 代码回滚 | 加固代码引入新故障 | `Copy-Item server.js.bak-20260822 server.js -Force`；重启 | 恢复变更前 692 行版本 |
| R3 · 全量回滚 | R1+R2 均不足 | R2 + 停用 `start-monitor.ps1`，改用旧启动方式 `node server.js` | 完全回到变更前状态；代价：`online` 重新变 false（arkcli 权限问题复现） |

回滚验证点：`GET /api/state` 可访问、进程存活、`config-changes.log` 无异常追加。

### 3.3 监控建议

| 项 | 手段 |
| --- | --- |
| 存活与降级 | 轮询 `GET /api/health`，`status!=ok` 告警；`503` 视为不可用 |
| 依赖失效 | `dependencies[0].loggedIn=false` → arkcli 登录态过期，需重新 `arkcli auth login` |
| 未捕获异常 | `lastUncaught != null` → 查 `maintenance.log` |
| 周任务 | 每周一 00:06 后检查 `maintenance.log` 是否有当日 `weekly-reset` 且 `ok:true` |

---

## 4. 遗留事项

| # | 事项 | 说明 |
| --- | --- | --- |
| L1 | 用户请求编号缺「2」 | 原始指令从 1 跳到 3，需确认是否有遗漏条目 |
| L2 | 周额度重置的本地化解读 | 已按「本地计数器重置 + 服务端真值校准」实现（服务端配额本地无写权限）。若需进程外触发（`Register-ScheduledTask`），需先确认沙箱是否允许注册计划任务 |
| L3 | 无独立测试环境 | 「测试环境验证」以同机临时端口 18787 隔离实例替代 |
| L4 | 沙箱内无法删除的残留文件 | `_probe_shell.js`、`_verify.js`、`_verify_hist.js`、`D:\arkcli-home\.arkcli-bytecloud.staging-*`（20 个空目录）、`D:\arkcli-home-probe`，需在沙箱外手工清理 |
| L5 | `ARK_API_KEY` 环境变量覆盖存储 key | `arkcli doctor` warning：`ark_api_key.source=env`，不影响本服务，但会掩盖 profile 内 key 变更 |
| L6 | 故障注入路由 | `/api/_fault` 仅在 `ALLOW_FAULT_INJECT=1` 时启用，生产未设置该变量，已验证返回 404 |

---

# 变更日志 · CHG-20260822-02

| 项 | 内容 |
| --- | --- |
| 变更编号 | CHG-20260822-02 |
| 变更主题 | 数据展示逻辑改造：移除时间分段切换，固定突出过去 24 小时用量趋势 |
| 实施时间 | 2026-08-22 |
| 负责人 | AI Agent（受用户指令驱动执行） |
| 影响范围 | `server.js`（历史数据窗口与 `/api/history` 契约）、`index.html`（趋势面板与图表） |
| 风险等级 | 低（纯展示层，无鉴权/调度/外部调用改动） |

## 1. 变更内容清单

### 1.1 后端：历史窗口固定化（`server.js`）

| # | 位置 | 变更 |
| --- | --- | --- |
| 1 | L618-623 | `handleHistory(range)` → `handleHistory()`；删除 `{1h,6h,24h,7d}` 映射与 `range='all'` 全量分支；新增常量 `HISTORY_WINDOW_MS = 86400_000`，统一按 `now - t <= 24h` 过滤 |
| 2 | L681-688 | `/api/history` 不再读取 `u.query.range`；回包新增窗口元信息 `range:'24h'`、`windowMs:86400000`，便于前端与外部消费方自描述 |

契约变更说明：旧客户端携带 `?range=7d` / `?range=1h` 不再报错，参数被静默忽略，一律返回 24 小时数据（向后兼容，无破坏性）。

### 1.2 前端：分段 tab 移除与图表强化（`index.html`）

| # | 变更 | 目的 |
| --- | --- | --- |
| 1 | 删除 `.range-tabs` 相关 CSS、4 个 `<button data-r>`、click 事件绑定、`currentRange` 变量及 3 处调用参数 | 落实「移除按时间分段显示」 |
| 2 | 面板标题改为「过去 24 小时用量趋势」+ 新增 `.range-badge`（「最近 24 小时」胶囊标签） | 明确并突出唯一窗口 |
| 3 | `.chart-wrap` 高度 280px → 360px | 提升纵向分辨力，曲线变化更易读 |
| 4 | meta 行新增 `hist-span`，显示实际覆盖区间「首点时间 → 末点时间」 | 让「24 小时」可核验，而非仅口头声明 |
| 5 | `drawChart` 改为 **Chart.js 线性时间轴**：`scales.x.type='linear'` + `parsing:false` + `{x,y}` 点对象 + 固定 `min = now-24h` / `max = now` | 关键修正：原实现用 label 等距排列，采样中断时时间被压缩失真；改造后缺采样表现为真实空隙 |
| 6 | 5h 曲线 `borderWidth:2.4` + 面积填充；weekly / monthly 降为 1.6px 细线 | 视觉主次分明，突出最敏感的 5 小时配额 |
| 7 | y 轴固定 `0-100`、刻度加 `%` 后缀、轴标题「配额使用率」；x 轴 `maxTicksLimit:12`、`HH:mm` 时刻标签 | 消除自适应量程造成的波动错觉 |
| 8 | `interaction:{mode:'index',intersect:false}`、`pointRadius:0 / pointHoverRadius:4`、tooltip 显示完整日期时间 + 两位小数 | 悬停即可读三条曲线同刻度值，密集数据点不糊 |
| 9 | 保留 `chart.update('none')` 增量更新路径，仅替换 dataset 与轴范围 | 沿用 B6/B7 性能优化，不重建 Canvas 上下文 |

## 2. 验证结果

### 2.1 语法与残留检查

| # | 项 | 结果 |
| --- | --- | --- |
| V1 | `node --check server.js` | PASS（`SYNTAX OK`） |
| V2 | `Grep range-tabs\|currentRange`（`.js` / `.html`） | PASS（零残留） |
| V3 | `handleHistory` 引用点 | PASS（仅 L620 定义 + L685 调用） |

### 2.2 生产实测（端口 8787，`start-monitor.ps1` 重启加载新代码）

| # | 用例 | 实测输出 | 结果 |
| --- | --- | --- | --- |
| V4 | 启动与登录态 | `preflight login=true account=<account-id> profile=platform_cn-beijing_accountwide`；`[fetch] OK 5h=49.4431% weekly=42.6822% monthly=14.9388%` | PASS |
| V5 | `GET /api/history` | `200 range=24h windowMs=86400000 points=292 oldestAgeH=13.35 within24h=true` | PASS |
| V6 | `GET /api/history?range=7d`（旧参数） | `200 range=24h points=292 oldestAgeH=13.35` — 与无参完全一致，参数被忽略 | PASS |
| V7 | `GET /api/history?range=1h`（旧参数） | `200 range=24h points=292` — 未被误裁剪为 1 小时 | PASS |
| V8 | `GET /api/health` | `200 status=ok`（六段全 ok，加固逻辑未受影响） | PASS |
| V9 | `GET /` 页面产物 | `200`，`hasRangeTabs=false`、`hasBadge=true` | PASS |

结论：292 个数据点全部落在 24 小时窗口内，最早点距今 13.35 小时（当前留存数据不足 24h 属正常，随采样累积自然铺满）；分段切换入口在服务端与页面产物中均已消失。

## 3. 回滚方案

| 级别 | 操作 |
| --- | --- |
| R4（展示层回滚） | 恢复 `server.js` 的 `handleHistory(range)` 与 `/api/history` 的 `range` 读取；恢复 `index.html` 的 `.range-tabs` 三段（CSS / HTML / JS）。CHG-01 的加固代码与本次改动位置不重叠，可独立回退 |
| 备注 | `server.js.bak-20260822` 为 CHG-01 部署前备份，**不含**本次展示逻辑改动；若用它回滚，会同时丢失本次变更 |

## 4. 遗留事项（本次新增）

| # | 事项 | 说明 |
| --- | --- | --- |
| L7 | 覆盖区间暂不足 24h | 当前留存 292 点约覆盖 13.35 小时，横轴左侧为空白。属数据累积问题而非缺陷，无需处理 |
| L8 | 前端渲染仅静态核对 | 图表横轴刻度、tooltip 格式、badge 样式经页面产物字符串核对通过，未做浏览器视觉回归 |

---

# 变更日志 CHG-20260822-03：数据刷新机制改为 60s 自动周期性刷新

| 项 | 内容 |
| --- | --- |
| 变更编号 | CHG-20260822-03 |
| 变更类型 | 功能改造（前端刷新调度 + 服务端采样周期对齐） |
| 实施时间 | 2026-08-22 09:18 - 09:25（本地时间） |
| 负责人 | AI Agent（受用户授权执行） |
| 影响范围 | `index.html`（刷新调度器、状态指示、事件监听）、`server.js`（`DEFAULT_CONFIG.pollIntervalMs`）、`config.json` |
| 服务中断 | 有，约 15s（重启 8787 加载新代码） |

## 1. 变更内容清单

### 1.1 刷新周期统一为 60s

| # | 位置 | 变更 |
| --- | --- | --- |
| 1 | `server.js` `DEFAULT_CONFIG`（L46-59） | `pollIntervalMs` 30000 → 60000，服务端采样与前端刷新同频，消除「前端拉到 30s 前旧快照」的不新鲜错觉 |
| 2 | `config.json` | `"pollIntervalMs": 60000` |
| 3 | `index.html` L545 / L623 | `schedConfig` 默认值与 fallback 由 30000 → 60000，避免首帧渲染出「采样 30s」 |

### 1.2 前端自动周期性刷新调度器（`index.html` L796-956）

| # | 能力 | 实现 |
| --- | --- | --- |
| 4 | 60s 固定周期 | `setTimeout` 自递归（`scheduleNextRefresh`）替代 `setInterval`，保证「上一轮结束后再计时」，天然免重入 |
| 5 | 非阻塞 | 全程 `async`；`Promise.all` 并行拉 `/api/state` + `/api/history`；无任何同步阻塞调用，UI 事件循环不被占用 |
| 6 | 单飞锁 | `if (inFlight) return` — 弱网下上一轮未结束则本轮直接跳过而非排队，避免请求堆叠雪崩 |
| 7 | 请求超时 | `fetchWithTimeout(url, ms, init)`：`AbortController` + 15s 上限，弱网不会让请求永久悬挂 |
| 8 | 指数退避 | `failStreak` 驱动 60s → 120s → 240s → 300s（`MAX_BACKOFF_MS` 上限），成功即归零 |
| 9 | 刷新状态指示 | 状态栏新增 `#refresh-pill`：CSS spinner（`@keyframes spin`，0.7s 线性旋转）+ 文本四态 —— `loading`「刷新中…／手动刷新中…」、idle「下次刷新 Ns」、`error`「刷新失败，Ns 后重试」、`paused`「页面非活动 · 已暂停刷新／网络离线 · 已暂停刷新」 |
| 10 | 秒级心跳合并 | `onSecondTick` 单一 1s 循环承担倒计时重绘 + 每 30s 快照本地重绘，替代原先多个独立 interval |
| 11 | 缓存旁路 | `cache: 'no-store'`，避免浏览器缓存导致数据不新鲜 |

### 1.3 非活动状态暂停（资源占用优化）

| # | 触发源 | 行为 |
| --- | --- | --- |
| 12 | `visibilitychange` + `document.hidden` | 切后台 → `pauseRefresh('hidden')`；切回前台 → `resumeRefresh()` 立即补刷一次 |
| 13 | `window.offline` / `window.online` | 离线暂停并提示，恢复联网立即补刷 |
| 14 | `pagehide` / `pageshow` | 进入 bfcache 时暂停；从 bfcache 恢复时 `visibilitychange` 不保证触发，故用 `pageshow` 显式恢复（**自查补充项**） |
| 15 | 暂停粒度 | `pauseRefresh` 同时 `clearTimeout(refreshTimer)` 与 `clearInterval(tickTimer)` —— 连秒级重绘一并停止；SSE `onmessage` 开头加 `if (paused) return` 阻断渲染开销 |

### 1.4 双通道架构

| 通道 | 职责 |
| --- | --- |
| SSE `/api/stream` | 实时推送快照与 live 数据，低延迟 |
| 60s 轮询 | 兜底通道。SSE 断线时仍按周期拉取；`connectSSE` 中移除 `loadHistory()` 调用，历史数据统一由轮询负责，避免每次推送都引发额外请求 |
| 手动刷新 | `POST /api/refresh`（强制服务端拉一次 arkcli）→ `refreshData('manual')` 取回最新数据 |

`loadHistory()` 重构为纯渲染函数 `applyHistory(data)`，供轮询与手动刷新复用。

## 2. 验证结果

### 2.1 静态校验

| # | 项 | 结果 | 判定 |
| --- | --- | --- | --- |
| V1 | `node --check server.js` | `server.js OK` | PASS |
| V2 | `index.html` 内联脚本语法（`new Function` 编译 18401 字符块） | `inline JS OK` | PASS |
| V3 | 页面产物核对 | `refresh-pill=true`、`@keyframes spin=true`、`REFRESH_INTERVAL_MS = 60000=true`、`AbortController=true`、`visibilitychange=true`、`pagehide=true`、`pageshow=true`、`if (inFlight) return=true`、`loadHistory( 残留=false` | PASS |

### 2.2 生产实测（8787 已用 `start-monitor.ps1` 重启加载新代码）

| # | 项 | 实测结果 | 判定 |
| --- | --- | --- | --- |
| V4 | 启动日志 | `poll interval = 60000ms (60s)`；`preflight login=true account=<account-id>`；`[fetch] OK 5h=54.708% weekly=44.187% monthly=15.465%` | PASS |
| V5 | `GET /api/state` | `200 poll=60000 online=true` | PASS |
| V6 | `GET /api/history` | `200 range=24h windowMs=86400000 points=319` | PASS |
| V7 | `POST /api/refresh` | `200`，返回完整 snapshot（`ok:true stale:false`） | PASS |
| V8 | `GET /api/health` | `200 status=ok` | PASS |
| V9 | 并发 30 路（`/api/state` + `/api/history` 交替） | `all 200`，34ms | PASS |

### 2.3 不同网络环境下的刷新稳定性

用本地可控服务（8899，含永不响应端点 `/slow`、503 端点 `/err`）+ 拒连端口 8900，复刻前端 `fetchWithTimeout` 与退避语义实测：

| # | 场景 | 实测结果 | 判定 |
| --- | --- | --- | --- |
| V10-a | 正常网络 | `OK 42ms` → `failStreak=0` → next=60s | PASS |
| V10-b | 服务端不响应（模拟弱网悬挂，超时阈值 1200ms） | `FAIL(请求超时) 1227ms` — `AbortController` 按时中断 → `failStreak=1` → next=120s | PASS |
| V10-c | 服务端 503 | `FAIL(HTTP 503) 4ms` → `failStreak=2` → next=240s | PASS |
| V10-d | 连接被拒（服务不可达） | `FAIL(fetch failed) 2ms` → `failStreak=3` → next=300s | PASS |
| V11 | 连续失败后恢复 | 一次成功即 `failStreak=0`，next 回到 60s | PASS |
| V12 | 退避序列核算（`failStreak` 0→5） | `60s → 120s → 240s → 300s → 300s → 300s`，`MAX_BACKOFF_MS` 上限生效 | PASS |

### 2.4 数据更新及时性与准确性

| # | 项 | 实测结果 | 判定 |
| --- | --- | --- | --- |
| V13 | `/api/state` 与 `/api/history` 末点一致性 | `5h: 55.71629 = 55.71629 MATCH`；`weekly: 44.474518571428575 MATCH`；`monthly: 15.566081500000001 MATCH` | PASS |
| V14 | 两端点时间戳同源 | `state.fetchedAt = hist.last.t = 2026-08-22T01:20:10.754Z`，`same=true` | PASS |
| V15 | 手动刷新及时性 | `POST /api/refresh` 后 `fetchedAt` 由 `01:20:10.754Z` 前进到 `01:20:13.107Z`，`advanced=true` | PASS |
| V16 | 采样周期实测（150s 观测窗口） | 两次更新间隔 `58.1s`、`60.3s` — 与 60s 周期一致（首个 gap 略短因手动 refresh 打断了计时器重排） | PASS |

结论：静态 3 项 + 生产 6 项 + 弱网 6 项 + 数据准确性 4 项，共 19 项全 PASS。

## 3. 回滚方案

| 级别 | 操作 |
| --- | --- |
| R5（刷新机制回滚） | ① `server.js` `DEFAULT_CONFIG.pollIntervalMs` 与 `config.json` 改回 30000；② `index.html` 删除 L796-956 调度器代码块与 `#refresh-pill` 相关 CSS/HTML，`applyHistory(data)` 复原为自取数的 `loadHistory()`，`connectSSE` 的 `onmessage` 恢复调用 `loadHistory()`，启动段恢复为 30s `setInterval` 重绘 + `connectSSE()` + `loadHistory()`；③ 重启服务 |
| 部分回滚 | 若仅想改周期不动调度器：`POST /api/config` 传 `pollIntervalMs` 即可热改服务端采样（下限 3000ms），前端 `REFRESH_INTERVAL_MS` 为硬编码常量需改代码 |
| 备注 | `server.js.bak-20260822` 为 CHG-01 部署前备份，**不含** CHG-02、CHG-03 改动；用它回滚会一并丢失 |

## 4. 遗留事项（本次新增）

| # | 事项 | 说明 |
| --- | --- | --- |
| L9 | 暂停/恢复未做浏览器实测 | `visibilitychange`、`offline/online`、`pagehide/pageshow` 四路监听经代码走查与产物核对确认接入，未在真实浏览器切标签页做视觉回归。属前端行为，无自动化手段覆盖 |
| L10 | 弱网测试为语义复刻 | V10 系列在 Node 侧复刻 `fetchWithTimeout` + 退避表达式实测，与前端代码逐字一致；未使用浏览器 DevTools 网络限速档位 |
| L11 | 前端周期为硬编码 | `REFRESH_INTERVAL_MS = 60000` 未从 `/api/state` 的 `config.pollIntervalMs` 读取。若后续通过 `/api/config` 热改服务端周期，前端不会跟随。当前两处均为 60000，无不一致 |
| L12 | 临时验证脚本残留 | `_v5.js`、`_v5b.js` 需用户在沙箱外清理（沙箱禁止删除 D 盘文件，同 L4） |

---

# 变更记录 CHG-20260822-04：小时格式严格验证 + 趋势图横轴整点显示

| 项 | 内容 |
| --- | --- |
| 变更编号 | CHG-20260822-04 |
| 实施时间 | 2026-08-22 10:0x（本地时区 GMT+8） |
| 负责人 | AI 执行，用户授权 |
| 变更类型 | 前端时间显示规范化（不改配置层） |
| 影响文件 | `index.html`（新增验证器 + `drawChart` 横轴改造） |
| 用户裁定 | ① 作用范围 = 仅趋势图横轴整点显示；② `24点` 归一化为次日 0 点；③ 边界写法（前导零/全角/正号/空字符串/纯 number）全部拒绝 |

## 1. 变更内容

### 1.1 严格验证器（`index.html` L734-755）

| 函数/常量 | 语义 |
| --- | --- |
| `HOUR_MS = 3600000` | 整小时毫秒基准 |
| `STRICT_HOUR_RE = /^(?:0\|[1-9]\|1[0-9]\|2[0-4])点$/` | 白名单。`^…$` 锚定杜绝前后空格与额外字符；分支枚举 `0`、`1-9`、`10-19`、`20-24`，结构上排除前导零 |
| `parseStrictHour(input)` | 仅接受 `string`（number 类型不豁免）→ 正则校验 → `Number.isInteger` + `0-24` 范围二次校验 → 返回 `{hour, nextDay, text}`；非法返回 `null`（**不静默兜底**） |
| `formatHourLabel(ms)` | 时间戳 → `X点`。前置 `ms % HOUR_MS !== 0` 判定，非整点返回 `undefined`，Chart.js 据此隐藏该刻度 |

`24点` 归一化：`hour = 0` + `nextDay = true`，`text` 保留原样 `24点` 供回显。

### 1.2 横轴整点对齐（`drawChart`，`index.html` L757-806）

| # | 改动 | 原因 |
| --- | --- | --- |
| 1 | `xMax = Math.ceil(Date.now() / HOUR_MS) * HOUR_MS`；`xMin = xMax - 86400000` | 原为 `now` / `now - 24h`，端点落在任意毫秒，刻度必然错位 |
| 2 | 增量更新分支同步改 `chart.options.scales.x.max = xMax` | 避免仅首次渲染对齐、后续 60s 刷新退化 |
| 3 | `ticks.stepSize = HOUR_MS * 2`，`autoSkip = false` | 替代原 `maxTicksLimit: 12 + autoSkip: true` 的自由布局。24h ÷ 2h = 13 根刻度，全部落在整点 |
| 4 | `ticks.callback = (v) => formatHourLabel(v)` | 替代原 `toLocaleTimeString(…{hour:'2-digit',minute:'2-digit'})` 的 `HH:MM` 格式 |
| 5 | tooltip `title` 保持 `toLocaleString('zh-CN',{hour12:false})` | 按用户裁定，悬浮仍显示完整时间，不受整点规范约束 |

**关键风险规避**：若只改 `callback` 输出「X点」而不对齐端点与步长，`autoSkip` 会在 `09:23` 这类非整点位置生成刻度并被格式化成「9点」——时间数据失真，恰好违背本次变更目的。故第 1、3 项为必要条件而非优化项。

## 2. 验证结果

### 2.1 静态验证（`_v6.js`）

| # | 项 | 实测结果 | 判定 |
| --- | --- | --- | --- |
| V1 | 内联 JS 语法编译（`new Function`） | PASS，1 个脚本块 | PASS |
| V2 | 白名单单测 49 例 | `49/49`，无误接受、无误拒绝 | PASS |
| V3 | `24点` 归一化 | `{"hour":0,"nextDay":true,"text":"24点"}`；`0点` → `{"hour":0,"nextDay":false}` | PASS |
| V4 | 非整点隐藏刻度 | `base`/`base+1h` 出标签；`base+23min`、`base+30min`、`base+0.5h`、`base+1ms` 全返回 `undefined` | PASS |
| V5 | 全窗口刻度合法性 | 13 根：`10点 12点 14点 16点 18点 20点 22点 0点 2点 4点 6点 8点 10点`，逐个通过白名单正则 | PASS |
| V6 | 轴端点整点对齐 | `2026/8/21 10:00:00 → 2026/8/22 10:00:00`，`xMin % 3600000 = 0`、`xMax - xMin = 86400000` | PASS |
| V7 | 产物核对 | `STRICT_HOUR_RE/parseStrictHour/formatHourLabel/stepSize: HOUR_MS * 2/autoSkip: false/max: xMax` 全 true；`maxTicksLimit: 12`、`hour:'2-digit',minute:'2-digit'` 残留 false | PASS |

V2 覆盖的拒绝用例（全部按预期返回 `null`）：

| 类别 | 用例 |
| --- | --- |
| 分钟/小数 | `9:30点`、`10.5点`、`11:45点`、`9点30分`、`9.0点` |
| 错误后缀 | `9点钟`、`9时`、`9小时`、`9h`、`9H` |
| 格式变体 | `9`、`9:00`、`9 o'clock`、`九点`、`二十四点`、`点` |
| 边界写法 | `09点`、`０点`、`９点`、`１２点`、`+9点`、`-1点`、`1e1点`、`9．点`、`" 9点"`、`"9点 "`、`""` |
| 越界 | `25点`、`30点` |
| 类型 | `null`、`undefined`、`9`(number)、`24`(number)、`0`(number)、`NaN`、`{}`、`[]` |

### 2.2 生产实测（`_v6b.js`，8787 已用 `start-monitor.ps1` 重启加载）

| # | 项 | 实测结果 | 判定 |
| --- | --- | --- | --- |
| P1 | `GET /api/health` | `200 status=ok` | PASS |
| P2 | 页面产物（服务端返回体） | `200`，31270 字节；四项新标记全 true，`maxTicksLimit: 12` 残留 false | PASS |
| P3 | `GET /api/history` | `200 range=24h points=340`，340/340 落在整点窗口内 | PASS |
| P4 | 采样点覆盖整点窗口 | 首点 `2026/8/21 19:45:31` ≥ `xMin`，无点被裁剪 | PASS |
| P5 | 重启后登录态 | `preflight login = true account=<account-id> name=<user-name>`；`[fetch] OK 5h=60.731% weekly=45.907% monthly=16.068%` | PASS |

**注**：`index.html` 在 `server.js` L833 启动时读入 `FRONTEND_HTML` 常量缓存，改前端**必须重启服务**。首轮 P2 即因未重启而 FAIL，重启后转 PASS——此为本次实测发现的部署要点。

结论：静态 7 项 + 生产 5 项，共 12 项全 PASS。

## 3. 回滚方案

| 级别 | 操作 |
| --- | --- |
| R6（本次回滚） | `index.html`：① 删除 `HOUR_MS`/`STRICT_HOUR_RE`/`parseStrictHour`/`formatHourLabel` 代码块；② `drawChart` 中 `xMax` 改回 `Date.now()`、`xMin` 改回 `now - 86400000`，增量分支 `scales.x.max` 改回 `now`；③ `scales.x.ticks` 恢复 `{ color:'#8b98a5', maxTicksLimit: 12, autoSkip: true, callback: (v) => new Date(v).toLocaleTimeString('zh-CN',{hour12:false,hour:'2-digit',minute:'2-digit'}) }`；④ **重启服务** |
| 影响面 | 纯前端显示层，无服务端、无持久化数据变更，回滚零数据风险 |

## 4. 遗留事项（本次新增）

| # | 事项 | 说明 |
| --- | --- | --- |
| L13 | `server.js` `clampHour` 仍为静默钳制 | L128-132 对 `quietHours.start/end` 做 `parseInt` + `Math.min(23, Math.max(0, n))`：`10.5`→10、`"9点30分"`→9、`"九点"`→0、`24`→23，全部静默兜底，与本次严格验证语义相反。按用户裁定「仅改趋势图横轴」，本阶段未动。若后续要覆盖配置层，需将 `clampHour` 改为返回错误并让 `POST /api/config` 回 400 |
| L14 | `weeklyReset.hour` 无任何验证 | L58、L907、L920-921 直接使用配置值，未经范围或类型校验。同属配置层，本阶段范围外 |
| L15 | 刻度步长为固定 2 小时 | 未随容器宽度自适应。窄屏下 13 根刻度可能拥挤，Chart.js 因 `autoSkip: false` 不会自动抽稀。若需自适应，应改为按宽度选择 `HOUR_MS * n`（n ∈ {1,2,3,4,6}），仍保持整点倍数 |
| L16 | 临时验证脚本残留 | `_v6.js`、`_v6b.js` 需用户在沙箱外清理（沙箱禁止删除 D 盘文件，同 L4、L12） |

---

# 变更记录 CHG-20260822-05：周期卡半屏单行布局

| 项 | 内容 |
| --- | --- |
| 变更编号 | CHG-20260822-05 |
| 实施时间 | 2026-08-22 10:2x（本地时区 GMT+8） |
| 负责人 | AI 执行，用户授权 |
| 变更类型 | 前端布局与排版（纯 CSS + 文本格式，不改数据链路） |
| 影响文件 | `index.html`（`.grid`/`.cards`/`.card` 系列 CSS、`fmtTimeShort`、`renderSnapshot` 卡片渲染与无数据分支） |
| 用户裁定 | ① 容器宽度语义 = 半屏分屏时保持半屏内单行，全屏时铺满全宽（响应式，非固定 `50vw`）；② 极窄屏（手机竖屏）不考虑，仅桌面使用 |
| 「单行」解读 | 三张周期卡（`5h`/`weekly`/`monthly`）横向排一行；卡内每个数据元素自身不折行、不溢出。非指全部文字挤成一条物理行 |

## 1. 变更内容

### 1.1 布局约束（要求 2）

| # | 改动 | 原值 | 原因 |
| --- | --- | --- | --- |
| 1 | `.cards { grid-template-columns: repeat(3, minmax(0, 1fr)) }` | `repeat(auto-fit, minmax(260px, 1fr))` | 半屏视口约 640px，扣 `main` padding 48px 与 gap 后可用约 592px；`260×3 + 32 = 812px > 592px`，`auto-fit` 必然回落多行 |
| 2 | `minmax(0, 1fr)` + `.card { min-width: 0 }` | 无 | grid item 默认 `min-width: auto`（= min-content），`.pct` 大字号与 `.reset` 长文本会撑破列宽导致溢出容器边界 |
| 3 | `.card>* { white-space: nowrap; overflow: hidden; text-overflow: ellipsis }` | 无 | 每个数据元素强制单行；异常超长值以省略号截断而非撑破容器 |
| 4 | 新增 `.card.span-all { grid-column: 1 / -1 }` | 无 | 无数据提示卡横跨三列，避免被压成 1/3 宽 |
| 5 | 新增豁免类 `.card>.wrap { white-space: normal; overflow: visible }` | 无 | 说明性长文案（「请确认 arkcli 已登录且订阅了 Agent Plan。」）需完整可读，不参与截断 |

### 1.2 视觉设计（要求 3、4）

| 元素 | 新值 | 原值 |
| --- | --- | --- |
| `.grid` gap | `clamp(8px, 0.9vw, 16px)` | `16px` |
| `.card` padding | `clamp(10px, 1vw, 16px)` | `16px` |
| `.card .label` | `clamp(10px, 0.85vw, 12px)` | `12px` |
| `.card .pct` | `clamp(20px, 2.4vw, 36px)` + `line-height: 1.15` + `tabular-nums` | `36px` |
| `.card .nums` | `clamp(10px, 0.95vw, 12px)` + `tabular-nums` | `12px` |
| `.bar` margin-top | `clamp(8px, 0.8vw, 12px)` | `12px` |
| `.reset` | `font-size: clamp(9px, 0.8vw, 11px)`、`margin-top: clamp(6px, 0.6vw, 8px)` | `11px` / `8px` |

采用 `clamp()` 流式排版而非媒体查询断点，直接满足「分屏保半屏、全屏铺全宽」的响应式要求，无断点跳变。`tabular-nums` 保证 60s 刷新时百分比数字等宽，不产生横向抖动。视觉层次维持三级：`.pct`（大号粗体，主色）＞ `.nums`（次级 muted）＞ `.reset`（最小 muted）。

### 1.3 长文本兜底

| # | 改动 | 说明 |
| --- | --- | --- |
| 1 | 新增 `fmtTimeShort(iso)` | 卡内重置时间省略年与秒（`month/day hour:minute`），压缩卡内最长字符串。完整格式仍由 `fmtTime` 用于表格与 header |
| 2 | `resetEl.title` = `countdown + fmtTime` 完整值 | 万一仍被 ellipsis 截断，悬停可读完整重置时间 |
| 3 | `numsEl.title` = 原始未缩写数值 | `fmtNum` 会把 `1234567` 缩写为 `1.23M`，`title` 保留精确值供核对 |
| 4 | 无数据卡改 `class="card span-all"` + `class="nums wrap"` | 见 1.1 第 4、5 项 |

## 2. 验证结果

### 2.1 静态验证（`_v7.js`）

| # | 项 | 实测结果 | 判定 |
| --- | --- | --- | --- |
| V1 | 内联 JS 语法编译（`new Function`） | PASS，1 个脚本块 | PASS |
| V2 | `.cards` 固定三列 + 旧 `auto-fit 260px` 已移除 | 两项均 true | PASS |
| V3 | 溢出防护（`min-width: 0` + `nowrap`/`ellipsis`） | 两项均 true | PASS |
| V4 | 提示卡跨列（定义 + 使用 + 豁免规则） | 三项均 true | PASS |
| V5 | 流式排版（`clamp()` 数量 ≥ 8 + 两处 `tabular-nums`） | `clamp() = 8` | PASS |
| V6 | 长文本兜底（`fmtTimeShort` + 两处 `title`） | 三项均 true | PASS |
| V7 | 半屏宽度预算推算 | 视口 640 → 可用 592、gap 8、列宽 192、padding 10、内容宽 **170px** > 120px | PASS |

V7 分步推算（半屏 = 1280 全屏的一半，即视口 640px）：

| 步骤 | 计算 | 结果 |
| --- | --- | --- |
| 1 可用宽 | `640 - 24×2`（`main` 左右 padding） | 592 px |
| 2 gap | `clamp(8, 0.009×640=5.76, 16)` → 取下限 | 8 px |
| 3 单列宽 | `(592 - 8×2) / 3` | 192 px |
| 4 卡内 padding | `clamp(10, 0.01×640=6.4, 16)` → 取下限 | 10 px |
| 5 内容宽 | `192 - 10×2 - 1×2`（边框） | 170 px |

对照实测文本宽度（`.nums` 在半屏下实际字号为 clamp 下限 **10px**，中文按 1.0em、半角按 0.55em 估算）：三卡 `nums` 行为 144.5 / 144.5 / 150.0 px，**均小于 170px 内容宽，完整显示不触发截断**。`fmtNum` 的 K/M/B 缩写是关键——若用原始数值（如 `已用 1350 / 总额 2000 AFP`）宽度会显著上升。`.reset` 行字号为 clamp 下限 9px，`重置倒计时 3小时25分 · 8/22 12:25` 估算约 155px，同样在预算内。

### 2.2 生产实测（`_v7b.js`，8787 已用 `start-monitor.ps1` 重启加载）

| # | 项 | 实测结果 | 判定 |
| --- | --- | --- | --- |
| P1 | `GET /api/health` | `200` | PASS |
| P2 | 页面产物 | `200`，32498 字节 | PASS |
| P2a-f | 产物标记核对 | `repeat(3, minmax(0, 1fr))`、`min-width: 0`、`.card.span-all`、`tabular-nums`、`fmtTimeShort` 全 true；旧 `minmax(260px` 残留 false | PASS |
| P3 | 三周期均在 | `5h / weekly / monthly` | PASS |
| P4 | 半屏下 `nums` 行完整显示 | 超宽卡片数 **0 / 3**。`5h` 67.5% / 144.5px；`weekly` 47.8% / 144.5px；`monthly` 16.7% / 150.0px | PASS |

重启日志：`preflight login = true account=<account-id> name=<user-name>`；`[fetch] OK 5h=66.298% weekly=47.498% monthly=16.624%`。

结论：静态 15 项 + 生产 10 项，共 25 项全 PASS。

## 3. 回滚方案

| 级别 | 操作 |
| --- | --- |
| R7（本次回滚） | `index.html`：① `.cards` 改回 `grid-template-columns: repeat(auto-fit, minmax(260px, 1fr))`；② `.grid` gap 改回 `16px`；③ `.card` padding 改回 `16px` 并删 `min-width: 0`；④ 删除 `.card.span-all`、`.card>*`、`.card>.wrap` 三条规则；⑤ `.label`/`.pct`/`.nums`/`.bar`/`.reset` 字号间距改回定值（12px / 36px / 12px / 12px / 11px+8px），删 `line-height`、`tabular-nums`；⑥ 删除 `fmtTimeShort`，`resetEl` 改回 `fmtTime` 并删两处 `title`；⑦ 无数据卡改回 `class="card"` + `class="nums"`；⑧ **重启服务** |
| 影响面 | 纯前端显示层，无服务端、无持久化数据变更，回滚零数据风险 |

## 4. 遗留事项（本次新增）

| # | 事项 | 说明 |
| --- | --- | --- |
| L17 | 极端数值下仍可能截断 | 当前三卡 `nums` 宽 144-150px < 170px 预算，有约 20px 余量。若额度升级到 9 位数（`已用 123.45M / 总额 999.99M AFP`）会突破预算并触发 ellipsis——已由 `numsEl.title` 与详情表格兜底，非溢出容器 |
| L18 | 半屏未做真实浏览器视觉回归 | V7 为宽度预算分步推算 + 产物标记核对，未在浏览器 640px 视口截图确认。属前端渲染，无自动化手段覆盖（同 L9） |
| L19 | `.live` 面板仍为 `auto-fit minmax(160px, 1fr)` | 本次用户仅要求周期卡，`.live` 网格在半屏下仍会折行。未改动 |
| L20 | 临时验证脚本残留 | `_v7.js`、`_v7b.js` 需用户在沙箱外清理（同 L4、L12、L16） |

---

# CHG-20260822-06 移除「实时增量」面板 section

| 项 | 内容 |
| --- | --- |
| 变更编号 | CHG-20260822-06 |
| 变更时间 | 2026-08-22 10:00 |
| 变更类型 | 前端功能移除（展示层） |
| 触发需求 | 移除浏览器中选中的 `<section class="panel">`（实时增量面板），要求不影响剩余内容结构完整性与功能正常性，且移除后无残留痕迹 |
| 变更文件 | `index.html`（唯一），`server.js` **未改动** |
| 口径裁定 | 仅移除前端展示层，保留后端 `/api/report-usage` 接口与 `liveCounter`。理由：该接口是业务侧数据入口，删除会使外部上报方收到 404，违反「不影响剩余内容功能正常性」 |

## 1. 移除范围（明确清单）

### 1.1 HTML 结构

| 位置（改前行号） | 内容 | 处置 |
| --- | --- | --- |
| L511-530 | `<section class="panel">` 整块，含 `<h2>实时增量（per-request 累加，来自 POST /api/report-usage）</h2>`、`#live-meta`、`.live` 容器及三个 `.item`（`#live-tokens`、`#live-req`、`#live-at`） | 整段删除（20 行） |

### 1.2 CSS 规则

| 位置（改前行号） | 选择器 | 处置 |
| --- | --- | --- |
| L307-312 | `.live` | 删除（`display:grid` + `auto-fit minmax(160px,1fr)` + `gap:12px` + `margin-top:12px`） |
| L314-318 | `.live .item` | 删除 |
| L320-323 | `.live .item .k` | 删除 |
| L325-329 | `.live .item .v` | 删除 |

### 1.3 JavaScript 逻辑

| 位置（改前行号） | 内容 | 处置 |
| --- | --- | --- |
| L753-758 | `function renderLive(live)`（含对 `#live-tokens`/`#live-req`/`#live-at`/`#live-meta` 的四处 DOM 写入） | 删除函数定义 |
| L919 | `renderLive(state.live || {});`（轮询分支） | 删除调用 |
| L984 | `renderLive(msg.live || {});`（SSE `snapshot` 分支内） | 删除调用 |
| L985-986 | `} else if (msg.type === 'live') { renderLive(msg.live || {}); }` | 删除整个 else-if 分支，`if (msg.type === 'snapshot')` 收尾为独立 `if` |

**必须同步删除 JS 的原因**：若只删 HTML 保留 `renderLive`，`$('live-tokens')` 会返回 `null`，`.textContent` 赋值抛 `TypeError`，进而中断 `refresh()` 的 `renderSnapshot` 后续流程与 SSE `onmessage`——即破坏剩余功能正常性。

### 1.4 有意保留（非残留）

| 位置 | 内容 | 保留理由 |
| --- | --- | --- |
| `server.js` L78 | `liveCounter` 状态变量 | 上报接口的累加载体 |
| `server.js` L427 | `/api/state` 响应 `live` 字段 | 契约兼容，删除会破坏其他潜在消费方 |
| `server.js` L762-780 | `POST /api/report-usage` 路由 + `broadcast({type:'live'})` | 业务侧数据入口，删除即 404 |
| `server.js` L594 / L930-931 / L954 | `liveRequests`/`liveTokens` 日志与维护接口字段 | 运维可观测性 |
| `server.js` L937 | 周额度重置时 `liveCounter = resetLiveCounter()` | CHG-03 已验证逻辑，与前端无关 |

前端不再消费 SSE 的 `type === 'live'` 消息，该消息被 `onmessage` 静默忽略（无 else 分支），不产生异常。

## 2. 验证结果

### 2.1 静态检查

| # | 项 | 实测结果 | 判定 |
| --- | --- | --- | --- |
| V1 | 残留 Grep（`live-meta\|live-tokens\|live-req\|live-at\|renderLive\|\.live\|'live'\|\.item`） | **No matches found** | PASS |
| V2 | 残留 Grep（`live\|实时增量\|report-usage`，全字符串） | **No matches found** | PASS |
| V3 | 内联 JS 编译 | 1 块，编译 1 块，无语法错误 | PASS |
| V4 | `<section>` 开闭配平 | open=2 / close=2（原 3/3，删 1 对） | PASS |
| V5 | 文件字节数 | 32498 → **30906**（−1592 字节） | PASS |

### 2.2 生产实测（`_v8.js`，8787 已用 `start-monitor.ps1` 重启加载）

| # | 项 | 实测结果 | 判定 |
| --- | --- | --- | --- |
| P1 | `GET /api/health` | `200` | PASS |
| P2 | 页面产物无 live 残留 | `200`，30906 字节；九项残留标记（`live-meta`/`live-tokens`/`live-req`/`live-at`/`renderLive`/`class="live"`/`.live{`/`实时增量`/`msg.type === 'live'`）全 **false** | PASS |
| P3 | 剩余结构完整 | section 2/2 配平；趋势面板、`#chart`、`#cards`、`#alerts`、`#hist-count` 全在 | PASS |
| P4 | 阶段七布局产物未被破坏 | `repeat(3, minmax(0, 1fr))`、`min-width: 0`、`.card.span-all`、`tabular-nums`、`fmtTimeShort` 全 true；旧 `minmax(260px` false | PASS |
| P5 | 阶段六小时验证产物未被破坏 | `STRICT_HOUR_RE`、`parseStrictHour`、`formatHourLabel` 全 true | PASS |
| P6 | 内联 JS 编译 | blocks=1 compiled=1 | PASS |
| P7 | `/api/state` 三周期完整 | `["5h","weekly","monthly"]`，`online=true` | PASS |
| P8 | 后端 `live` 字段保留 | `{"totalTokens":0,"lastAt":null,"requests":0}` | PASS |
| P9 | `POST /api/report-usage` 仍可用 | `200`，`{"ok":true,"live":{"totalTokens":1,...,"requests":1}}` | PASS |
| P10 | `/api/history` 正常 | `points=368` | PASS |

重启日志：`preflight login = true account=<account-id> name=<user-name>`；`[fetch] OK 5h=71.297% weekly=48.926% monthly=17.124%`。

结论：静态 5 项 + 生产 10 项，共 15 项全 PASS。目标 section 已彻底删除，无残留痕迹；剩余结构与功能（周期卡、趋势图、告警、自动刷新、SSE、上报接口）全部正常。

**自我纠错记录**：`_v8.js` 首轮 P7/P9 报 FAIL，排查为验证脚本字段名写错——`periods` 位于 `snapshot.periods` 而非 `/api/state` 顶层；上报字段按 `server.js` L766 契约为 `totalTokens` 而非 `tokens`。修正脚本后重跑 10/10 PASS，产品侧无缺陷。

## 3. 回滚方案

| 级别 | 操作 |
| --- | --- |
| R8（本次回滚） | `index.html`：① 在「过去 24 小时用量趋势」section 前插回实时增量 section（20 行，见 1.1）；② 在 `.offline-banner` 前插回 `.live`/`.live .item`/`.live .item .k`/`.live .item .v` 四条 CSS；③ 在 `applyHistory` 前插回 `renderLive` 函数（6 行）；④ `refresh()` 中 `renderSnapshot(state)` 后插回 `renderLive(state.live \|\| {});`；⑤ SSE `onmessage` 恢复 `else if (msg.type === 'live')` 分支；⑥ **重启服务**（`FRONTEND_HTML` 启动时缓存） |
| 影响面 | 纯前端显示层，`server.js` 零改动，无持久化数据变更，回滚零数据风险 |

## 4. 遗留事项

| # | 事项 | 说明 |
| --- | --- | --- |
| L19 | **已关闭** | 原「`.live` 面板半屏下折行」（CHG-05 遗留）随本次 section 移除自然消解 |
| L21 | 后端 live 链路成为无前端消费者的旁路 | `liveCounter` 与 `/api/report-usage` 仍在累加与广播，但页面不再展示。若后续确认无外部上报方，可另立变更移除全链路（含 `/api/state` 的 `live` 字段，属契约变更需评估） |
| L22 | 临时验证脚本残留 | `_v8.js` 需用户在沙箱外清理（同 L4、L12、L16、L20） |
