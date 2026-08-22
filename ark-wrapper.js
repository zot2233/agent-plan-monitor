#!/usr/bin/env node
/**
 * arkcli 调用包装器：在正常执行 arkcli 命令的同时，把返回结果中的 .usage
 * 字段异步上报给本地监控服务（POST /api/report-usage），实现秒级实时增量。
 *
 * 用法：
 *   node ark-wrapper.js +chat --model xxx ...
 *   node ark-wrapper.js +gen ...
 *
 * 把 arkcli 替换成本脚本即可，子进程透传所有 stdout/stderr。
 * 监控服务地址可通过 APM_MONITOR_URL 覆盖（默认 http://127.0.0.1:8787）。
 */
const { spawn } = require('child_process');
const http = require('http');

const MONITOR_URL = process.env.APM_MONITOR_URL || 'http://127.0.0.1:8787';
const args = process.argv.slice(2);

// Windows 上 npm 全局安装的是 arkcli.cmd，spawn 不会自动补扩展名
function resolveArkcli() {
  if (process.env.ARKCLI_PATH) return process.env.ARKCLI_PATH;
  if (process.platform !== 'win32') return 'arkcli';
  const { execFileSync } = require('child_process');
  try {
    const out = execFileSync('where.exe', ['arkcli'], { encoding: 'utf8' });
    const lines = out.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    return lines.find(l => /\.cmd$/i.test(l)) || lines[0] || 'arkcli.cmd';
  } catch { return 'arkcli.cmd'; }
}

const child = spawn(resolveArkcli(), args, { stdio: ['inherit', 'pipe', 'inherit'], shell: false });

let stdoutBuf = '';
child.stdout.on('data', (d) => {
  process.stdout.write(d);
  stdoutBuf += d.toString('utf8');
});

child.on('close', (code) => {
  // 尝试从 stdout 抽取 JSON 中的 .usage
  try {
    const start = stdoutBuf.indexOf('{');
    if (start >= 0) {
      const parsed = JSON.parse(stdoutBuf.slice(start));
      const usage = parsed.usage || parsed.usage_metadata || null;
      if (usage) {
        const body = JSON.stringify({
          totalTokens: usage.total_tokens || usage.totalTokens ||
            ((usage.input_tokens || 0) + (usage.output_tokens || 0)),
          usage,
          command: args.join(' '),
          at: new Date().toISOString(),
        });
        const u = new URL(MONITOR_URL + '/api/report-usage');
        const req = http.request({
          hostname: u.hostname, port: u.port, path: u.pathname, method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
        }, () => {});
        req.on('error', () => {}); // 监控服务没起也不影响主流程
        req.write(body); req.end();
      }
    }
  } catch { /* 非 JSON 输出忽略 */ }
  process.exit(code ?? 0);
});
