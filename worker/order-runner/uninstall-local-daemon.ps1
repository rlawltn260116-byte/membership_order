param([string]$TaskName = 'MembershipOrderLocalDaemon', [string]$EnvFile = "$env:USERPROFILE/.membership-order/worker.env")
$ErrorActionPreference = 'Stop'
# 실행 중인 자식 워커는 강제 종료하지 않는다. 먼저 운영 페이지에서 새 요청을 중단하고 완료를 확인한다.
& (Join-Path $PSScriptRoot 'stop-local-daemon.ps1') -EnvFile $EnvFile -TaskName $TaskName
Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
