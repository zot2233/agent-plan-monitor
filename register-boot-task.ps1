# Registers Scheduled Task 'AgentPlanMonitor' as boot-triggered + SYSTEM.
# Run this script from an ELEVATED PowerShell once:
#   powershell -NoProfile -ExecutionPolicy Bypass -File "<this file>"
# Result is written to logs\register-result.txt
$ErrorActionPreference = 'Stop'
$proj = 'D:\archive（readonly）\agent-plan-monitor'
$logDir = Join-Path $proj 'logs'
if (-not (Test-Path -LiteralPath $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }
$out = Join-Path $logDir 'register-result.txt'
try {
    $arg = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + (Join-Path $proj 'start-onlogon.ps1') + '"'
    $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $arg
    $trigger = New-ScheduledTaskTrigger -AtStartup
    $trigger.Delay = 'PT15S'  # boot 后延迟 15s，避开开机网络未就绪窗口
    # SYSTEM 账户：开机即跑，不依赖任何用户登录，注销不会终止
    $principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
    Register-ScheduledTask -TaskName 'AgentPlanMonitor' -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Description 'Boot auto-start (SYSTEM) for agent-plan-monitor (port 8787)' -Force | Out-Null
    Start-ScheduledTask -TaskName 'AgentPlanMonitor'
    'REGISTER_OK (boot + SYSTEM)' | Out-File $out -Encoding UTF8
} catch {
    ('REGISTER_FAIL: ' + $_.Exception.Message) | Out-File $out -Encoding UTF8
}
