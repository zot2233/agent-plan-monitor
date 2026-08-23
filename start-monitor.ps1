# =============================================================================
# Agent Plan Monitor 启动脚本
# -----------------------------------------------------------------------------
# 必须在 node 进程启动之前设置 USERPROFILE / HOME，
# 因为 arkcli 在任何子命令之前就会读取 HOME 去准备 ByteCloud 专用状态目录，
# 进程启动后再改环境变量已经来不及。
# =============================================================================

# ---- 1) 环境变量（务必位于脚本最开始，先于任何进程启动）---------------------
$env:USERPROFILE = 'D:\arkcli-home'
$env:HOME        = 'D:\arkcli-home'
# 供 server.js 内 callArkcli 显式使用，与上面两项保持一致
$env:ARKCLI_HOME = 'D:\arkcli-home'

# ---- 1.5) Hardened arkcli resolution for Task Scheduler / SYSTEM contexts --
# SYSTEM environments lack the user's npm global dir in PATH, so where.exe
# fails and callers fall back to a bare 'arkcli.cmd'. Primary fix: pin
# ARKCLI_PATH to the native exe (honored by server.js/preflight.js/ark-wrapper.js).
# Fallback: prepend that dir to PATH so where.exe still resolves.
$candidates = @('C:\Users\HP\AppData\Roaming\npm', (Join-Path $env:APPDATA 'npm')) | Select-Object -Unique
foreach ($cand in $candidates) {
    if (-not (Test-Path (Join-Path $cand 'arkcli.cmd'))) { continue }
    $arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'amd64' }
    $exe = Join-Path $cand ("node_modules\@volcengine\ark-cli\bin\arkcli-windows-$arch.exe")
    if (Test-Path $exe) { $env:ARKCLI_PATH = $exe }
    $norm = $cand.TrimEnd('\')
    $alreadyIn = @(($env:PATH -split ';') | ForEach-Object { $_.TrimEnd('\') }) -contains $norm
    if (-not $alreadyIn) { $env:PATH = "$cand;$env:PATH" }
    Write-Host "[start] arkcli resolution dir = $cand (ARKCLI_PATH=$(if ($env:ARKCLI_PATH) { 'set' } else { 'unset' }))"
    break
}

# ---- 2) 端口（未显式指定时用默认 8787）------------------------------------
if ([string]::IsNullOrEmpty($env:PORT)) { $env:PORT = '8787' }

# ---- 3) 前置校验 -----------------------------------------------------------
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$arkcliHome = $env:ARKCLI_HOME
$cfg = Join-Path $arkcliHome '.arkcli\config.yaml'

Write-Host "[start] script root      = $root"
Write-Host "[start] USERPROFILE      = $env:USERPROFILE"
Write-Host "[start] HOME             = $env:HOME"
Write-Host "[start] ARKCLI_HOME      = $env:ARKCLI_HOME"
Write-Host "[start] PORT             = $env:PORT"

if (-not (Test-Path $arkcliHome)) {
    Write-Error "[start] ARKCLI_HOME 不存在: $arkcliHome"
    exit 1
}
if (-not (Test-Path $cfg)) {
    Write-Warning "[start] 未找到 $cfg —— arkcli 可能处于未登录状态，服务会以 stale 缓存模式启动"
} else {
    Write-Host "[start] arkcli config    = $cfg (found)"
}

# 端口占用检查：避免起第二个实例静默失败
$busy = Get-NetTCPConnection -LocalPort ([int]$env:PORT) -State Listen -ErrorAction SilentlyContinue
if ($busy) {
    Write-Error "[start] 端口 $env:PORT 已被 PID $($busy[0].OwningProcess) 占用，请先停止旧实例"
    exit 1
}

# ---- 4) 环境变量有效性验证（复用 server.js 的 bin 解析与 env 注入逻辑）-----
Write-Host "[start] verifying arkcli login state under redirected HOME ..."
$verify = node (Join-Path $root 'preflight.js') 2>&1 | Out-String
Write-Host $verify.TrimEnd()
if ($LASTEXITCODE -ne 0) {
    Write-Warning "[start] preflight 未通过（登录态可能失效），服务仍会启动并以缓存降级模式运行"
}

# ---- 5) 启动服务 -----------------------------------------------------------
Set-Location $root
Write-Host "[start] launching node server.js ..."
node server.js
