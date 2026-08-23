# Logon guard + launcher for Agent Plan Monitor.
# Invoked by Scheduled Task 'AgentPlanMonitor' at user logon.
# Skips launch if port 8787 is already listening (prevents duplicate instance).
$ErrorActionPreference = 'Continue'
$proj  = 'D:\archive（readonly）\agent-plan-monitor'
$logDir = Join-Path $proj 'logs'
if (-not (Test-Path -LiteralPath $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }
$log = Join-Path $logDir ('onlogon-' + (Get-Date -Format 'yyyyMMdd') + '.log')

function Write-Log([string]$msg) {
    "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] $msg" | Out-File -FilePath $log -Append -Encoding UTF8
}

Write-Log 'trigger fired'
$listening = Get-NetTCPConnection -LocalPort 8787 -State Listen -ErrorAction SilentlyContinue
if ($listening) {
    Write-Log 'port 8787 already listening -> skip launch'
    exit 0
}
Write-Log 'launching start-monitor.ps1'
& (Join-Path $proj 'start-monitor.ps1') *>> $log
