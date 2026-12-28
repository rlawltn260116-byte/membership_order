param([string]$EnvFile = "$env:USERPROFILE/.membership-order/worker.env", [string]$TaskName = 'MembershipOrderLocalDaemon')
$ErrorActionPreference = 'Stop'
$node = (Get-Command node -ErrorAction Stop).Source
$daemon = Join-Path $PSScriptRoot 'local-daemon.mjs'
if (!(Test-Path -LiteralPath $EnvFile) -or !(Test-Path -LiteralPath (Join-Path $PSScriptRoot 'dist/index.js'))) { throw '환경 파일과 워커 빌드를 먼저 준비하세요.' }
# 비밀값 보관소가 이 계정에서 풀리는지, 평문 전환 상태가 올바른지 설치 전에 확인한다(값은 출력하지 않음).
& $node (Join-Path $PSScriptRoot 'secret-vault-cli.mjs') verify --env-file $EnvFile
if ($LASTEXITCODE -ne 0) { throw '비밀값 확인 실패. 위 안내에 따라 보관소를 고친 뒤 다시 설치하세요.' }
& (Join-Path $PSScriptRoot 'stop-local-daemon.ps1') -EnvFile $EnvFile -TaskName $TaskName
$release = Join-Path (Split-Path -Parent $EnvFile) ('runner/' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '-' + [guid]::NewGuid().ToString('N').Substring(0,8))
New-Item -Path $release -ItemType Directory -Force | Out-Null
# 추적된 실행 파일과 이번 감시기 파일만 복사한다. 비밀값·원본 작업 파일·개발 시험 자료는 제외한다.
$tracked = git -C $PSScriptRoot ls-files --full-name
if ($LASTEXITCODE -ne 0) { throw '저장소 파일 목록 확인 실패' }
foreach ($path in $tracked) {
  if (!$path.StartsWith('worker/order-runner/')) { continue }
  $relative = $path.Substring('worker/order-runner/'.Length)
  if ($relative -match '(^test|\.test\.|/__pycache__/)' -or $relative -notmatch '\.(mjs|py|json)$') { continue }
  $target = Join-Path $release $relative
  New-Item -Path (Split-Path -Parent $target) -ItemType Directory -Force | Out-Null
  Copy-Item -LiteralPath (Join-Path $PSScriptRoot $relative) -Destination $target
}
foreach ($name in @('local-daemon.mjs','secret-vault.mjs','secret-vault-cli.mjs','run-local-daemon.ps1','stop-local-daemon.ps1','uninstall-local-daemon.ps1')) { Copy-Item -LiteralPath (Join-Path $PSScriptRoot $name) -Destination $release }
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'dist') -Destination $release -Recurse
& robocopy (Join-Path $PSScriptRoot 'node_modules') (Join-Path $release 'node_modules') /E /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) { throw '실행 의존성 복사 실패' }
Remove-Item -LiteralPath (Join-Path (Split-Path -Parent $EnvFile) 'local-daemon-stop') -ErrorAction SilentlyContinue
$launcher = Join-Path $release 'run-local-daemon.ps1'
# -WindowStyle Hidden만으로는 Windows 터미널 창이 작업 표시줄에 남고, 그 창을 닫으면 실행기가 0xC000013A로 죽는다(12-28 재현).
# conhost --headless로 창 없는 콘솔에서 실행한다.
$powershell = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
$action = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\conhost.exe" -Argument "--headless `"$powershell`" -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$launcher`" -Node `"$node`" -EnvFile `"$EnvFile`"" -WorkingDirectory $release
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
# RestartCount는 실행 뒤 비정상 종료에는 듣지 않는다. 5분마다 확인해 실행기가 없을 때만 다시 켠다(IgnoreNew).
$trigger = @((New-ScheduledTaskTrigger -AtLogOn -User $user), (New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 5)))
$settings = New-ScheduledTaskSettingsSet -Hidden -StartWhenAvailable -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
Start-ScheduledTask -TaskName $TaskName
Get-ScheduledTask -TaskName $TaskName | Select-Object TaskName, State
