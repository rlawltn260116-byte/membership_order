param([Parameter(Mandatory=$true)][string]$Node, [Parameter(Mandatory=$true)][string]$EnvFile, [int]$Port = 17463)
$ErrorActionPreference = 'Stop'
$daemon = Join-Path $PSScriptRoot 'local-daemon.mjs'
$stopFile = Join-Path (Split-Path -Parent $EnvFile) 'local-daemon-stop'
$installed = Join-Path (Split-Path -Parent $EnvFile) 'runner'
# 이 실행기만 죽고 감시기가 살아 있으면 새로 띄우지 않고 그 감시기가 끝날 때까지 지켜본다(중복 실행 방지).
function Get-RunningDaemon {
  foreach ($entry in @(Get-NetTCPConnection -LocalAddress '127.0.0.1' -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)) {
    $process = Get-CimInstance Win32_Process -Filter "ProcessId = $($entry.OwningProcess)" -ErrorAction SilentlyContinue
    if ($process -and $process.CommandLine -and $process.CommandLine.Contains('local-daemon.mjs') -and ($process.CommandLine.Contains($daemon) -or $process.CommandLine.Contains($installed))) { return $entry.OwningProcess }
  }
}
while (!(Test-Path -LiteralPath $stopFile)) {
  $running = Get-RunningDaemon
  if ($running) { Wait-Process -Id $running -ErrorAction SilentlyContinue; continue }
  $child = Start-Process -FilePath $Node -ArgumentList @("`"$daemon`"", "`"$EnvFile`"") -WorkingDirectory $PSScriptRoot -WindowStyle Hidden -Wait -PassThru
  if (Test-Path -LiteralPath $stopFile) { break }
  # 78 = 비밀값 보관소 손상·다른 계정·값 누락. 재시작해도 같으므로 반복하지 않는다(로그 SECRET_VAULT_FAILED 확인 후 재설치).
  if ($child.ExitCode -eq 78) { break }
  Start-Sleep -Seconds 10
}
