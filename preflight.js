/**
 * 启动前置校验（preflight）
 * ------------------------------------------------------------
 * 复用 server.js 里的 arkcli bin 解析与 env 注入逻辑，
 * 在服务真正 listen 之前确认：
 *   1) arkcli 可执行（不带 shell 也能起）
 *   2) 重定向后的 HOME/USERPROFILE 下登录态有效（logged_in=true）
 * exit 0 = 通过；exit 1 = 未通过（调用方决定是否继续启动）。
 *
 * 用法：node preflight.js       （环境变量由 start-monitor.ps1 预先设好）
 */
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ARKCLI_HOME = process.env.ARKCLI_HOME || '';

function resolveBin() {
  if (process.env.ARKCLI_PATH) {
    return { bin: process.env.ARKCLI_PATH, shell: /\.(cmd|bat)$/i.test(process.env.ARKCLI_PATH) };
  }
  if (process.platform !== 'win32') return { bin: 'arkcli', shell: false };
  let cmdPath = null;
  try {
    const lines = execFileSync('where.exe', ['arkcli'], { encoding: 'utf8' })
      .split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    const exe = lines.find((l) => /\.exe$/i.test(l));
    if (exe) return { bin: exe, shell: false };
    cmdPath = lines.find((l) => /\.cmd$/i.test(l)) || lines[0] || null;
  } catch { /* fallthrough */ }
  if (cmdPath) {
    const arch = process.arch === 'arm64' ? 'arm64' : 'amd64';
    const guess = path.join(path.dirname(cmdPath), 'node_modules', '@volcengine', 'ark-cli', 'bin', `arkcli-windows-${arch}.exe`);
    if (fs.existsSync(guess)) return { bin: guess, shell: false };
    return { bin: cmdPath, shell: true };
  }
  return { bin: 'arkcli.cmd', shell: true };
}

const { bin, shell } = resolveBin();
const env = { ...process.env, ARKCLI_NO_UPDATE_NOTIFIER: '1', ARKCLI_CALLER_TYPE: 'ai_agent', ARKCLI_CALLER_NAME: 'trae', ARKCLI_SKILL_NAME: 'arkcli-usage' };
if (ARKCLI_HOME) {
  env.USERPROFILE = ARKCLI_HOME;
  env.HOME = ARKCLI_HOME;
}

console.log(`[preflight] bin   = ${bin} (shell=${shell})`);
console.log(`[preflight] home  = ${ARKCLI_HOME || '(inherited)'}`);

try {
  const out = execFileSync(bin, ['auth', 'whoami', '--format', 'json'], {
    env, encoding: 'utf8', timeout: 20000, windowsHide: true, shell,
  });
  const j = JSON.parse(out);
  const v = j.viewer || j;
  console.log(`[preflight] login = ${v.logged_in} account=${v.account_id || '-'} name=${v.name || '-'} profile=${(v.profile && (v.profile.name || v.profile)) || '-'}`);
  process.exit(v.logged_in ? 0 : 1);
} catch (e) {
  console.log('[preflight] FAILED: ' + String(e.message).split('\n')[0].slice(0, 300));
  process.exit(1);
}
