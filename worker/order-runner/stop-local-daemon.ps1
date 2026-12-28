param([string]$EnvFile = "$env:USERPROFILE/.membership-order/worker.env", [string]$TaskName = 'MembershipOrderLocalDaemon')
$ErrorActionPreference = 'Stop'
$stateFile = Join-Path (Split-Path -Parent $EnvFile) 'local-daemon-state.json'
if (Test-Path -LiteralPath $stateFile) {
  $state = Get-Content -LiteralPath $stateFile -Raw | ConvertFrom-Json
  if ($state.active) { throw '실행 기록이 남아 있습니다. 자식 종료·작업 상태·장바구니를 확인하고 복구를 마칠 때까지 중지하지 마세요.' }
}
$listener = Get-NetTCPConnection -LocalAddress '127.0.0.1' -LocalPort 17463 -State Listen -ErrorAction SilentlyContinue
foreach ($entry in $listener) {
  $process = Get-CimInstance Win32_Process -Filter "ProcessId = $($entry.OwningProcess)"
  $installed = Join-Path (Split-Path -Parent $EnvFile) 'runner'
  if (!$process -or !($process.CommandLine.Contains((Join-Path $PSScriptRoot 'local-daemon.mjs')) -or ($process.CommandLine.Contains($installed) -and $process.CommandLine.Contains('local-daemon.mjs')))) { throw '감시기 포트를 다른 프로세스가 사용합니다.' }
}
$stopFile = Join-Path (Split-Path -Parent $EnvFile) 'local-daemon-stop'
New-Item -Path $stopFile -ItemType File -Force | Out-Null
# 감시기가 접수를 멈추고 자식이 끝난 뒤 스스로 종료하도록 요청한다.
foreach ($entry in $listener) { Wait-Process -Id $entry.OwningProcess -Timeout 30 -ErrorAction Stop }
if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) { Stop-ScheduledTask -TaskName $TaskName }
# 작업 중지는 창 없는 콘솔만 끝내고 실행기 PowerShell을 남길 수 있다. 중지 표식이 지워진 뒤 옛 버전을 다시 켜지 않도록 끝까지 확인한다.
$runner = Join-Path (Split-Path -Parent $EnvFile) 'runner'
$launchers = @(Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($runner) -and $_.CommandLine.Contains('run-local-daemon.ps1') -and $_.ProcessId -ne $PID })
foreach ($launcher in $launchers) {
  Wait-Process -Id $launcher.ProcessId -Timeout 15 -ErrorAction SilentlyContinue
  if (Get-Process -Id $launcher.ProcessId -ErrorAction SilentlyContinue) { Stop-Process -Id $launcher.ProcessId -Force -Confirm:$false }
}
