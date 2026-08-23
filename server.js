/**
 * Agent Plan 用量实时监控服务
 * --------------------------------
 * 数据源（混合模式）：
 *   1) 定时轮询 `arkcli usage plan --product agent-plan --format json`
 *      —— 套餐配额快照（5h / weekly / monthly 已用/总额/重置时间）。
 *         采样间隔 30s，可在 config.json 调整。
 *   2) 接收 per-request usage 上报（POST /api/report-usage）
 *      —— 业务侧在每次 arkcli +chat/+gen 调用后，把返回里的 .usage 字段 POST 上来，
 *         服务做滑动窗口累加，实现真正秒级实时 AFP/Token 增量。
 *
 * 采样调度：每日 22:00 起进入静默窗口，停止定时轮询，次日 07:00 自动恢复。
 *           静默期间 POST /api/refresh 仍可手动强制拉取一次。
 *
 * 配置持久化：运行参数写入 config.json，重启后自动读取；
 *             每次变更追加明细到 config-changes.log。
 *
 * 离线降级：每次成功拉取后写入 cache.json；网络中断时 API 返回最近一次缓存 + stale 标记。
 */

const http = require('http');
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const url = require('url');
const os = require('os');
const crypto = require('crypto');

const PORT = parseInt(process.env.PORT || '8787', 10);
const PRODUCT = process.env.APM_PRODUCT || 'agent-plan'; // 个人版 Agent Plan
const CACHE_FILE = path.join(__dirname, 'cache.json');
const HISTORY_FILE = path.join(__dirname, 'history.json');
const CONFIG_FILE = path.join(__dirname, 'config.json');
const CHANGELOG_FILE = path.join(__dirname, 'config-changes.log');
const HISTORY_MAX = 2000; // 最多保留 2000 条快照
const MAINT_LOG_FILE = path.join(__dirname, 'maintenance.log');

/**
 * arkcli 登录态目录（HOME/USERPROFILE 重定向目标）。
 * arkcli 没有 --config-dir 之类的 flag，唯一能改状态目录的通路就是 HOME/USERPROFILE，
 * 因此这里显式指定，避免继承到一个没有写权限的 USERPROFILE 导致 staging 目录创建失败。
 * 留空（ARKCLI_HOME='' 且无默认值）时保持继承当前进程环境的原行为。
 */
const ARKCLI_HOME = process.env.ARKCLI_HOME || '';
const SERVICE_STARTED_AT = new Date();

/**
 * 默认运行配置。写入 config.json 后重启仍生效。
 * pollIntervalMs : 采样间隔，60s（与前端自动刷新周期对齐）。
 * quietHours     : 每日静默窗口，start=22 表示 22:00 起停止定时轮询，
 *                  end=7 表示次日 07:00 恢复。跨零点区间自动处理。
 *                  静默期间 POST /api/refresh 仍可强制拉取一次。
 */
const DEFAULT_CONFIG = {
  pollIntervalMs: 60000,
  quietHours: { enabled: true, start: 22, end: 7 },
  thresholds: { warn: 70, critical: 90 },
  // 每周维护窗口：默认周一 00:05 本地时间，与套餐 weekly 周期起点对齐
  weeklyReset: { enabled: true, dayOfWeek: 1, hour: 0, minute: 5 },
};

// 环境变量临时覆盖标记：true 表示 pollIntervalMs 被环境变量覆盖，写盘时用文件原值
let envOverridePoll = false;
// 配置文件中读取的原始 pollIntervalMs，用于环境变量覆盖时写盘不被污染
let filePollIntervalMs = null;

let config = loadConfig();
// 预警阈值（百分比），可通过 setting 接口动态调整
let thresholds = config.thresholds;

/** 最近一次 arkcli 拉到的配额快照 */
let latestSnapshot = null;
let lastFetchOk = false;
let lastFetchError = null;
let lastFetchAt = null;
let online = true;

/** per-request 实时增量缓冲：{ received, totalTokens, lastAt, requests } */
let liveCounter = resetLiveCounter();

/** 静默窗口日志去重标记，避免每个采样周期重复打印 */
let quietLogged = false;

/** fetch 互斥锁：正在进行中的 Promise，并发请求复用同一个 */
let fetchInFlight = null;

/** 最近一次未捕获异常摘要，暴露在 /api/health 里便于事后定位 */
let lastUncaught = null;

function resetLiveCounter() {
  return { totalTokens: 0, lastAt: null, requests: 0 };
}

/** 历史快照环形序列 */
let history = loadHistory();

/* ---------------- 配置持久化 ---------------- */
function loadConfig() {
  let cfg = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  let filePoll = null;
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    filePoll = raw.pollIntervalMs ?? null;
    cfg = {
      pollIntervalMs: raw.pollIntervalMs ?? cfg.pollIntervalMs,
      quietHours: { ...cfg.quietHours, ...(raw.quietHours || {}) },
      thresholds: { ...cfg.thresholds, ...(raw.thresholds || {}) },
      weeklyReset: { ...cfg.weeklyReset, ...(raw.weeklyReset || {}) },
    };
  } catch {
    /* 首次启动无配置文件，用默认值并落盘 */
  }
  // 环境变量可临时覆盖采样间隔（不写回文件）
  if (process.env.APM_POLL_MS) {
    const envVal = parseInt(process.env.APM_POLL_MS, 10);
    if (Number.isFinite(envVal) && envVal > 0) {
      cfg.pollIntervalMs = envVal;
      envOverridePoll = true;
    }
  }
  cfg.pollIntervalMs = Math.max(3000, cfg.pollIntervalMs);
  cfg.quietHours.start = clampHour(cfg.quietHours.start);
  cfg.quietHours.end = clampHour(cfg.quietHours.end);
  // 记录文件原值，供 saveConfig 写盘时使用
  filePollIntervalMs = filePoll ?? cfg.pollIntervalMs;
  return cfg;
}

function clampHour(h) {
  const n = parseInt(h, 10);
  if (isNaN(n)) return 0;
  return Math.min(23, Math.max(0, n));
}

function saveConfig() {
  try {
    config.thresholds = thresholds;
    // 环境变量覆盖时，写盘用文件原值，不把临时覆盖值持久化
    const toWrite = { ...config };
    if (envOverridePoll) {
      toWrite.pollIntervalMs = filePollIntervalMs;
    }
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(toWrite, null, 2));
  } catch (e) {
    console.error('[config] save failed:', e.message);
  }
}

/** 记录配置变更明细，追加到 config-changes.log */
function logConfigChange(source, changes) {
  const entries = Object.entries(changes);
  if (!entries.length) return;
  const ts = new Date().toISOString();
  const lines = entries
    .map(([k, v]) => `${ts} [${source}] ${k}: ${JSON.stringify(v.from)} -> ${JSON.stringify(v.to)}`)
    .join('\n');
  try {
    fs.appendFileSync(CHANGELOG_FILE, lines + '\n');
  } catch (e) {
    console.error('[changelog] write failed:', e.message);
  }
  console.log('[config] ' + lines.split('\n').join('\n[config] '));
}

/* ---------------- 静默窗口 ---------------- */
/** 判断给定时间是否落在静默窗口内（支持跨零点，如 22 -> 7） */
function isQuietNow(now = new Date()) {
  const q = config.quietHours;
  if (!q.enabled) return false;
  if (q.start === q.end) return false;
  const h = now.getHours();
  return q.start < q.end ? h >= q.start && h < q.end : h >= q.start || h < q.end;
}

/** 下一次状态切换时间：静默中返回恢复时刻，采样中返回进入静默时刻 */
function nextBoundary(now = new Date()) {
  const q = config.quietHours;
  if (!q.enabled) return null;
  const targetHour = isQuietNow(now) ? q.end : q.start;
  const d = new Date(now);
  d.setMinutes(0, 0, 0);
  d.setHours(targetHour);
  if (d <= now) d.setDate(d.getDate() + 1);
  return d.toISOString();
}

function loadHistory() {
  try {
    return JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
  } catch {
    return [];
  }
}

function saveHistory() {
  try {
    fs.writeFileSync(HISTORY_FILE, JSON.stringify(history));
  } catch (e) {
    console.error('[history] save failed:', e.message);
  }
}

function loadCache() {
  try {
    const c = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    latestSnapshot = c.snapshot;
    lastFetchAt = c.fetchedAt;
    // 注意：此处不置 lastFetchOk=true。缓存命中≠最近一次拉取成功；
    // lastFetchOk 由启动时的 fetchOnce() 在真正成功后置位，
    // 否则重启后 health 的 ok/stale 会把陈旧缓存误报为新鲜数据。
    console.log('[cache] loaded snapshot from', new Date(lastFetchAt).toLocaleString());
  } catch {
    /* 无缓存 */
  }
}

function saveCache() {
  if (!latestSnapshot) return;
  try {
    fs.writeFileSync(
      CACHE_FILE,
      JSON.stringify({ snapshot: latestSnapshot, fetchedAt: lastFetchAt })
    );
  } catch (e) {
    console.error('[cache] save failed:', e.message);
  }
}

/**
 * 解析 arkcli 可执行文件的真实路径。
 *
 * Windows 上 npm 全局装的是 arkcli.cmd（批处理 shim），execFile 不会自动补扩展名；
 * 而 Node 24 起出于 CVE-2024-27980 的修补，直接 spawn .cmd 且不带 shell 会抛 EINVAL，
 * 带 shell:true 又触发 DEP0190（参数不转义，存在命令注入面）。
 * 因此优先穿透 shim，定位到 shim 背后的原生 exe：
 *   <npm-prefix>\node_modules\@volcengine\ark-cli\bin\arkcli-windows-<arch>.exe
 * 命中 exe 时 shell=false，彻底消除注入面；实在找不到才退回 .cmd + shell=true。
 *
 * @returns {{bin: string, shell: boolean, kind: string}}
 */
function resolveArkcliBin() {
  if (process.env.ARKCLI_PATH) {
    const p = process.env.ARKCLI_PATH;
    return { bin: p, shell: /\.(cmd|bat)$/i.test(p), kind: 'env' };
  }
  const { execFileSync } = require('child_process');
  if (process.platform !== 'win32') return { bin: 'arkcli', shell: false, kind: 'posix' };

  let cmdPath = null;
  try {
    const out = execFileSync('where.exe', ['arkcli'], { encoding: 'utf8' });
    const lines = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    const exe = lines.find((l) => /\.exe$/i.test(l));
    if (exe) return { bin: exe, shell: false, kind: 'where-exe' };
    cmdPath = lines.find((l) => /\.cmd$/i.test(l)) || lines[0] || null;
  } catch { /* where 失败则走后面的 fallback */ }

  // 由 .cmd shim 推导原生 exe：shim 与 node_modules 同级
  if (cmdPath) {
    const arch = process.arch === 'arm64' ? 'arm64' : 'amd64';
    const guess = path.join(
      path.dirname(cmdPath),
      'node_modules', '@volcengine', 'ark-cli', 'bin', `arkcli-windows-${arch}.exe`
    );
    if (fs.existsSync(guess)) return { bin: guess, shell: false, kind: 'shim-resolved' };
    return { bin: cmdPath, shell: true, kind: 'cmd-shim' };
  }
  return { bin: 'arkcli.cmd', shell: true, kind: 'fallback' };
}

const ARKCLI = resolveArkcliBin();
const ARKCLI_BIN = ARKCLI.bin;

/**
 * 构造 arkcli 子进程环境变量。
 * ARKCLI_HOME 非空时显式覆盖 USERPROFILE/HOME，把登录态目录钉在指定路径上。
 * @param {string} [homeOverride] 单次调用级别的 home 覆盖，优先级高于全局 ARKCLI_HOME
 */
function buildArkcliEnv(homeOverride) {
  const env = {
    ...process.env,
    ARKCLI_NO_UPDATE_NOTIFIER: '1',
    ARKCLI_CALLER_TYPE: 'ai_agent',
    ARKCLI_CALLER_NAME: process.env.ARKCLI_CALLER_NAME || 'trae',
    ARKCLI_SKILL_NAME: 'arkcli-usage',
  };
  const home = homeOverride || ARKCLI_HOME;
  if (home) {
    env.USERPROFILE = home;
    env.HOME = home;
    env.ARKCLI_HOME = home;
  }
  return env;
}

/**
 * 调用 arkcli 并解析 JSON 输出。
 * @param {string[]} args 子命令参数（数组形式传入，不做字符串拼接）
 * @param {{home?: string, timeout?: number}} [opts] home 可显式指定本次调用的 ARKCLI_HOME
 */
function callArkcli(args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      ARKCLI_BIN,
      args,
      {
        env: buildArkcliEnv(opts.home),
        timeout: opts.timeout || 15000,
        windowsHide: true,
        maxBuffer: 8 * 1024 * 1024,
        shell: ARKCLI.shell,
      },
      (err, stdout, stderr) => {
        if (err) return reject(new Error((stderr || err.message).trim()));
        try {
          resolve(JSON.parse(stdout));
        } catch (e) {
          reject(new Error('arkcli 输出非 JSON: ' + stdout.slice(0, 300)));
        }
      }
    );
  });
}

function findAgentPlan(data) {
  if (!data || !Array.isArray(data.items)) return null;
  return (
    data.items.find((it) => it.product === PRODUCT && it.subscribed) ||
    data.items.find((it) => it.product === PRODUCT) ||
    null
  );
}

/**
 * 拉取一次配额快照。
 * @param {{force?: boolean, reason?: string}} opts force=true 时忽略静默窗口（手动刷新）
 * @returns {Promise<boolean>} true 表示本次实际执行了拉取，false 表示静默跳过或复用了进行中的请求
 */
async function fetchOnce(opts = {}) {
  const { force = false, reason = 'poll' } = opts;
  if (!force && isQuietNow()) {
    if (!quietLogged) {
      quietLogged = true;
      console.log(
        `[quiet] 进入静默窗口（${config.quietHours.start}:00-${config.quietHours.end}:00），` +
        `定时采样已暂停，将于 ${new Date(nextBoundary()).toLocaleString('zh-CN', { hour12: false })} 恢复`
      );
      broadcast(buildPayload());
    }
    return false;
  }
  if (quietLogged && !isQuietNow()) {
    quietLogged = false;
    console.log('[quiet] 已退出静默窗口，恢复定时采样');
  }

  // 并发互斥：已有进行中的请求则复用，避免 spawn 多个 arkcli 子进程
  if (fetchInFlight) {
    await fetchInFlight;
    return false;
  }

  fetchInFlight = (async () => {
    try {
      const data = await callArkcli(['usage', 'plan', '--product', PRODUCT, '--format', 'json']);
      const item = findAgentPlan(data);
      if (!item) {
        throw new Error('当前账号未查到 agent-plan 订阅（items 为空或全部 unsubscribed）');
      }
      if (item.error) throw new Error(item.error);

      const snapshot = {
        fetchedAt: new Date().toISOString(),
        viewer: data.viewer || null,
        product: item.product,
        edition: item.edition,
        tier: item.tier || null,
        periods: (item.periods || []).map((p) => ({
          label: p.label,
          used: p.used ?? null,
          total: p.total ?? null,
          percent: typeof p.percent === 'number' ? p.percent : null,
          reset_at: p.reset_at || null,
        })),
      };

      latestSnapshot = snapshot;
      lastFetchOk = true;
      lastFetchError = null;
      lastFetchAt = snapshot.fetchedAt;
      online = true;
      saveCache();

      history.push({ t: snapshot.fetchedAt, periods: snapshot.periods });
      if (history.length > HISTORY_MAX) history = history.slice(-HISTORY_MAX);
      saveHistory();

      broadcast(buildPayload());
      console.log(
        `[fetch] OK ${snapshot.periods.map((p) => `${p.label}=${p.percent}%`).join(' ')}`
      );
    } catch (e) {
      lastFetchOk = false;
      lastFetchError = e.message;
      online = false;
      console.error('[fetch] failed:', e.message);
      // 即便失败也广播一次 stale 状态，让前端立即显示离线标记
      broadcast(buildPayload());
    }
  })();

  try {
    await fetchInFlight;
    return true;
  } finally {
    fetchInFlight = null;
  }
}

function buildPayload() {
  const quiet = isQuietNow();
  return {
    type: 'snapshot',
    online,
    fetchedAt: lastFetchAt,
    ok: lastFetchOk,
    error: lastFetchError,
    stale: !online, // 网络/命令失败时，前端数据来自缓存
    snapshot: latestSnapshot,
    live: liveCounter,
    thresholds,
    config: {
      pollIntervalMs: config.pollIntervalMs,
      quietHours: config.quietHours,
    },
    quiet,
    nextBoundary: nextBoundary(),
    serverTime: new Date().toISOString(),
  };
}

/* ---------------- SSE ---------------- */
const sseClients = new Set();

function broadcast(payload) {
  const line = `data: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(line);
    } catch {
      sseClients.delete(res);
    }
  }
}

function startSse(req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'Access-Control-Allow-Origin': '*',
  });
  res.write(`retry: 3000\n\n`);
  res.write(`data: ${JSON.stringify(buildPayload())}\n\n`);
  sseClients.add(res);
  const ping = setInterval(() => {
    try {
      res.write(`: ping\n\n`);
    } catch {
      /* noop */
    }
  }, 15000);
  req.on('close', () => {
    clearInterval(ping);
    sseClients.delete(res);
  });
}

/* ---------------- HTTP ---------------- */
function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve) => {
    let buf = '';
    let done = false;
    const finish = (val) => {
      if (done) return;
      done = true;
      resolve(val);
    };
    req.on('data', (c) => {
      buf += c;
      if (buf.length > 1e6) {
        req.destroy();
        finish({});
      }
    });
    req.on('end', () => {
      try {
        finish(buf ? JSON.parse(buf) : {});
      } catch {
        finish({});
      }
    });
    req.on('error', () => finish({}));
  });
}

/* ---------------- 健康检查 ---------------- */

/**
 * 依赖组件探活：arkcli 是否可执行、登录态是否有效。
 * 结果缓存 60s，避免 /api/health 被高频调用时把 arkcli 拖成压力源。
 */
let depsProbe = { at: 0, result: null };

async function probeDependencies(force = false) {
  const TTL = 60000;
  if (!force && depsProbe.result && Date.now() - depsProbe.at < TTL) {
    return { ...depsProbe.result, cached: true };
  }
  const started = Date.now();
  const dep = {
    name: 'arkcli',
    bin: ARKCLI_BIN,
    resolveKind: ARKCLI.kind,
    shell: ARKCLI.shell,
    arkcliHome: ARKCLI_HOME || '(inherited)',
    status: 'unknown',
    loggedIn: null,
    latencyMs: null,
    error: null,
  };
  try {
    const who = await callArkcli(['auth', 'whoami', '--format', 'json'], { timeout: 10000 });
    const v = who && (who.viewer || who);
    dep.status = 'ok';
    dep.loggedIn = !!(v && v.logged_in);
    dep.account = (v && (v.account_id || v.user_id)) || null;
    dep.profile = (v && v.profile && (v.profile.name || v.profile)) || null;
    if (!dep.loggedIn) dep.status = 'degraded';
  } catch (e) {
    dep.status = 'down';
    dep.error = e.message.slice(0, 300);
  }
  dep.latencyMs = Date.now() - started;
  depsProbe = { at: Date.now(), result: dep };
  return { ...dep, cached: false };
}

/**
 * 健康检查载荷：服务状态 + 依赖组件状态 + 资源使用情况。
 * status 判定：
 *   ok       —— 依赖可用且最近一次拉取成功（或处于静默窗口）
 *   degraded —— 依赖异常 / 拉取失败但仍能靠缓存服务
 *   down     —— 无依赖且无任何缓存数据可用
 */
async function buildHealth(opts = {}) {
  const dep = await probeDependencies(!!opts.force);
  const mem = process.memoryUsage();
  const quiet = isQuietNow();
  const dataFresh = lastFetchOk && !!latestSnapshot;

  let status = 'ok';
  if (dep.status !== 'ok' || !lastFetchOk) status = 'degraded';
  if (dep.status === 'down' && !latestSnapshot) status = 'down';

  return {
    status,
    service: {
      name: 'agent-plan-monitor',
      pid: process.pid,
      port: PORT,
      product: PRODUCT,
      startedAt: SERVICE_STARTED_AT.toISOString(),
      uptimeSec: Math.round(process.uptime()),
      node: process.version,
      platform: `${process.platform}-${process.arch}`,
      serverTime: new Date().toISOString(),
    },
    dependencies: [dep],
    data: {
      online,
      lastFetchOk,
      lastFetchAt,
      lastFetchError,
      stale: !dataFresh,
      // 快照对象的字段是 fetchedAt（见 fetchOnce 构造），历史条目才用 .t；
      // 旧代码读 .t 导致 /api/health 的 snapshotAt 恒为 null。
      snapshotAt: latestSnapshot ? (latestSnapshot.fetchedAt || null) : null,
      historyPoints: history.length,
      liveRequests: liveCounter.requests,
    },
    scheduler: {
      pollIntervalMs: config.pollIntervalMs,
      pollTimerActive: !!pollTimer,
      quiet,
      quietHours: config.quietHours,
      nextBoundary: nextBoundary(),
      weeklyReset: weeklyResetInfo(),
    },
    resources: {
      rssMB: +(mem.rss / 1048576).toFixed(1),
      heapUsedMB: +(mem.heapUsed / 1048576).toFixed(1),
      heapTotalMB: +(mem.heapTotal / 1048576).toFixed(1),
      externalMB: +(mem.external / 1048576).toFixed(1),
      sseClients: sseClients.size,
      loadavg1m: os.loadavg()[0],
      freeMemMB: +(os.freemem() / 1048576).toFixed(1),
      cpus: os.cpus().length,
    },
    lastUncaught: lastUncaught,
  };
}

// 历史数据统一固定为过去 24 小时窗口，不再按时间分段
const HISTORY_WINDOW_MS = 86400_000;
function handleHistory() {
  const now = Date.now();
  return history.filter((h) => now - new Date(h.t).getTime() <= HISTORY_WINDOW_MS);
}

const server = http.createServer((req, res) => {
  // 兜底：路由处理内任何同步抛错或 Promise reject 都收敛成标准化 500，不让连接悬挂
  Promise.resolve()
    .then(() => route(req, res))
    .catch((e) => {
      console.error('[http] unhandled route error:', e && e.stack ? e.stack : e);
      if (res.headersSent) {
        try { res.end(); } catch { /* noop */ }
        return;
      }
      sendJson(res, 500, {
        error: 'internal server error',
        message: (e && e.message ? e.message : String(e)).slice(0, 300),
        path: req.url,
        serverTime: new Date().toISOString(),
      });
    });
});

async function route(req, res) {
  const u = url.parse(req.url, true);
  const p = u.pathname;

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    });
    return res.end();
  }

  if (p === '/api/stream') return startSse(req, res);

  // 健康检查：status=ok 返回 200，degraded 返回 200（可服务但有降级），down 返回 503
  if (p === '/api/health') {
    const health = await buildHealth({ force: u.query.force === '1' });
    return sendJson(res, health.status === 'down' ? 503 : 200, health);
  }

  // 故障注入：仅当显式设置 ALLOW_FAULT_INJECT=1 时可用，用于验证全局 500 兜底
  if (p === '/api/_fault' && process.env.ALLOW_FAULT_INJECT === '1') {
    if (u.query.kind === 'async') {
      await new Promise((_, rej) => setImmediate(() => rej(new Error('injected async fault'))));
    }
    if (u.query.kind === 'fatal') {
      // 逃出 Promise 链，验证 process.on('uncaughtException') 兜底
      setTimeout(() => { throw new Error('injected uncaught fault'); }, 0);
      return sendJson(res, 202, { ok: true, note: 'uncaught fault scheduled' });
    }
    throw new Error('injected sync fault');
  }

  if (p === '/api/state') return sendJson(res, 200, buildPayload());

  if (p === '/api/history') {
    return sendJson(res, 200, {
      online,
      range: '24h',
      windowMs: HISTORY_WINDOW_MS,
      points: handleHistory(),
      thresholds,
    });
  }

  if (p === '/api/refresh' && req.method === 'POST') {
    // 手动刷新绕过静默窗口
    await fetchOnce({ force: true, reason: 'manual' });
    return sendJson(res, 200, buildPayload());
  }

  // 运行配置读写：采样间隔 + 静默窗口，写入即持久化
  if (p === '/api/config') {
    if (req.method === 'GET') {
      return sendJson(res, 200, {
        config,
        quiet: isQuietNow(),
        nextBoundary: nextBoundary(),
      });
    }
    if (req.method === 'POST') {
      const body = await readBody(req);
      const changes = {};

      if (typeof body.pollIntervalMs === 'number') {
        const next = Math.max(3000, body.pollIntervalMs);
        if (next !== config.pollIntervalMs) {
          changes.pollIntervalMs = { from: config.pollIntervalMs, to: next };
          config.pollIntervalMs = next;
          filePollIntervalMs = next;
          envOverridePoll = false; // 用户主动修改后，解除环境变量覆盖
          restartPollTimer();
        }
      }
      if (body.quietHours && typeof body.quietHours === 'object') {
        const q = body.quietHours;
        if (typeof q.enabled === 'boolean' && q.enabled !== config.quietHours.enabled) {
          changes['quietHours.enabled'] = { from: config.quietHours.enabled, to: q.enabled };
          config.quietHours.enabled = q.enabled;
        }
        if (q.start !== undefined) {
          const next = clampHour(q.start);
          if (next !== config.quietHours.start) {
            changes['quietHours.start'] = { from: config.quietHours.start, to: next };
            config.quietHours.start = next;
          }
        }
        if (q.end !== undefined) {
          const next = clampHour(q.end);
          if (next !== config.quietHours.end) {
            changes['quietHours.end'] = { from: config.quietHours.end, to: next };
            config.quietHours.end = next;
          }
        }
      }

      if (Object.keys(changes).length) {
        saveConfig();
        logConfigChange('api', changes);
        quietLogged = false;
        // 静默窗口参数改变后重新排定下一次边界
        if (changes['quietHours.start'] || changes['quietHours.end'] || changes['quietHours.enabled']) {
          scheduleQuietBoundary();
        }
        broadcast(buildPayload());
      }
      return sendJson(res, 200, {
        ok: true,
        config,
        changed: changes,
        quiet: isQuietNow(),
        nextBoundary: nextBoundary(),
      });
    }
  }

  // per-request usage 上报（业务侧 wrapper 调用）
  if (p === '/api/report-usage' && req.method === 'POST') {
    const body = await readBody(req);
    const u = body.usage || {};
    const tokens =
      Number(body.totalTokens) ||
      Number(u.total_tokens) ||
      Number(u.totalTokens) ||
      (Number(u.input_tokens) || 0) + (Number(u.output_tokens) || 0) ||
      0;
    // 校验：必须是有限正数，拒绝 NaN / Infinity / 负数，防止污染计数器
    if (!Number.isFinite(tokens) || tokens <= 0) {
      return sendJson(res, 400, { error: 'invalid token count', received: tokens });
    }
    liveCounter.totalTokens += tokens;
    liveCounter.requests += 1;
    liveCounter.lastAt = new Date().toISOString();
    broadcast({ type: 'live', live: liveCounter, serverTime: new Date().toISOString() });
    return sendJson(res, 200, { ok: true, live: liveCounter });
  }

  if (p === '/api/thresholds' && req.method === 'POST') {
    const body = await readBody(req);
    const changes = {};
    let nextWarn = thresholds.warn;
    let nextCrit = thresholds.critical;
    if (typeof body.warn === 'number') {
      const next = Math.min(100, Math.max(0, body.warn));
      if (next !== thresholds.warn) {
        changes['thresholds.warn'] = { from: thresholds.warn, to: next };
        nextWarn = next;
      }
    }
    if (typeof body.critical === 'number') {
      const next = Math.min(100, Math.max(0, body.critical));
      if (next !== thresholds.critical) {
        changes['thresholds.critical'] = { from: thresholds.critical, to: next };
        nextCrit = next;
      }
    }
    // 校验：warn 必须严格小于 critical，否则拒绝
    if (nextWarn >= nextCrit) {
      return sendJson(res, 400, {
        error: 'warn must be less than critical',
        warn: nextWarn,
        critical: nextCrit,
      });
    }
    if (Object.keys(changes).length) {
      thresholds.warn = nextWarn;
      thresholds.critical = nextCrit;
      saveConfig();
      logConfigChange('api', changes);
    }
    broadcast(buildPayload());
    return sendJson(res, 200, { ok: true, thresholds });
  }

  if (p === '/api/maintenance/weekly-reset' && req.method === 'POST') {
    const result = await runWeeklyReset('manual');
    return sendJson(res, result.ok ? 200 : 500, result);
  }

  // 本地静态资源（白名单，防路径穿越）。缺失时返回 404，前端会回退 CDN。
  if (STATIC_ASSETS[p] && (req.method === 'GET' || req.method === 'HEAD')) {
    const asset = STATIC_ASSETS[p];
    if (!asset.body) return sendJson(res, 404, { error: 'asset not available' });
    if (req.headers['if-none-match'] === asset.etag) {
      res.writeHead(304, { ETag: asset.etag });
      return res.end();
    }
    res.writeHead(200, {
      'Content-Type': asset.type,
      'Content-Length': asset.body.length,
      'Cache-Control': 'public, max-age=31536000, immutable',
      ETag: asset.etag,
    });
    return res.end(req.method === 'HEAD' ? undefined : asset.body);
  }

  if (p === '/' || p === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(FRONTEND_HTML);
  }

  sendJson(res, 404, { error: 'not found' });
}

/* ---------------- 前端页面 ---------------- */
const FRONTEND_HTML = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');

/**
 * 静态资源白名单：仅暴露显式登记的文件，键为请求路径，不做任何拼接，
 * 从根上排除 ../ 路径穿越。启动时一次性读入内存，与 FRONTEND_HTML 一致；
 * 读取失败仅记日志并置 body=null，不阻断服务启动。
 */
const STATIC_ASSETS = (() => {
  const list = [{ route: '/chart.umd.min.js', file: 'chart.umd.min.js', type: 'application/javascript; charset=utf-8' }];
  const map = {};
  for (const item of list) {
    try {
      const body = fs.readFileSync(path.join(__dirname, item.file));
      map[item.route] = {
        body,
        type: item.type,
        etag: '"' + crypto.createHash('sha256').update(body).digest('hex').slice(0, 16) + '"',
      };
    } catch (e) {
      console.warn('[static] 资源缺失，前端将回退 CDN:', item.file, e.code || e.message);
      map[item.route] = { body: null, type: item.type, etag: '""' };
    }
  }
  return map;
})();


/* ---------------- 采样调度 ---------------- */
let pollTimer = null;

function restartPollTimer() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(fetchOnce, config.pollIntervalMs);
}

/**
 * 静默窗口边界守护：精确定时到 nextBoundary 时刻触发翻转，
 * 从静默切回采样时立刻补一次拉取，不必等下个采样周期。
 * 每次翻转后重新计算下一次边界并设置新的定时器。
 */
let quietBoundaryTimer = null;

function scheduleQuietBoundary() {
  if (quietBoundaryTimer) {
    clearTimeout(quietBoundaryTimer);
    quietBoundaryTimer = null;
  }
  const boundary = nextBoundary();
  if (!boundary) return;
  const delay = new Date(boundary).getTime() - Date.now();
  // 防御：delay 异常时 fallback 到 60s 轮询
  if (!Number.isFinite(delay) || delay <= 0 || delay > 24 * 3600 * 1000) {
    quietBoundaryTimer = setTimeout(scheduleQuietBoundary, 60000);
    return;
  }
  quietBoundaryTimer = setTimeout(() => {
    quietLogged = false;
    // 以触发时刻的真实状态判定方向。旧实现假设「必然翻转」（nowQuiet=!wasQuiet），
    // 定时器若因进程挂起等原因大幅晚点，wasQuiet 已是新状态，会判反方向。
    const nowQuiet = isQuietNow();
    console.log(
      `[quiet] ${nowQuiet ? '进入' : '退出'}静默窗口（${config.quietHours.start}:00-${config.quietHours.end}:00）`
    );
    broadcast(buildPayload());
    if (!nowQuiet) fetchOnce(); // 恢复采样时立刻补一次
    scheduleQuietBoundary(); // 若早触发（边界未到），nextBoundary 仍指向同一时刻，将以极小延迟重排自愈
  }, delay);
  console.log(
    `[quiet] next boundary scheduled at ${new Date(boundary).toLocaleString('zh-CN', { hour12: false })} (${Math.round(delay / 1000)}s later)`
  );
}

/* ---------------- 每周维护任务 ---------------- */
/**
 * 说明（重要边界）：套餐 weekly 配额本身由服务端按 reset_at 自动重置，本地无写权限。
 * 因此本任务做的是「本地侧周期性重置 + 校准」：
 *   1) 归零 per-request 实时计数器 liveCounter（跨周累加值不再有意义）
 *   2) 裁剪 history 到 HISTORY_MAX 并落盘，控制内存与磁盘占用
 *   3) 强制拉取一次 arkcli 快照，校准新周期的配额基线
 *   4) 结果写入 maintenance.log，失败额外落 error 行作为异常通知钩子
 * 执行用户/权限：与服务进程同一账户（当前为 OMEN\HP），只需 D:\agent-plan-monitor 写权限
 * 与 arkcli 状态目录 ARKCLI_HOME 的读写权限，无需管理员。
 */
let weeklyResetTimer = null;
let lastWeeklyReset = null;

function logMaintenance(level, msg, extra) {
  const line = `${new Date().toISOString()} [${level}] ${msg}${extra ? ' ' + JSON.stringify(extra) : ''}`;
  try {
    fs.appendFileSync(MAINT_LOG_FILE, line + '\n');
  } catch (e) {
    console.error('[maint] log write failed:', e.message);
  }
  if (level === 'error') console.error('[maint] ' + line);
  else console.log('[maint] ' + line);
}

/** 计算下一次周维护时刻（本地时间） */
function nextWeeklyReset(now = new Date()) {
  const w = config.weeklyReset;
  if (!w || !w.enabled) return null;
  const d = new Date(now);
  d.setSeconds(0, 0);
  d.setHours(w.hour, w.minute);
  const diff = (w.dayOfWeek - d.getDay() + 7) % 7;
  d.setDate(d.getDate() + diff);
  if (d <= now) d.setDate(d.getDate() + 7);
  return d.toISOString();
}

function weeklyResetInfo() {
  return {
    enabled: !!(config.weeklyReset && config.weeklyReset.enabled),
    schedule: config.weeklyReset,
    timerActive: !!weeklyResetTimer,
    lastRun: lastWeeklyReset,
    nextRun: nextWeeklyReset(),
  };
}

async function runWeeklyReset(trigger = 'timer') {
  const before = {
    liveRequests: liveCounter.requests,
    liveTokens: liveCounter.totalTokens,
    historyPoints: history.length,
    rssMB: +(process.memoryUsage().rss / 1048576).toFixed(1),
  };
  const result = { trigger, startedAt: new Date().toISOString(), before, ok: true, errors: [] };
  try {
    liveCounter = resetLiveCounter();
    // 资源使用控制：裁剪历史到上限并落盘，防止长期运行后内存/磁盘无上限增长
    if (history.length > HISTORY_MAX) history = history.slice(-HISTORY_MAX);
    saveHistory();
  } catch (e) {
    result.ok = false;
    result.errors.push('local-reset: ' + e.message);
  }
  try {
    await fetchOnce({ force: true, reason: 'weekly-reset' });
    if (!lastFetchOk) result.errors.push('calibrate-fetch: ' + (lastFetchError || 'unknown'));
  } catch (e) {
    result.errors.push('calibrate-fetch: ' + e.message);
  }
  if (result.errors.length) result.ok = false;

  result.after = {
    liveRequests: liveCounter.requests,
    historyPoints: history.length,
    rssMB: +(process.memoryUsage().rss / 1048576).toFixed(1),
    online,
    lastFetchOk,
  };
  result.finishedAt = new Date().toISOString();
  lastWeeklyReset = result;
  logMaintenance(result.ok ? 'info' : 'error', 'weekly-reset', result);
  broadcast(buildPayload());
  return result;
}

function scheduleWeeklyReset() {
  if (weeklyResetTimer) {
    clearTimeout(weeklyResetTimer);
    weeklyResetTimer = null;
  }
  const next = nextWeeklyReset();
  if (!next) {
    console.log('[maint] weekly reset disabled');
    return;
  }
  const delay = new Date(next).getTime() - Date.now();
  // setTimeout 上限 2^31-1ms（约 24.8 天），周级别延迟安全；异常值退化为 1h 后重排
  if (!Number.isFinite(delay) || delay <= 0 || delay > 8 * 24 * 3600 * 1000) {
    weeklyResetTimer = setTimeout(scheduleWeeklyReset, 3600_000);
    return;
  }
  weeklyResetTimer = setTimeout(async () => {
    try {
      await runWeeklyReset('timer');
    } catch (e) {
      logMaintenance('error', 'weekly-reset crashed', { message: e.message });
    }
    scheduleWeeklyReset();
  }, delay);
  console.log(
    `[maint] weekly reset scheduled at ${new Date(next).toLocaleString('zh-CN', { hour12: false })} (${Math.round(delay / 3600000)}h later)`
  );
}

/* ---------------- 全局异常兜底 ---------------- */
/**
 * 未捕获异常与未处理 rejection 一律记录后继续运行（服务是只读监控，单次异常不应终止进程）。
 * 摘要写入 lastUncaught，可通过 /api/health 读取；同时落 maintenance.log 便于事后追溯。
 */
function recordFatal(kind, err) {
  const info = {
    kind,
    at: new Date().toISOString(),
    message: err && err.message ? err.message : String(err),
    stack: err && err.stack ? String(err.stack).split('\n').slice(0, 6).join(' | ') : null,
  };
  lastUncaught = info;
  logMaintenance('error', kind, info);
}

process.on('uncaughtException', (err) => recordFatal('uncaughtException', err));
process.on('unhandledRejection', (reason) => recordFatal('unhandledRejection', reason));
server.on('error', (err) => {
  recordFatal('serverError', err);
  // 端口被占用等启动期致命错误无法降级运行，显式退出交由外部进程守护重启
  if (err && err.code === 'EADDRINUSE') {
    console.error(`[server] port ${PORT} already in use, exiting`);
    process.exit(1);
  }
});

loadCache();
server.listen(PORT, () => {
  const q = config.quietHours;
  console.log(`[server] Agent Plan Monitor running at http://127.0.0.1:${PORT}`);
  console.log(
    `[server] poll interval = ${config.pollIntervalMs}ms (${config.pollIntervalMs / 1000}s), product = ${PRODUCT}`
  );
  console.log(
    `[server] quiet hours = ${q.enabled ? `${String(q.start).padStart(2, '0')}:00 - ${String(q.end).padStart(2, '0')}:00（次日）` : 'disabled'}`
  );
  console.log(`[server] current state = ${isQuietNow() ? '静默中（定时采样暂停，可手动刷新）' : '采样中'}`);
  if (nextBoundary()) {
    console.log(
      `[server] next switch at ${new Date(nextBoundary()).toLocaleString('zh-CN', { hour12: false })}`
    );
  }
  console.log(`[server] config file = ${CONFIG_FILE}`);
  console.log(`[server] arkcli bin = ${ARKCLI_BIN} (resolve=${ARKCLI.kind}, shell=${ARKCLI.shell})`);
  console.log(`[server] arkcli home = ${ARKCLI_HOME || '(inherited from process env)'}`);

  saveConfig(); // 首次启动落盘，确保重启后生效
  fetchOnce();
  restartPollTimer();
  scheduleQuietBoundary();
  scheduleWeeklyReset();
});
